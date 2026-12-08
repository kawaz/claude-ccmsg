#!/usr/bin/env python3
"""1on1 room のユーザのメッセージを transcript の通常のユーザのプロンプトへ置換する、1 回のみ実行する移行スクリプト。

ccmsg の製品のコードではない (パッケージ・テスト・リリースの対象外)。経緯と判断は同名の findings (2026-12-08-room-1on1-transcript-migration.md) を参照する。

置換の方式: room の封筒 (task-notification の <event>、cross-session-message の ccmsg-mid="rNmM") を持つ行の本文を、room ログの全文に置換する。行の追加・削除はしない (uuid / parentUuid / timestamp は不変)。

  plan    : 全 transcript を読み取りのみで走査し、置換の計画 (plan.json) と dry-run の一覧を出力する
  apply   : plan.json に従い、バックアップ → 書き換え → mtime の再設定 → 全行の parse の検証 を 1 ファイルずつ実行する
  restore : apply のバックアップから mtime を含めて元に戻す

usage:
  migrate.py plan    --out DIR [--files F...] [--active-minutes N]
  migrate.py apply   --plan DIR/plan.json --backup DIR [--active-minutes N] [--limit N] --yes
  migrate.py restore --backup DIR --yes
"""
import argparse, glob, hashlib, json, os, re, shutil, subprocess, sys, time
from collections import Counter, defaultdict

ROOMS_DIR = os.path.expanduser("~/.local/share/ccmsg/rooms")
EVENT_RE = re.compile(r"<event>([\s\S]*?)</event>")
TM_RE = re.compile(r"<(teammate-message|agent-message)([^>]*)>([\s\S]*?)</\1>")
CSM_RE = re.compile(r'<cross-session-message((?:\s+[a-z-]+="[^"]*")*)\s*>')
ATTR_RE = re.compile(r'([a-z-]+)="([^"]*)"')
ROOM_MID_RE = re.compile(r"^(r\d+)m(\d+)$")
# webui の classifyUserText がユーザのプロンプト以外に分類する先頭 (packages/protocol/src/user-message-kind.ts)
NON_PROMPT_PREFIXES = ("Another Claude session sent a message:", "<teammate-message", "<agent-message",
                       "<cross-session-message", "[Cross-session ", "<bash-input>", "<bash-stdout>", "<bash-stderr>",
                       "<command-name>", "<command-message>", "<local-command-stdout>", "<task-notification>",
                       "[SYSTEM NOTIFICATION - NOT USER INPUT]")


def dumps(o):
    return json.dumps(o, ensure_ascii=False, separators=(",", ":"))


def sha(b):
    return hashlib.sha256(b).hexdigest()


# ---------- room ログ ----------

TS_INDEX = {}


def load_1on1_rooms():
    rooms = {}
    for p in glob.glob(os.path.join(ROOMS_DIR, "r*.jsonl")):
        rid = os.path.basename(p)[:-6]
        ev = [json.loads(l) for l in open(p, encoding="utf-8") if l.strip()]
        if not any(e.get("type") == "kind" and e.get("kind") == "1on1" for e in ev):
            continue
        rooms[rid] = {
            "sids": [e.get("sid") for e in ev if e.get("type") == "member"],
            "msgs": {e["mid"]: e for e in ev if e.get("type") == "msg"},
        }
        for e in ev:
            if e.get("type") == "msg":
                TS_INDEX[(e["mid"], e.get("ts"))] = rid
    return rooms


# ---------- 行の解析 ----------

def carrier(o):
    """封筒を運ぶ文字列と、その置き場の種類。対象外の行は (None, None)。"""
    t = o.get("type")
    if t == "user":
        c = (o.get("message") or {}).get("content")
        return ("user", c) if isinstance(c, str) else (None, None)
    if t == "attachment":
        a = o.get("attachment") or {}
        p = a.get("prompt")
        return ("attachment", p) if a.get("type") == "queued_command" and isinstance(p, str) else (None, None)
    if t == "queue-operation":
        c = o.get("content")
        return ("queue", c) if isinstance(c, str) else (None, None)
    return (None, None)


def parse_event_line(el):
    """<event> 内の 1 行。JSON として読めない行 (本文の escape 等) は先頭側の r / mid / from / type を正規表現で読む。"""
    try:
        e = json.loads(el)
        if isinstance(e, dict):
            return {"type": e.get("type"), "r": e.get("r"), "mid": e.get("mid"), "from": e.get("from"), "ts": e.get("ts")}
        return None
    except Exception:
        mt = re.search(r'"type":"([a-z_]+)"', el)
        mr = re.search(r'"r":"(r\d+)"', el)
        mm = re.search(r'"mid":(\d+)', el)
        mf = re.search(r'"from":"([^"]+)"', el)
        mts = re.search(r'"ts":"([^"]+)"', el)
        if not (mt and (mr or (mm and mts))):
            return None
        return {"type": mt.group(1), "r": mr.group(1) if mr else None, "mid": int(mm.group(1)) if mm else None,
                "from": mf.group(1) if mf else None, "ts": mts.group(1) if mts else None, "broken": True}


def refs_of(text):
    """文字列中の room の参照。戻り値: (msg 参照のリスト, msg 以外の room event のリスト, 解釈できない event 行の数, 封筒の形)"""
    msgs, others, unknown, forms = [], [], 0, set()
    if "<event>" in text:
        for body in EVENT_RE.findall(text):
            for el in body.split("\n"):
                el = el.strip()
                if not el:
                    continue
                if not el.startswith("{"):
                    continue  # 返信方法の案内等の地の文
                forms.add("event")
                e = parse_event_line(el)
                if e is None:
                    unknown += 1
                elif e["type"] == "msg":
                    r = e["r"]
                    if r is None:
                        # 初期の subscribe は event に r を持たない: (mid, ts) を room ログと照合して room を決める
                        r = TS_INDEX.get((e["mid"], e.get("ts")), "?")
                    msgs.append((r, e["mid"], e["from"]))
                else:
                    others.append((e["type"], e["r"]))
    if "<teammate-message" in text or "<agent-message" in text:
        for _, _, body in TM_RE.findall(text):
            try:
                e = json.loads(body.strip())
            except Exception:
                continue
            if isinstance(e, dict) and e.get("type") == "msg" and e.get("r"):
                forms.add("teammate")
                msgs.append((e["r"], e.get("mid"), e.get("from")))
    if "<cross-session-message" in text:
        m = CSM_RE.search(text)
        if m:
            attrs = dict(ATTR_RE.findall(m.group(1)))
            rm = ROOM_MID_RE.match(attrs.get("ccmsg-mid", ""))
            if rm:
                forms.add("cross-session")
                frm = attrs.get("ccmsg-from")
                msgs.append((rm.group(1), int(rm.group(2)), "u1" if frm == "user" else frm))
    return msgs, others, unknown, forms


def judge(text, rooms):
    """行の扱いの判定。('convert', room, [mid...]) / ('skip', 理由) / None (room の 1on1 の u1 msg を含まない)"""
    msgs, others, unknown, forms = refs_of(text)
    mine = [(r, mid, f) for r, mid, f in msgs if r in rooms]
    if not any(f == "u1" for _, _, f in mine):
        return None
    room_ids = {r for r, _, _ in mine}
    if len(room_ids) != 1:
        return ("skip", "1on1 の複数の room の msg を含む")
    room = next(iter(room_ids))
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
    return ("convert", room, mids, sorted(forms), any(f != "u1" for _, _, f in mine))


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

def live_sids():
    sids = set()
    for p in glob.glob(os.path.expanduser("~/.claude-*/sessions/*.json")):
        try:
            s = json.load(open(p))
            os.kill(int(s["pid"]), 0)
            sids.add(s.get("sessionId"))
        except Exception:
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

def candidate_files(explicit):
    if explicit:
        return explicit
    dirs = [d for d in glob.glob(os.path.expanduser("~/.claude-*/projects")) if os.path.isdir(d)]
    out = subprocess.run(["rg", "-l", "-F", "--glob", "*.jsonl", "-e", '\\"type\\":\\"msg\\"', "-e", 'ccmsg-mid=\\"r'] + dirs,
                         capture_output=True, text=True).stdout.split("\n")
    return sorted(f for f in out if f and "/subagents/" not in f)


def cmd_plan(args):
    rooms = load_1on1_rooms()
    sids = live_sids()
    files = candidate_files(args.files)
    plan = {"created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "files": []}
    delivered = defaultdict(set)     # (room, mid) -> files (user / attachment の行で置換されるもの)
    queued = defaultdict(set)        # (room, mid) -> files (queue-operation のみ)
    skipped = []
    stats = Counter()
    nonprompt = []
    for path in files:
        st = os.stat(path)
        raw = open(path, "rb").read()
        lines = raw.split(b"\n")
        changes = []
        seen = set()
        for i, lb in enumerate(lines):
            if not lb.strip():
                continue
            l = lb.decode("utf-8")
            if '\\"type\\":\\"msg\\"' not in l and 'ccmsg-mid=\\"r' not in l:
                continue
            try:
                o = json.loads(l)
            except Exception:
                stats["parse_error_line"] += 1
                continue
            place, text = carrier(o)
            if place is None:
                continue
            j = judge(text, rooms)
            if j is None:
                continue
            if j[0] == "skip":
                skipped.append({"file": path, "line": i + 1, "place": place, "reason": j[1]})
                stats["skip_rows"] += 1
                continue
            _, room, all_mids, forms, had_a1 = j
            # 同じファイルで既に配送された msg (subscribe の replay・Monitor の再起動による再配送) は置換しない。
            # queue-operation の行は対応する配送の行より前にあるため、配送の行のみで既出を記録すれば両者の判定が一致する
            mids = [m for m in all_mids if (room, m) not in seen]
            if not mids:
                stats[f"dup_rows_left_as_is_{place}"] += 1
                continue
            if len(mids) < len(all_mids):
                stats["rows_partially_dup"] += 1
            if place != "queue":
                seen.update((room, m) for m in mids)
            new_text = body_of(room, mids, rooms)
            new = dumps(convert_row(o, place, new_text))
            json.loads(new)
            changes.append({"line": i + 1, "place": place, "room": room, "mids": mids, "forms": forms,
                            "old_sha": sha(lb), "new_sha": sha(new.encode("utf-8")),
                            "old_len": len(text), "new_len": len(new_text)})
            stats[f"rows_{place}"] += 1
            stats[f"forms_{'+'.join(forms)}"] += 1
            if len(mids) > 1:
                stats["rows_joining_multiple_msgs"] += 1
            if had_a1:
                stats["rows_dropping_a1_echo"] += 1
            for mid in mids:
                (delivered if place != "queue" else queued)[(room, mid)].add(path)
            if place != "queue" and new_text.lstrip().startswith(NON_PROMPT_PREFIXES):
                nonprompt.append({"file": path, "line": i + 1, "room": room, "mids": mids})
        if changes:
            active = is_active(path, st, sids, args.active_minutes)
            plan["files"].append({"path": path, "size": st.st_size, "mtime_ns": st.st_mtime_ns,
                                  "atime_ns": st.st_atime_ns, "birthtime": st.st_birthtime, "sha": sha(raw), "lines": len(lines),
                                  "active": active, "changes": changes})
    # 対応付けの失敗: u1 の msg のうち、どの transcript でも置換されないもの
    unmatched = []
    per_room_unmatched = Counter()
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
                continue
            if (rid, mid) in queued:
                stats["u1_queue_only"] += 1
                continue
            per_room_unmatched[rid] += 1
            unmatched.append({"room": rid, "mid": mid, "ts": m.get("ts"), "len": len(m.get("msg", "")),
                              "room_has_transcript": any(glob.glob(os.path.expanduser(f"~/.claude-*/projects/*/{s}.jsonl")) for s in r["sids"])})
    plan["unmatched"] = unmatched
    plan["skipped"] = skipped
    plan["nonprompt_bodies"] = nonprompt
    os.makedirs(args.out, exist_ok=True)
    json.dump(plan, open(os.path.join(args.out, "plan.json"), "w"), ensure_ascii=False, indent=1)
    # dry-run の一覧 (本文は含めない)
    # 設定ディレクトリ (`~/.claude-*`) の名前。ホーム配下に無いパス (--files で渡したコピー等) は "?"
    home = os.path.expanduser("~") + os.sep
    cfg = lambda p: p[len(home):].split(os.sep)[0] if p.startswith(home) else "?"
    with open(os.path.join(args.out, "dry-run.tsv"), "w") as f:
        f.write("config_dir\tfile\tactive\tchanged_lines\tuser\tattachment\tqueue\n")
        for x in plan["files"]:
            c = Counter(ch["place"] for ch in x["changes"])
            f.write(f"{cfg(x['path'])}\t{x['path']}\t{x['active'] or ''}\t{len(x['changes'])}\t{c['user']}\t{c['attachment']}\t{c['queue']}\n")
    with open(os.path.join(args.out, "unmatched.tsv"), "w") as f:
        f.write("room\tmid\tts\tbody_len\troom_member_transcript_exists\n")
        for u in unmatched:
            f.write(f"{u['room']}\t{u['mid']}\t{u['ts']}\t{u['len']}\t{u['room_has_transcript']}\n")
    with open(os.path.join(args.out, "skipped.tsv"), "w") as f:
        f.write("file\tline\tplace\treason\n")
        for s in skipped:
            f.write(f"{s['file']}\t{s['line']}\t{s['place']}\t{s['reason']}\n")
    files_cfg = Counter(cfg(x["path"]) for x in plan["files"])
    active = [x for x in plan["files"] if x["active"]]
    summary = {
        "1on1_rooms": len(rooms), "u1_msgs": u1_total,
        "files_to_change": len(plan["files"]), "files_per_config_dir": dict(files_cfg),
        "files_excluded_as_active": len(active),
        "lines_to_change": sum(len(x["changes"]) for x in plan["files"]),
        "unmatched_u1": len(unmatched), "unmatched_rooms": len(per_room_unmatched),
        "skipped_rows": len(skipped), "skip_reasons": dict(Counter(s["reason"] for s in skipped)),
        "nonprompt_bodies": len(nonprompt),
        **{k: v for k, v in sorted(stats.items())},
    }
    json.dump(summary, open(os.path.join(args.out, "summary.json"), "w"), ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False, indent=1))


# ---------- apply ----------

def set_times(path, atime_ns, birth_s, mtime_ns):
    """atime / mtime と作成時刻 (birthtime) を元の値に設定する。
    macOS (APFS) では、作成時刻より前の mtime を設定すると作成時刻もその値まで戻る。この性質を使い、
    いったん mtime に元の作成時刻を設定してから元の mtime を設定する。新しい inode の作成時刻は置換の時刻になり、
    daemon の fork-origin (packages/daemon/src/fork-origin.ts) が作成時刻で祖先と fork の順序を判定するため、戻す必要がある。"""
    os.utime(path, ns=(atime_ns, int(birth_s * 1e9)))
    os.utime(path, ns=(atime_ns, mtime_ns))
    st = os.stat(path)
    if st.st_mtime_ns != mtime_ns:
        raise RuntimeError("mtime の再設定に失敗した")
    if abs(st.st_birthtime - birth_s) > 1e-3:
        raise RuntimeError("作成時刻 (birthtime) の再設定に失敗した")


def backup_path(backup, path):
    return os.path.join(backup, "files", path.lstrip("/"))


def cmd_apply(args):
    if not args.yes:
        sys.exit("apply は --yes が必要です (実物の transcript を書き換えます)")
    plan = json.load(open(args.plan))
    rooms = load_1on1_rooms()
    sids = live_sids()
    os.makedirs(args.backup, exist_ok=True)
    log = open(os.path.join(args.backup, "apply-log.jsonl"), "a")
    done = Counter()
    for n, x in enumerate(plan["files"]):
        if args.limit is not None and done["applied"] >= args.limit:
            break
        path = x["path"]
        rec = {"path": path}
        try:
            st = os.stat(path)
            if st.st_size != x["size"] or st.st_mtime_ns != x["mtime_ns"]:
                raise RuntimeError("plan の作成後に変更された (size / mtime の不一致)")
            act = is_active(path, st, sids, args.active_minutes)
            if act:
                raise RuntimeError(f"実行中の可能性: {act}")
            raw = open(path, "rb").read()
            if sha(raw) != x["sha"]:
                raise RuntimeError("plan の作成後に変更された (sha の不一致)")
            # 1. バックアップ (内容と mtime / atime を保持し、sha で照合する)
            bp = backup_path(args.backup, path)
            os.makedirs(os.path.dirname(bp), exist_ok=True)
            shutil.copy2(path, bp)
            set_times(bp, st.st_atime_ns, st.st_birthtime, st.st_mtime_ns)
            if sha(open(bp, "rb").read()) != x["sha"]:
                raise RuntimeError("バックアップの sha の不一致")
            # 2. 書き換え (計画した行のみ。各行の旧 sha を照合する)
            lines = raw.split(b"\n")
            planned = {c["line"]: c for c in x["changes"]}
            for ln, c in planned.items():
                lb = lines[ln - 1]
                if sha(lb) != c["old_sha"]:
                    raise RuntimeError(f"{ln} 行目の sha の不一致")
                o = json.loads(lb.decode("utf-8"))
                place, _ = carrier(o)
                nb = dumps(convert_row(o, place, body_of(c["room"], c["mids"], rooms))).encode("utf-8")
                if sha(nb) != c["new_sha"]:
                    raise RuntimeError(f"{ln} 行目の変換結果が plan と異なる")
                lines[ln - 1] = nb
            out = b"\n".join(lines)
            tmp = os.path.join(os.path.dirname(path), f".{os.path.basename(path)}.room-migrate.tmp")
            with open(tmp, "wb") as f:
                f.write(out)
                f.flush()
                os.fsync(f.fileno())
            shutil.copymode(path, tmp)
            # 3. 置き換え前の検証: 行数、計画外の行の不変、全行の parse
            verify(tmp, raw, set(planned))
            st2 = os.stat(path)
            if st2.st_size != st.st_size or st2.st_mtime_ns != st.st_mtime_ns:
                os.unlink(tmp)
                raise RuntimeError("書き換え中に元のファイルが変更された")
            os.replace(tmp, path)
            rec.update(status="replaced", backup=bp)
            # 4. mtime / atime / 作成時刻の再設定
            set_times(path, st.st_atime_ns, st.st_birthtime, st.st_mtime_ns)
            # 5. 置き換え後の全行の parse の検証
            verify(path, raw, set(planned))
            rec.update(status="applied", backup=bp, changed=len(planned), new_sha=sha(open(path, "rb").read()),
                       mtime_ns=st.st_mtime_ns)
            done["applied"] += 1
        except Exception as e:
            # 置換後の失敗は replaced_with_error (restore の対象)、置換前の失敗は skipped (元のファイルは不変)
            rec.update(status="replaced_with_error" if rec.get("status") == "replaced" else "skipped", reason=str(e))
            if rec["status"] == "replaced_with_error":
                rec["new_sha"] = sha(open(path, "rb").read())
            done[rec["status"]] += 1
        log.write(json.dumps(rec, ensure_ascii=False) + "\n")
        log.flush()
        print(f"[{n + 1}/{len(plan['files'])}] {rec['status']} {path} {rec.get('reason', '')}")
    print(dict(done))


def verify(path, orig, planned):
    new = open(path, "rb").read().split(b"\n")
    old = orig.split(b"\n")
    if len(new) != len(old):
        raise RuntimeError("行数の不一致")
    for i, (a, b) in enumerate(zip(old, new)):
        if (i + 1) not in planned and a != b:
            raise RuntimeError(f"計画外の {i + 1} 行目が変化した")
        if b.strip():
            json.loads(b.decode("utf-8"))


# ---------- restore ----------

def cmd_restore(args):
    if not args.yes:
        sys.exit("restore は --yes が必要です")
    for l in open(os.path.join(args.backup, "apply-log.jsonl")):
        rec = json.loads(l)
        if rec.get("status") not in ("applied", "replaced_with_error"):
            continue
        path, bp = rec["path"], rec["backup"]
        cur = sha(open(path, "rb").read())
        if cur != rec["new_sha"]:
            print(f"skip (適用後に変更された) {path}")
            continue
        bst = os.stat(bp)
        tmp = os.path.join(os.path.dirname(path), f".{os.path.basename(path)}.room-restore.tmp")
        shutil.copy2(bp, tmp)
        os.replace(tmp, path)
        set_times(path, bst.st_atime_ns, bst.st_birthtime, bst.st_mtime_ns)
        print(f"restored {path}")


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("plan")
    p.add_argument("--out", required=True)
    p.add_argument("--files", nargs="*")
    p.add_argument("--active-minutes", type=int, default=60)
    a = sub.add_parser("apply")
    a.add_argument("--plan", required=True)
    a.add_argument("--backup", required=True)
    a.add_argument("--active-minutes", type=int, default=60)
    a.add_argument("--limit", type=int)
    a.add_argument("--yes", action="store_true")
    r = sub.add_parser("restore")
    r.add_argument("--backup", required=True)
    r.add_argument("--yes", action="store_true")
    args = ap.parse_args()
    {"plan": cmd_plan, "apply": cmd_apply, "restore": cmd_restore}[args.cmd](args)


main()
