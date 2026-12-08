#!/usr/bin/env python3
"""1on1 room のユーザのメッセージを transcript の通常のユーザのプロンプトへ置換する、1 回のみ実行する移行スクリプト。

ccmsg の製品のコードではない (パッケージ・テスト・リリースの対象外)。経緯と判断は同名の findings (2026-12-08-room-1on1-transcript-migration.md) を参照する。macOS (APFS) 専用 (作成時刻の復元と拡張属性の複製に macOS の挙動と libc の API を使用する)。

置換の方式: room の封筒 (task-notification の <event>、cross-session-message の ccmsg-mid="rNmM") を正規の形で持つ配送の行の本文を、room ログの全文に置換する。行の追加・削除はしない (uuid / parentUuid / timestamp は不変)。

  plan    : 全 transcript を読み取りのみで走査し、置換の計画 (plan.json) と dry-run の一覧を出力する
  apply   : plan.json に従い、1 ファイルずつ バックアップ → 復旧用の記録 → 書き換え → 置換 → 再検証 → 時刻の再設定 を実行する
  restore : バックアップと復旧用の記録から、内容・mtime・atime・作成時刻・拡張属性を元に戻す

usage:
  migrate.py plan    --out DIR [--files F...] [--config-glob GLOB] [--active-minutes N]
  migrate.py apply   --plan DIR/plan.json --backup DIR [--config-glob GLOB] [--active-minutes N] [--limit N] --yes
  migrate.py restore --backup DIR --yes
"""
import argparse, ctypes, ctypes.util, glob, hashlib, json, os, re, shutil, stat, subprocess, sys, time
from collections import Counter, defaultdict

ROOMS_DIR = os.path.expanduser("~/.local/share/ccmsg/rooms")
DEFAULT_CONFIG_GLOB = "~/.claude-*"
TN_HEAD = "<task-notification>"
CSM_HEAD = "<cross-session-message"
PEER_BANNER = "Another Claude session sent a message:\n"
CSM_OPEN_RE = re.compile(r'<cross-session-message((?:\s+[a-z-]+="[^"]*")*)\s*>')
ATTR_RE = re.compile(r'([a-z-]+)="([^"]*)"')
ROOM_MID_RE = re.compile(r"^(r\d+)m(\d+)$")
# 報告用の緩い検出 (本文の途中の引用も拾う)。置換の判定には使用しない
LOOSE_EVENT_RE = re.compile(r"<event>([\s\S]*?)</event>")
# webui の classifyUserText がユーザのプロンプト以外に分類する先頭 (packages/protocol/src/user-message-kind.ts)
NON_PROMPT_PREFIXES = ("Another Claude session sent a message:", "<teammate-message", "<agent-message",
                       "<cross-session-message", "[Cross-session ", "<bash-input>", "<bash-stdout>", "<bash-stderr>",
                       "<command-name>", "<command-message>", "<local-command-stdout>", "<task-notification>",
                       "[SYSTEM NOTIFICATION - NOT USER INPUT]")
AMBIGUOUS = "?ambiguous"
UNKNOWN_ROOM = "?unknown"


def checkpoint(stage):
    """中断の注入の試験で差し替える位置 (通常の実行では何もしない)。"""


def dumps(o):
    return json.dumps(o, ensure_ascii=False, separators=(",", ":"))


def sha(b):
    return hashlib.sha256(b).hexdigest()


def read_bytes(path):
    with open(path, "rb") as f:
        return f.read()


def fsync_dir(d):
    fd = os.open(d, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


# ---------- 拡張属性 (macOS の libc。XATTR_NOFOLLOW) ----------

_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
_libc.listxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_int]
_libc.listxattr.restype = ctypes.c_ssize_t
_libc.getxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
_libc.getxattr.restype = ctypes.c_ssize_t
_libc.setxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
_libc.setxattr.restype = ctypes.c_int
_libc.removexattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
_libc.removexattr.restype = ctypes.c_int
XATTR_NOFOLLOW = 0x0001


def _oserr(what, path):
    e = ctypes.get_errno()
    return OSError(e, f"{what}: {os.strerror(e)}", path)


def read_xattrs(path):
    """拡張属性の名前と値 (hex)。"""
    p = path.encode()
    n = _libc.listxattr(p, None, 0, XATTR_NOFOLLOW)
    if n < 0:
        raise _oserr("listxattr", path)
    if n == 0:
        return {}
    buf = ctypes.create_string_buffer(n)
    n = _libc.listxattr(p, buf, n, XATTR_NOFOLLOW)
    if n < 0:
        raise _oserr("listxattr", path)
    out = {}
    for name in (x for x in buf.raw[:n].split(b"\0") if x):
        m = _libc.getxattr(p, name, None, 0, 0, XATTR_NOFOLLOW)
        if m < 0:
            raise _oserr("getxattr", path)
        v = ctypes.create_string_buffer(max(m, 1))
        m = _libc.getxattr(p, name, v, m, 0, XATTR_NOFOLLOW)
        if m < 0:
            raise _oserr("getxattr", path)
        out[name.decode()] = v.raw[:m].hex()
    return out


def write_xattrs(path, attrs):
    """拡張属性を attrs と同一にする (余分な属性は削除する)。複製できない場合は例外。"""
    p = path.encode()
    for name in set(read_xattrs(path)) - set(attrs):
        if _libc.removexattr(p, name.encode(), XATTR_NOFOLLOW) != 0:
            raise _oserr("removexattr", path)
    for name, hexv in attrs.items():
        v = bytes.fromhex(hexv)
        if _libc.setxattr(p, name.encode(), v, len(v), 0, XATTR_NOFOLLOW) != 0:
            raise _oserr(f"setxattr {name}", path)
    if read_xattrs(path) != attrs:
        raise RuntimeError("拡張属性の複製の結果が元と一致しない")


# ---------- 対象のファイルの種別と境界 ----------

def projects_roots(config_glob):
    return [os.path.join(d, "projects") for d in sorted(glob.glob(os.path.expanduser(config_glob)))
            if os.path.isdir(os.path.join(d, "projects")) and not os.path.islink(d)]


def check_target(path, config_glob):
    """置換してよいファイルか。拒否する理由、または None。"""
    if not os.path.isabs(path) or os.path.normpath(path) != path:
        return "絶対パスの正規形ではない"
    if not path.endswith(".jsonl"):
        return "拡張子が .jsonl ではない"
    parts = path.split(os.sep)
    if "subagents" in parts:
        return "subagents 配下"
    cur = os.sep
    for part in parts[1:]:
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return "存在しない"
        if stat.S_ISLNK(st.st_mode):
            return "パス (親を含む) に symlink がある"
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode):
        return "通常ファイルではない"
    if st.st_nlink != 1:
        return f"ハードリンク数が {st.st_nlink}"
    if not any(path.startswith(root + os.sep) for root in projects_roots(config_glob)):
        return "設定ディレクトリの projects/ 配下ではない"
    return None


# ---------- room ログ ----------

def load_1on1_rooms():
    """1on1 の room と、room の id を持たない初期の event を照合する (mid, ts) の索引。"""
    rooms = {}
    ts_index = defaultdict(set)
    for p in glob.glob(os.path.join(ROOMS_DIR, "r*.jsonl")):
        rid = os.path.basename(p)[:-6]
        with open(p, encoding="utf-8") as f:
            ev = [json.loads(l) for l in f if l.strip()]
        if not any(e.get("type") == "kind" and e.get("kind") == "1on1" for e in ev):
            continue
        rooms[rid] = {
            "sids": [e.get("sid") for e in ev if e.get("type") == "member"],
            "msgs": {e["mid"]: e for e in ev if e.get("type") == "msg"},
        }
    # 衝突の判定には 1on1 以外の room も含める (同じ (mid, ts) が他の room にもあれば一意に決まらない)
    for p in glob.glob(os.path.join(ROOMS_DIR, "r*.jsonl")):
        rid = os.path.basename(p)[:-6]
        with open(p, encoding="utf-8") as f:
            for l in f:
                if '"type":"msg"' in l:
                    e = json.loads(l)
                    ts_index[(e["mid"], e.get("ts"))].add(rid)
    return rooms, ts_index


# ---------- 封筒の解析 ----------

def parse_event_line(line):
    """<event> 内の JSON の 1 行。読めない行 (本文の escape 等) は先頭側の type / r / mid / from / ts を正規表現で読む。"""
    try:
        e = json.loads(line)
        if isinstance(e, dict):
            return {"type": e.get("type"), "r": e.get("r"), "mid": e.get("mid"), "from": e.get("from"), "ts": e.get("ts")}
        return None
    except ValueError:
        mt = re.search(r'"type":"([a-z_]+)"', line)
        mr = re.search(r'"r":"(r\d+)"', line)
        mm = re.search(r'"mid":(\d+)', line)
        mf = re.search(r'"from":"([^"]+)"', line)
        mts = re.search(r'"ts":"([^"]+)"', line)
        if not (mt and (mr or (mm and mts))):
            return None
        return {"type": mt.group(1), "r": mr.group(1) if mr else None, "mid": int(mm.group(1)) if mm else None,
                "from": mf.group(1) if mf else None, "ts": mts.group(1) if mts else None}


def tn_events(text):
    """task-notification の封筒の <event> ブロックの event。戻り値: (event のリスト, 解釈できない行の数)。

    ブロックは封筒の最初の <event> から始まり、各 event は 1 行の JSON (JSON は改行を escape するため 1 行に収まる)。
    本文の文字列に </event> が含まれても、行全体が JSON として読める限り区切りと誤認しない。"""
    i = text.find("<event>")
    if i < 0:
        return [], 0
    events, unknown, ended = [], 0, False
    rest = text[i + len("<event>"):].split("\n")
    consumed = 0
    for line in rest:
        consumed += 1
        s = line.strip()
        if s.startswith("{"):
            e = None
            try:
                e = json.loads(s)
            except ValueError:
                if s.endswith("</event>"):
                    try:
                        e = json.loads(s[: -len("</event>")])
                        ended = True
                    except ValueError:
                        e = None
                if e is None:
                    pe = parse_event_line(s)
                    if pe is None:
                        unknown += 1
                    else:
                        events.append(pe)
                    if "</event>" in s:
                        ended = True
                    if ended:
                        break
                    continue
            if isinstance(e, dict):
                events.append({"type": e.get("type"), "r": e.get("r"), "mid": e.get("mid"), "from": e.get("from"), "ts": e.get("ts")})
            else:
                unknown += 1
            if ended:
                break
        elif "</event>" in s:
            break  # 返信の案内等の地の文の行で終わる
    # ブロックの外に msg の event らしき行が残る場合は、区切りを誤認した可能性があるため解釈できない扱いにする
    tail = "\n".join(rest[consumed:])
    if '"type":"msg"' in tail:
        unknown += 1
    return events, unknown


def envelope_of(o):
    """正規の形の封筒を持つ行の (置き場, 文字列, 形)。正規でない行は (置き場, 文字列, None)、対象外の行は None。

    正規の形 (実物で確認した書式のみ):
      user       : promptSource "system" かつ origin.kind "task-notification" かつ content が <task-notification> で始まる
                   promptSource "system" かつ origin.kind "peer" かつ content が "Another Claude session sent a message:\\n<cross-session-message" で始まる
      attachment : queued_command かつ origin なし かつ commandMode "task-notification" かつ prompt が <task-notification> で始まる
                   queued_command かつ origin.kind "peer" かつ prompt が <cross-session-message で始まる
      queue      : content が <task-notification> または <cross-session-message で始まる
    本文の途中に引用として現れる event / 封筒は対象にしない。"""
    t = o.get("type")
    if t == "user":
        c = (o.get("message") or {}).get("content")
        if not isinstance(c, str):
            return None
        kind = (o.get("origin") or {}).get("kind")
        if o.get("promptSource") == "system" and kind == "task-notification" and c.startswith(TN_HEAD):
            return ("user", c, "event")
        if o.get("promptSource") == "system" and kind == "peer" and c.startswith(PEER_BANNER + CSM_HEAD):
            return ("user", c, "cross-session")
        return ("user", c, None)
    if t == "attachment":
        a = o.get("attachment") or {}
        p = a.get("prompt")
        if a.get("type") != "queued_command" or not isinstance(p, str):
            return None
        kind = (a.get("origin") or {}).get("kind")
        if kind is None and a.get("commandMode") == "task-notification" and p.startswith(TN_HEAD):
            return ("attachment", p, "event")
        if kind == "peer" and p.startswith(CSM_HEAD):
            return ("attachment", p, "cross-session")
        return ("attachment", p, None)
    if t == "queue-operation":
        c = o.get("content")
        if not isinstance(c, str):
            return None
        if c.startswith(TN_HEAD):
            return ("queue", c, "event")
        if c.startswith(CSM_HEAD):
            return ("queue", c, "cross-session")
        return ("queue", c, None)
    return None


def refs_of(text, form, ts_index):
    """正規の封筒の room の参照。戻り値: (msg 参照のリスト, msg 以外の event のリスト, 解釈できない行の数)。"""
    msgs, others = [], []
    if form == "event":
        events, unknown = tn_events(text)
        for e in events:
            if e["type"] == "msg":
                r = e["r"]
                if r is None:
                    # 初期の subscribe は event に r を持たない: (mid, ts) を room ログと照合する。複数の room に一致する場合は決定しない
                    cands = ts_index.get((e["mid"], e.get("ts")), set())
                    r = next(iter(cands)) if len(cands) == 1 else (AMBIGUOUS if cands else UNKNOWN_ROOM)
                msgs.append((r, e["mid"], e["from"]))
            else:
                others.append((e["type"], e["r"]))
        return msgs, others, unknown
    # cross-session: 封筒の開始タグ (本文より前) の属性のみを読む
    start = len(PEER_BANNER) if text.startswith(PEER_BANNER) else 0
    m = CSM_OPEN_RE.match(text, start)
    if not m:
        return [], [], 1
    attrs = dict(ATTR_RE.findall(m.group(1)))
    rm = ROOM_MID_RE.match(attrs.get("ccmsg-mid", ""))
    if attrs.get("from") != "ccmsg" or not rm:
        return [], [], 0
    frm = attrs.get("ccmsg-from")
    return [(rm.group(1), int(rm.group(2)), "u1" if frm == "user" else frm)], [], 0


def loose_has_1on1_u1(text, rooms):
    """報告用: 文字列のどこかに 1on1 の u1 の msg の event または直送の封筒が現れるか (引用も含む)。"""
    for body in LOOSE_EVENT_RE.findall(text):
        for line in body.split("\n"):
            pe = parse_event_line(line.strip()) if line.strip().startswith("{") else None
            if pe and pe["type"] == "msg" and pe["from"] == "u1" and pe["r"] in rooms:
                return True
    for m in CSM_OPEN_RE.finditer(text):
        attrs = dict(ATTR_RE.findall(m.group(1)))
        rm = ROOM_MID_RE.match(attrs.get("ccmsg-mid", ""))
        if rm and rm.group(1) in rooms and attrs.get("ccmsg-from") == "user":
            return True
    return False


def judge(text, form, rooms, ts_index):
    """行の扱いの判定。('convert', room, [mid...], had_a1) / ('skip', 理由) / None (1on1 の u1 の msg を含まない)。"""
    msgs, others, unknown = refs_of(text, form, ts_index)
    mine = [(r, mid, f) for r, mid, f in msgs if r in rooms]
    if not any(f == "u1" for _, _, f in mine):
        if any(r == AMBIGUOUS and f == "u1" for r, _, f in msgs):
            return ("skip", "(mid, ts) が複数の room に一致する")
        return None
    room_ids = {r for r, _, _ in mine}
    if len(room_ids) != 1:
        return ("skip", "1on1 の複数の room の msg を含む")
    room = next(iter(room_ids))
    if any(r == AMBIGUOUS for r, _, _ in msgs):
        return ("skip", "(mid, ts) が複数の room に一致する")
    if any(r != room for r, _, _ in msgs):
        return ("skip", "他の room の msg を含む")
    # r を持たない msg 以外の event (初期の per-room の subscribe の kind / title / member) は本文を持たないため同じ room とみなす
    if any(r is not None and r != room for _, r in others):
        return ("skip", "他の room の event を含む")
    if unknown:
        return ("skip", "解釈できない event 行を含む")
    mids = []
    for r, mid, f in mine:
        if f != "u1":
            continue  # a1 の自分の投稿のエコー: Bash の ccmsg post の呼び出しが残るため置換後の本文には含めない
        if mid is None:
            return ("skip", "mid を読めない u1 の event を含む")
        m = rooms[room]["msgs"].get(mid)
        if m is None:
            return ("skip", "room ログに無い mid を参照する")
        if m.get("from") != "u1":
            return ("skip", "room ログ上の送信者が u1 ではない")
        if mid not in mids:
            mids.append(mid)
    return ("convert", room, mids, any(f != "u1" for _, _, f in mine))


def is_slash_command_prompt(text):
    """webui の parseSlashCommandPrompt (packages/protocol/src/user-message-kind.ts) と同じ規則: <command-name> と空でない <command-args> を持つ。"""
    name = re.search(r"<command-name>([\s\S]*?)</command-name>", text)
    args = re.search(r"<command-args>([\s\S]*?)</command-args>", text)
    return bool(name and name.group(1).strip() and args and args.group(1).strip())


def body_of(room, mids, rooms):
    return "\n\n".join(rooms[room]["msgs"][mid]["msg"] for mid in mids)


def convert_row(o, place, text):
    """行の本文を room ログの全文に置換し、通常のユーザのプロンプトの属性にする。uuid 等の連鎖の属性は変更しない。"""
    if place == "user":
        o["message"]["content"] = text
        for k in ("isMeta", "queueSkipAttachments", "queueSkipSlashCommands"):
            o.pop(k, None)
        o["promptSource"] = "typed"
        o["origin"] = {"kind": "human"}
        if "turnOrigin" in o:
            o["turnOrigin"] = "human"
    elif place == "attachment":
        a = o["attachment"]
        a["prompt"] = text
        a["origin"] = {"kind": "human"}
        a["commandMode"] = "prompt"
        for k in ("isMeta", "rendered", "renderedInHumanTurn"):
            a.pop(k, None)
    elif place == "queue":
        o["content"] = text
    return o


# ---------- 実行中のセッションの判定 ----------

def live_sids(config_glob):
    sids = set()
    for p in glob.glob(os.path.join(os.path.expanduser(config_glob), "sessions", "*.json")):
        try:
            with open(p) as f:
                s = json.load(f)
            os.kill(int(s["pid"]), 0)
            sids.add(s.get("sessionId"))
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return sids


def is_active(path, st, sids, minutes):
    sid = os.path.basename(path)[:-6]
    if sid in sids:
        return "実行中のセッション (sessions/*.json の pid が生存)"
    if time.time() - st.st_mtime < minutes * 60:
        return f"{minutes} 分以内に更新された"
    return None


# ---------- plan ----------

def candidate_files(explicit, config_glob):
    if explicit:
        return [os.path.abspath(f) for f in explicit]
    out = subprocess.run(["rg", "-l", "-F", "--hidden", "--no-ignore", "--glob", "*.jsonl", "-e", '\\"type\\":\\"msg\\"', "-e", 'ccmsg-mid=\\"r']
                         + projects_roots(config_glob), capture_output=True, text=True).stdout.split("\n")
    return sorted(f for f in out if f)


def plan_file(path, rooms, ts_index, stats, skipped, excluded, nonprompt):
    """1 ファイルの置換の計画。戻り値: (変更のリスト, 元の内容, 変換後の内容)。"""
    raw = read_bytes(path)
    lines = raw.split(b"\n")
    cands = []  # (行の index, 行, 置き場, 形, 判定の結果)
    for i, lb in enumerate(lines):
        if not lb.strip():
            continue
        l = lb.decode("utf-8")
        if '\\"type\\":\\"msg\\"' not in l and 'ccmsg-mid=\\"r' not in l:
            continue
        try:
            o = json.loads(l)
        except ValueError:
            stats["parse_error_line"] += 1
            continue
        env = envelope_of(o)
        if env is None:
            continue
        place, text, form = env
        if form is None:
            if loose_has_1on1_u1(text, rooms):
                kind = f"{o.get('type')}/promptSource={o.get('promptSource')}/origin={(o.get('origin') or {}).get('kind')}" if place == "user" else place
                excluded.append({"file": path, "line": i + 1, "kind": kind})
                stats[f"excluded_noncanonical_{place}"] += 1
            continue
        j = judge(text, form, rooms, ts_index)
        if j is None:
            continue
        if j[0] == "skip":
            skipped.append({"file": path, "line": i + 1, "place": place, "reason": j[1]})
            continue
        cands.append((i, o, place, form, j))

    decided = {}  # 行の index -> (room, mids)
    # 1. 配送の行 (user / attachment): 同じファイルで既に配送された msg (subscribe の replay・Monitor の再起動・封筒の切り替えの期間の二重配送) は置換しない
    seen = set()
    delivered = []  # (行の index, room, mids)
    for i, o, place, form, (_, room, all_mids, had_a1) in cands:
        if place == "queue":
            continue
        mids = [m for m in all_mids if (room, m) not in seen]
        if not mids:
            stats[f"dup_rows_left_as_is_{place}"] += 1
            continue
        if len(mids) < len(all_mids):
            stats["rows_partially_dup"] += 1
        seen.update((room, m) for m in mids)
        decided[i] = (room, mids)
        delivered.append((i, room, tuple(mids)))
    # 2. queue-operation の enqueue: webui の pairQueuedTurns は、enqueue を後続の同じ本文の配送の行と 1 対 1 で対応させて降格させる。
    #    対応する配送の行が無い enqueue を置換すると、ユーザの吹き出しとして重複して表示されるため、次の場合のみ置換する
    #    - 後続の置換する配送の行のうち、同じ msg の組で、まだ他の enqueue と対応していないものがある
    #    - その msg がこのファイルで一度も配送されていない (queue のみの記録。最初の 1 行のみ)
    delivered_msgs = {(room, m) for _, room, mids in delivered for m in mids}
    claimed, queue_only_done = set(), set()
    for i, o, place, form, (_, room, all_mids, had_a1) in cands:
        if place != "queue":
            continue
        key = tuple(all_mids)
        if o.get("operation") == "enqueue":
            if is_slash_command_prompt(body_of(room, list(key), rooms)):
                # 引数付きの slash command の形の本文は、webui が配送の行を slashCommandPromptSegments で読むため enqueue と対応しない。
                # 置換すると重複して表示されるため、enqueue は封筒のまま残す
                stats["queue_left_as_is_slash_command_body"] += 1
                continue
            d = next((k for k, (di, droom, dmids) in enumerate(delivered)
                      if di > i and droom == room and dmids == key and k not in claimed), None)
            if d is not None:
                claimed.add(d)
                decided[i] = (room, list(key))
                continue
            if not any((room, m) in delivered_msgs for m in key) and (room, key) not in queue_only_done:
                queue_only_done.add((room, key))
                decided[i] = (room, list(key))
                continue
        elif all((room, m) in delivered_msgs for m in key) or (room, key) in queue_only_done:
            # remove 等の行は表示に関与しない (meta)。置換される msg の組のみ本文を揃える
            decided[i] = (room, list(key))
            continue
        stats["dup_rows_left_as_is_queue"] += 1

    changes = []
    for i, o, place, form, (_, room, all_mids, had_a1) in cands:
        if i not in decided:
            continue
        room, mids = decided[i]
        new_text = body_of(room, mids, rooms)
        lb = lines[i]
        nb = dumps(convert_row(o, place, new_text)).encode("utf-8")
        changes.append({"line": i + 1, "place": place, "room": room, "mids": mids, "form": form,
                        "old_sha": sha(lb), "new_sha": sha(nb)})
        lines[i] = nb
        stats[f"rows_{place}"] += 1
        stats[f"forms_{form}"] += 1
        if len(mids) > 1:
            stats["rows_joining_multiple_msgs"] += 1
        if had_a1:
            stats["rows_dropping_a1_echo"] += 1
        if place != "queue" and new_text.lstrip().startswith(NON_PROMPT_PREFIXES):
            nonprompt.append({"file": path, "line": i + 1})
    return changes, raw, b"\n".join(lines)


def cmd_plan(args):
    rooms, ts_index = load_1on1_rooms()
    sids = live_sids(args.config_glob)
    plan = {"created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "config_glob": args.config_glob, "files": []}
    delivered = defaultdict(set)   # (room, mid) -> files (user / attachment の行で置換されるもの)
    queued = defaultdict(set)      # (room, mid) -> files (queue-operation のみ)
    skipped, excluded, nonprompt, rejected = [], [], [], []
    stats = Counter()
    for path in candidate_files(args.files, args.config_glob):
        reason = check_target(path, args.config_glob)
        if reason:
            if "subagents" not in reason:
                rejected.append({"file": path, "reason": reason})
            continue
        st = os.lstat(path)
        changes, raw, new = plan_file(path, rooms, ts_index, stats, skipped, excluded, nonprompt)
        if not changes:
            continue
        for c in changes:
            for mid in c["mids"]:
                (delivered if c["place"] != "queue" else queued)[(c["room"], mid)].add(path)
        plan["files"].append({"path": path, "size": st.st_size, "mtime_ns": st.st_mtime_ns, "atime_ns": st.st_atime_ns,
                              "birthtime": st.st_birthtime, "ino": st.st_ino, "sha": sha(raw), "new_sha": sha(new),
                              "active": is_active(path, st, sids, args.active_minutes), "changes": changes})
    # 対応付けの失敗: u1 の msg のうち、どの transcript でも配送の行が置換されないもの
    unmatched = []
    u1_total = 0
    for rid, r in rooms.items():
        for mid, m in r["msgs"].items():
            if m.get("from") != "u1":
                continue
            u1_total += 1
            if (rid, mid) in delivered:
                stats["u1_delivered_rows"] += 1
                if len(delivered[(rid, mid)]) > 1:
                    stats["u1_in_multiple_files"] += 1
            elif (rid, mid) in queued:
                stats["u1_queue_only"] += 1
            else:
                unmatched.append({"room": rid, "mid": mid, "ts": m.get("ts"), "len": len(m.get("msg", ""))})
    ambiguous_keys = sum(1 for v in ts_index.values() if len(v) > 1)
    plan.update(unmatched=unmatched, skipped=skipped, excluded_noncanonical=excluded, nonprompt_bodies=nonprompt, rejected=rejected)
    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "plan.json"), "w") as f:
        json.dump(plan, f, ensure_ascii=False, indent=1)
    # dry-run の一覧 (本文は含めない)。設定ディレクトリの名前は、ホーム配下に無いパスでは "?"
    home = os.path.expanduser("~") + os.sep
    cfg = lambda p: p[len(home):].split(os.sep)[0] if p.startswith(home) else "?"
    with open(os.path.join(args.out, "dry-run.tsv"), "w") as f:
        f.write("config_dir\tfile\tactive\tchanged_lines\tuser\tattachment\tqueue\n")
        for x in plan["files"]:
            c = Counter(ch["place"] for ch in x["changes"])
            f.write(f"{cfg(x['path'])}\t{x['path']}\t{x['active'] or ''}\t{len(x['changes'])}\t{c['user']}\t{c['attachment']}\t{c['queue']}\n")
    for name, rows, cols in (("unmatched.tsv", unmatched, ("room", "mid", "ts", "len")),
                             ("skipped.tsv", skipped, ("file", "line", "place", "reason")),
                             ("excluded.tsv", excluded, ("file", "line", "kind")),
                             ("rejected.tsv", rejected, ("file", "reason"))):
        with open(os.path.join(args.out, name), "w") as f:
            f.write("\t".join(cols) + "\n")
            for r in rows:
                f.write("\t".join(str(r[c]) for c in cols) + "\n")
    summary = {
        "1on1_rooms": len(rooms), "u1_msgs": u1_total,
        "files_to_change": len(plan["files"]),
        "files_per_config_dir": dict(Counter(cfg(x["path"]) for x in plan["files"])),
        "files_excluded_as_active": sum(1 for x in plan["files"] if x["active"]),
        "files_rejected": len(rejected),
        "lines_to_change": sum(len(x["changes"]) for x in plan["files"]),
        "unmatched_u1": len(unmatched), "unmatched_rooms": len({u["room"] for u in unmatched}),
        "skipped_rows": len(skipped), "skip_reasons": dict(Counter(s["reason"] for s in skipped)),
        "excluded_noncanonical_rows": len(excluded), "excluded_kinds": dict(Counter(e["kind"] for e in excluded)),
        "nonprompt_bodies": len(nonprompt),
        "ambiguous_mid_ts_keys": ambiguous_keys,
        **{k: v for k, v in sorted(stats.items())},
    }
    with open(os.path.join(args.out, "summary.json"), "w") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))


# ---------- apply ----------

class Journal:
    """復旧用の記録 (JSON Lines)。1 レコードごとに fsync する。"""

    def __init__(self, backup):
        self.path = os.path.join(backup, "journal.jsonl")
        self.f = open(self.path, "a")

    def write(self, **rec):
        rec["at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        self.f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        self.f.flush()
        os.fsync(self.f.fileno())


def read_journal(backup):
    p = os.path.join(backup, "journal.jsonl")
    if not os.path.exists(p):
        return []
    out = []
    with open(p) as f:
        for l in f:
            try:
                out.append(json.loads(l))
            except ValueError:
                continue  # 書き込みの途中で中断した最終行
    return out


def set_times(path, atime_ns, birth_s, mtime_ns):
    """atime / mtime と作成時刻 (birthtime) を元の値に設定し、3 つとも照合する。

    macOS (APFS) では、作成時刻より前の mtime を設定すると作成時刻もその値まで戻る。この性質を使い、いったん mtime に元の作成時刻を設定してから元の mtime を設定する。rename で置き換えた新しい inode の作成時刻は置換の時刻になり、daemon の fork-origin (packages/daemon/src/fork-origin.ts) が作成時刻で祖先と fork の順序を判定するため、戻す必要がある。"""
    os.utime(path, ns=(atime_ns, int(birth_s * 1e9)), follow_symlinks=False)
    checkpoint("during_times")
    os.utime(path, ns=(atime_ns, mtime_ns), follow_symlinks=False)
    st = os.lstat(path)
    if st.st_mtime_ns != mtime_ns:
        raise RuntimeError("mtime の再設定に失敗した")
    if st.st_atime_ns != atime_ns:
        raise RuntimeError("atime の再設定に失敗した")
    if abs(st.st_birthtime - birth_s) > 1e-3:
        raise RuntimeError("作成時刻 (birthtime) の再設定に失敗した")


def backup_path(backup, path):
    return os.path.join(backup, "files", path.lstrip("/"))


def tmp_paths(path):
    d, b = os.path.dirname(path), os.path.basename(path)
    return {"new": os.path.join(d, f".{b}.room-migrate.tmp"), "revert": os.path.join(d, f".{b}.room-revert.tmp"),
            "restore": os.path.join(d, f".{b}.room-restore.tmp")}


def write_file(path, data, attrs, mode):
    with open(path, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(path, mode)
    write_xattrs(path, attrs)


def verify_content(path, orig, planned, expected_sha):
    data = read_bytes(path)
    if sha(data) != expected_sha:
        raise RuntimeError("置換後の内容が計画と一致しない")
    new = data.split(b"\n")
    old = orig.split(b"\n")
    if len(new) != len(old):
        raise RuntimeError("行数の不一致")
    for i, (a, b) in enumerate(zip(old, new)):
        if (i + 1) not in planned and a != b:
            raise RuntimeError(f"計画外の {i + 1} 行目が変化した")
        if b.strip():
            json.loads(b.decode("utf-8"))


def read_fd(fd):
    """開いたままの fd の全体を先頭から EOF まで読む (pread が要求より短く返す場合に備えて繰り返す)。"""
    st = os.fstat(fd)
    chunks, off = [], 0
    while True:
        b = os.pread(fd, 1 << 24, off)
        if not b:
            break
        chunks.append(b)
        off += len(b)
    return st, b"".join(chunks)


def apply_one(x, args, rooms, sids, journal):
    """1 ファイルの適用。戻り値: 状態の文字列。"""
    path = x["path"]
    reason = check_target(path, args.config_glob)
    if reason:
        return f"skipped: 対象外のファイル ({reason})"
    st = os.lstat(path)
    raw = read_bytes(path)
    cur = sha(raw)
    if cur == x["new_sha"]:
        return "already_applied"
    if cur != x["sha"] or st.st_size != x["size"] or st.st_mtime_ns != x["mtime_ns"] or st.st_ino != x["ino"]:
        return "skipped: plan の作成後に変更された"
    act = is_active(path, st, sids, args.active_minutes)
    if act:
        return f"skipped: 実行中の可能性 ({act})"
    attrs = read_xattrs(path)
    # 1. バックアップ (内容・拡張属性・時刻を保持し、照合する)。別の内容の既存のバックアップは上書きしない
    bp = backup_path(args.backup, path)
    if os.path.exists(bp):
        if sha(read_bytes(bp)) != x["sha"]:
            return "skipped: 既存のバックアップの内容が異なる"
    else:
        os.makedirs(os.path.dirname(bp), exist_ok=True)
        write_file(bp + ".partial", raw, attrs, stat.S_IMODE(st.st_mode))
        if sha(read_bytes(bp + ".partial")) != x["sha"]:
            raise RuntimeError("バックアップの sha の不一致")
        os.replace(bp + ".partial", bp)
        fsync_dir(os.path.dirname(bp))
    set_times(bp, st.st_atime_ns, st.st_birthtime, st.st_mtime_ns)
    # 2. 置換後の内容を作成する (計画した行のみ。各行の旧 sha と新 sha を照合する)
    lines = raw.split(b"\n")
    planned = {c["line"]: c for c in x["changes"]}
    for ln, c in planned.items():
        if sha(lines[ln - 1]) != c["old_sha"]:
            return f"skipped: {ln} 行目の sha の不一致"
        o = json.loads(lines[ln - 1].decode("utf-8"))
        env = envelope_of(o)
        nb = dumps(convert_row(o, env[0], body_of(c["room"], c["mids"], rooms))).encode("utf-8")
        if sha(nb) != c["new_sha"]:
            return f"skipped: {ln} 行目の変換結果が plan と異なる"
        lines[ln - 1] = nb
    out = b"\n".join(lines)
    if sha(out) != x["new_sha"]:
        return "skipped: 変換後の内容が plan と異なる"
    # 3. 復旧用の記録 (置換の前に永続化する。restore はこの記録とバックアップの一覧から対象を検出する)
    tmps = tmp_paths(path)
    journal.write(event="begin", path=path, backup=bp, orig_sha=x["sha"], new_sha=x["new_sha"], size=st.st_size,
                  mtime_ns=st.st_mtime_ns, atime_ns=st.st_atime_ns, birthtime=st.st_birthtime, ino=st.st_ino,
                  mode=stat.S_IMODE(st.st_mode), xattrs=attrs, tmp=tmps["new"])
    # 4. 一時ファイルの作成と検証 (行数・計画外の行の不変・全行の parse・拡張属性)
    write_file(tmps["new"], out, attrs, stat.S_IMODE(st.st_mode))
    verify_content(tmps["new"], raw, set(planned), x["new_sha"])
    checkpoint("before_replace")
    # 5. 置換の直前の再照合: 置換前の inode を開いたまま、全体の sha を照合する
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fst, data = read_fd(fd)
        if fst.st_ino != st.st_ino or fst.st_nlink != 1 or sha(data) != x["sha"]:
            os.unlink(tmps["new"])
            journal.write(event="aborted", path=path, stage="before_replace", reason="置換の直前に元のファイルが変更された")
            return "skipped: 置換の直前に元のファイルが変更された"
        os.replace(tmps["new"], path)
        fsync_dir(os.path.dirname(path))
        journal.write(event="replaced", path=path)
        checkpoint("after_replace")
        # 6. 置換の直後の再照合: 置換前の inode (開いたままの fd) に追記が無いこと
        fst2, data2 = read_fd(fd)
        if sha(data2) != x["sha"]:
            return revert_after_append(path, x, data2, fst2, st, attrs, tmps, journal)
    finally:
        os.close(fd)
    # 7. 置換後の再検証 (時刻の再設定より前に読む)
    checkpoint("during_verify")
    verify_content(path, raw, set(planned), x["new_sha"])
    if read_xattrs(path) != attrs:
        raise RuntimeError("置換後の拡張属性が元と一致しない")
    # 8. mtime / atime / 作成時刻の再設定
    set_times(path, st.st_atime_ns, st.st_birthtime, st.st_mtime_ns)
    journal.write(event="done", path=path, status="applied", changed=len(planned))
    return "applied"


def revert_after_append(path, x, data2, fst2, st, attrs, tmps, journal):
    """置換の直後に、置換前の inode への追記を検出した場合に元に戻す (追記を含む置換前の inode の内容を置き直す)。"""
    cur = sha(read_bytes(path))
    if cur != x["new_sha"]:
        journal.write(event="conflict", path=path, reason="置換前と置換後の両方のファイルが変更された")
        raise RuntimeError("置換前と置換後の両方のファイルが変更された (手動で確認が必要)")
    write_file(tmps["revert"], data2, attrs, stat.S_IMODE(st.st_mode))
    os.replace(tmps["revert"], path)
    fsync_dir(os.path.dirname(path))
    set_times(path, fst2.st_atime_ns, st.st_birthtime, fst2.st_mtime_ns)
    journal.write(event="done", path=path, status="skipped", reason="置換の直後に置換前のファイルへの追記を検出したため元に戻した",
                  reverted_sha=sha(data2), mtime_ns=fst2.st_mtime_ns, atime_ns=fst2.st_atime_ns)
    return "skipped: 置換の直後に追記を検出したため元に戻した"


def cmd_apply(args):
    if not args.yes:
        sys.exit("apply は --yes が必要です (実物の transcript を書き換えます)")
    with open(args.plan) as f:
        plan = json.load(f)
    rooms, _ = load_1on1_rooms()
    sids = live_sids(args.config_glob)
    os.makedirs(args.backup, exist_ok=True)
    journal = Journal(args.backup)
    done = Counter()
    for n, x in enumerate(plan["files"]):
        if args.limit is not None and done["applied"] >= args.limit:
            break
        try:
            status = apply_one(x, args, rooms, sids, journal)
        except BaseException as e:
            # 置換前の一時ファイルを削除し、中断を記録する。置換後の状態は restore が記録とバックアップから戻す
            t = tmp_paths(x["path"])
            for p in (t["new"], t["revert"]):
                if os.path.exists(p):
                    os.unlink(p)
            journal.write(event="aborted", path=x["path"], reason=f"{type(e).__name__}: {e}")
            if not isinstance(e, Exception):
                raise
            status = f"error: {e}"
        done[status.split(":")[0]] += 1
        print(f"[{n + 1}/{len(plan['files'])}] {status} {x['path']}")
    print(dict(done))
    if done["error"]:
        sys.exit(1)


# ---------- restore ----------

def cmd_restore(args):
    if not args.yes:
        sys.exit("restore は --yes が必要です")
    begins = {}
    for rec in read_journal(args.backup):
        if rec.get("event") == "begin":
            begins[rec["path"]] = rec
    files_dir = os.path.join(args.backup, "files")
    listed = {}
    for root, _, fs in os.walk(files_dir):
        for fn in fs:
            if fn.endswith(".partial"):
                continue
            bp = os.path.join(root, fn)
            listed[os.sep + os.path.relpath(bp, files_dir)] = bp
    targets = sorted(set(begins) | set(listed))
    if listed and not targets:
        sys.exit("バックアップがあるが復元の対象を検出できない")
    journal = Journal(args.backup)
    ok, failed = 0, 0
    for path in targets:
        rec = begins.get(path)
        bp = rec["backup"] if rec else listed[path]
        try:
            for p in tmp_paths(path).values():
                if os.path.exists(p):
                    os.unlink(p)
            borig = read_bytes(bp)
            bst = os.lstat(bp)
            orig_sha = rec["orig_sha"] if rec else sha(borig)
            if sha(borig) != orig_sha:
                raise RuntimeError("バックアップの内容が記録と一致しない")
            atime_ns, mtime_ns, birth = ((rec["atime_ns"], rec["mtime_ns"], rec["birthtime"]) if rec
                                         else (bst.st_atime_ns, bst.st_mtime_ns, bst.st_birthtime))
            attrs = rec["xattrs"] if rec else read_xattrs(bp)
            mode = rec["mode"] if rec else stat.S_IMODE(bst.st_mode)
            cur = sha(read_bytes(path)) if os.path.exists(path) else None
            if cur == orig_sha:
                action = "内容は元のまま"
            elif rec and cur == rec["new_sha"]:
                t = tmp_paths(path)["restore"]
                write_file(t, borig, attrs, mode)
                os.replace(t, path)
                fsync_dir(os.path.dirname(path))
                action = "バックアップから戻した"
            else:
                raise RuntimeError("現在の内容が元とも置換後とも一致しない (適用後の追記の可能性。手動で確認が必要)")
            if read_xattrs(path) != attrs:
                write_xattrs(path, attrs)
            set_times(path, atime_ns, birth, mtime_ns)
            if sha(read_bytes(path)) != orig_sha:
                raise RuntimeError("復元後の内容が元と一致しない")
            st = os.lstat(path)
            if st.st_mtime_ns != mtime_ns:
                raise RuntimeError("復元後の mtime が元と一致しない")
            journal.write(event="restored", path=path, action=action)
            print(f"restored ({action}) {path}")
            ok += 1
        except Exception as e:
            journal.write(event="restore_failed", path=path, reason=str(e))
            print(f"failed {path}: {e}")
            failed += 1
    print({"restored": ok, "failed": failed})
    if failed or (listed and ok == 0):
        sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("plan")
    p.add_argument("--out", required=True)
    p.add_argument("--files", nargs="*")
    p.add_argument("--config-glob", default=DEFAULT_CONFIG_GLOB)
    p.add_argument("--active-minutes", type=int, default=60)
    a = sub.add_parser("apply")
    a.add_argument("--plan", required=True)
    a.add_argument("--backup", required=True)
    a.add_argument("--config-glob", default=DEFAULT_CONFIG_GLOB)
    a.add_argument("--active-minutes", type=int, default=60)
    a.add_argument("--limit", type=int)
    a.add_argument("--yes", action="store_true")
    r = sub.add_parser("restore")
    r.add_argument("--backup", required=True)
    r.add_argument("--yes", action="store_true")
    args = ap.parse_args()
    {"plan": cmd_plan, "apply": cmd_apply, "restore": cmd_restore}[args.cmd](args)


if __name__ == "__main__":
    main()
