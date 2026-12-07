# `claude --continue` はどのセッションを選ぶか（配布物コード解析）

- Date: 2026-11-17
- 対象: Claude Code 2.1.326（`claude --version` = `2.1.326 (Claude Code)`）
- 動機: 起動スクリプトではセッションごとの一時ディレクトリを起動前に決定したい。新規（`--session-id`）と resume は事前に id が分かるが、`--continue` は継続される id が起動前に分からない。daemon も `continue` 起動時はセッションを特定できない。外部から同一 id を予測する手順を得るため、選択ロジックをコードで確認した
- 方法: 読み取り専用解析。`claude` は起動していない（`--version` 除く）。実機での挙動計測は別調査（[実測版](2026-11-17-claude-continue-session-pick-empirical.md)）が担当

## 配布物の構造

- `claude` は `~/.local/bin/claude` → `~/.local/share/claude/versions/2.1.326` の symlink。実体は Mach-O arm64 単一実行ファイル（353,037,664 バイト）。bun `--compile --bytecode` で生成されており、JS は `__BUN,__bun` セクション（ファイル内オフセット 129,744,896、サイズ `0xd3f4163`）にチャンク単位の平文で格納されている。各チャンク先頭は `// @bun @bytecode` と `// Version: 2.1.326`
- セクションを `dd` で抽出し、NUL 区切りチャンクを文字列リテラルから辿って読解した。以下の「位置」は **`__bun` セクション先頭からのバイト位置**（ファイル内オフセットは +129,744,896）
- minify 済みで関数名はチャンク間で衝突する（同一名 `Cy` が別チャンクでは yoga レイアウト関数）。import / export 文でシンボルを解決してから定義を読んだ

## 判明した事実

### 1. 入口から「1 つ選ぶ」関数まで

- `-c, --continue` の定義は 175226477（`"Continue the most recent conversation in the current directory"`）
- 対話起動は 175384702 の `if(e.continue){...}`、print（`-p`）は 196983339 の `if(a.continue)try{l("tengu_continue_print",...)`。**双方とも同一の `S0e(void 0, void 0, {...})` を呼び**、第 1 引数が `undefined` の時に `zNs`（165493339）が候補を 1 件選ぶ。`claude --desktop --continue`（197029904）も同じ `zNs` を使用
- 対話起動の抜粋（175384702）:

```js
lo=await S0e(void 0,void 0,{forkSession:!!e.forkSession,...,onNewestRunningInBackground:(so)=>{Ce=so},onOnlyArchived:(so)=>{Ze=qhr(so)},...});
if(!lo)return ...,await me(j,Ce===void 0?Ze??"No conversation found to continue":nzt(Ce));
```

- 経路差は 2 点: print は `--sdk-url` 指定時のみ `acceptCustomIds:!0` を渡す点と、後述の entrypoint 除外（自身の entrypoint が `sdk-*` かどうか）

### 2. 候補の集め方

- 候補一覧取得は `VBs`（163784466）:

```js
let r=Te(),a=await Cbi(r,ov(y1(n)))??Cy(r),[h,y]=await Promise.all([Fit(a,e,r,n),YQe(r,n)]),k=h;
```

- **cwd**: `Te()`（152212572）は `originalCwd`。既定は `i0i()`（151954288）で `realpathSync(process.cwd())` を NFC 正規化した値（`/` のみ realpath しない）。**symlink は解決され**、`$PWD` は使わない
- **config dir**: `Ye()`（152271741）= `CLAUDE_CONFIG_DIR ?? ~/.claude` を NFC 正規化したもの。projects は `<config dir>/projects`
- **ディレクトリ名（slug）**: `nH`（155424630 付近）:

```js
var INe=200;function Oe(e){return Math.abs($Q(e)).toString(36)}function k(e){return e.replace(/[^a-zA-Z0-9]/g,"-")}
function nH(e){let n=k(e);if(n.length<=INe)return n;return`${n.slice(0,INe)}-${Oe(e)}`}
```

  - 英数字以外を 1 文字ずつ `-` 置換。`u` フラグなしの正規表現のため **UTF-16 コード単位**（日本語 1 文字 = `-` 1 個、絵文字 = `--`）
  - 置換後が 200 文字超なら先頭 200 + `-` + hash。hash 関数 `$Q`（152375669）は Java `hashCode` と同式（`e=(e<<5)-e+t.charCodeAt(n)|0`）を**置換前 cwd** へ適用し絶対値を 36 進変換
- **slug 上書き**: `pD(e){return $mr()??nH(e)}`（155425507）。`$mr`（152272205）は `CLAUDE_CONFIG_DIR` 非空（または diskless）時のみ `CLAUDE_CODE_PROJECT_DIR_NAME` を採用（`/^[A-Za-z0-9_-]{1,64}$/` かつ `con` / `nul` 等の予約名以外）
- **使用ディレクトリ**: `Cbi` = `RVe(...)[0]`（155427146）。`<projects>/<pD(cwd)>` があればそれを採用。上書きありで不在かつ上書き前 `nH` ディレクトリがあればそちらを採用。slug 200 超時は先頭 200 + `-` で始まるディレクトリを読み（`hdr` で同一 cwd か確認）最初の 1 件を採用。いずれもなければ `Cy(cwd)`（157512822、`<projects>/<pD(cwd)>`）となり候補 0
- **ファイル収集**: `O3n`（163887348）。対象ディレクトリ直下で `isFile()`（symlink 除外）かつ `.jsonl` 終端、拡張子除去後が UUID（`/^[0-9a-f]{8}-...-[0-9a-f]{12}$/i`）のもののみ。`<id>/subagents/` 等のサブディレクトリは探索しない
- **追加・置換される候補**:
  - `<projects>/<pD(cwd)>/.session-aliases`（`YQe`、163661024）の各行をディレクトリとして読んで追加
  - cwd に `[^a-zA-Z0-9/\\:-]`（`.` や `_` 等）を含み、かつ自ディレクトリ候補がすべて「同一 slug の別ディレクトリ」由来の場合（**候補 0 件も含む**、`Uve` は空配列で `true`）、一覧を `HQe`（163875326）の結果で**置換**する。`HQe` は projects 全ディレクトリの最新ファイル記録 cwd を読み、現在 cwd と一致するディレクトリのファイルを集める
- **git worktree・親ディレクトリのセッションは `--continue` 候補に入らない**。worktree 追加処理（`den`、163871519）は `--resume` 一覧側にのみ存在する

### 3. 「最新」の基準

- **ファイルの mtime（stat、ミリ秒）**。ファイル内行の `timestamp` ではない。`O3n` が `mtime:N.mtime.getTime(), ctime:N.birthtime.getTime()` を取得し、`Fit`（163895322）が mtime 降順、`MPe`（152389127）が同点時 birthtime 降順にソートする:

```js
function MPe(t){return t.sort((e,r)=>{let s=r.modified.getTime()-e.modified.getTime();if(s!==0)return s;return r.created.getTime()-e.created.getTime()})}
```

- `.session-aliases` 候補がある場合のみ `dae`（163895093）で同一 `sessionId` を mtime が新しい方へ集約する
- 選択は `p2s`（163869947）: この順に 1 件ずつ読み込み、4. の条件を満たす最初のものを返す。読み込み後に `modified` が `min(最終メッセージ時刻, mtime)` へ置き換わる（`Ten` 内）が、`--continue` 走査順は置き換え前の mtime 順で確定している
- mtime・birthtime ともミリ秒同点の場合は `Promise.all` 内で stat が完了して `Map` へ入った順となり外部から決定できない

### 4. 除外・フィルタ

各候補は `bJe`（163889607）が**先頭 64KiB と末尾 64KiB**（`Bk=65536`、`Xxn`）のみ読んで判定する。

`Ten`（163895892）の除外条件:

- 記録 cwd（末尾 `relocated` 行の `relocatedCwd`、なければ先頭で最初に `"cwd":` を持つ行の `cwd`）が現在 cwd と同一 slug（大文字小文字無視）の別パスかつその realpath も現在 cwd と異なる（`Bes`）。記録 cwd が現在存在しなければ除外しない
- 先頭に `"isSidechain":true`
- 先頭に `"teamName":"..."`
- `sessionKind`（先頭で最初に `"parentUuid":` を含む行から取得）が `daemon` / `daemon-worker`
- `entrypoint`（先頭最初、なければ末尾）が `sdk-cli` / `sdk-ts` / `sdk-py`（ただし自身の `CLAUDE_CODE_ENTRYPOINT` も該当する場合は除外しない、`udr`、155413057）
- `/loop` セッション（先頭の最初の実質 user 行が `<command-name>/loop</command-name>` を含む。同上の例外あり）

`zNs`（165493339）の除外条件:

- `bookkeepingOnly`: 先頭・末尾に `"parentUuid":` がない（`Bqn`、161565229。64KiB 超ファイルは先頭 16MiB まで探索）。summary のみ・メタデータのみのファイルを除外
- `superseded`: 末尾 `continued-in` 行（`xBr`）の遷移先 `<同ディレクトリ>/<遷移先 id>.jsonl` が存在しメッセージ行を持つ
- `archived`（`<projectdir>/<id>/archived.json` の `{archived:true, at}`、`aFo`、161560142）: サーバ feature flag `tengu_tender_wren`（`vjt`）有効時のみ参照。mtime ≤ `at` なら読まずに除外し、`at` 以降の user 行がなければ除外
- 稼働中の**非対話**セッション（`<config dir>/sessions/<pid>.json` の `kind` が `interactive` 以外かつプロセス生存）の id

`zNs` が選択を中断して `null`（エラー）を返す条件:

- fork なしで、`continued-in` の遷移先が稼働中非対話セッションの場合に即中断し `Your most recent conversation is running in the background (session ...)` を出力する（`nzt`、161564398 付近）

いずれにも該当しなければ選択される（抜粋）:

```js
if(_e.bookkeepingOnly)return!1;if(!n&&_e.continuedInSessionId!==void 0&&y?.has(_e.continuedInSessionId))return r?.({...}),N=!0,"stop";
if(_e.superseded)return!1;if(_e.archived)return E.push(_e),!1;if(N=!0,n)return!0;let ke=fg(_e);if(ke!==void 0&&y?.has(ke))return!1;
if(y===void 0&&(_e.sessionKind||_e.continuedInSessionId!==void 0))return!1;return!0
```

- `y` は稼働セッション記録を全件読め、全件が `kind: "interactive"` または（`kind` と `sessionId` 両方保持）の場合のみ生成される。読めない場合は `sessionKind`（`bg` 等）または `continued-in` を持つ候補をすべて除外する
- `--fork-session` 時（`n === true`）は稼働セッション除外と `continued-in` 中断判定をスキップする
- **稼働中の対話セッション（`kind: "interactive"`）は除外されない**。同一 cwd で別の対話 `claude` が稼働中で最新ならそれが選ばれる（`zNs`・`S0e` 内に弾く処理なし、`Rkr` 以降は未読）
- **0 バイトファイルは除外されない**: `bJe` は先頭空なら `{firstPrompt:"",isSidechain:!1,bookkeepingOnly:!1}` を返すため最新なら選ばれ得る（後続読み込み処理は未読）
- `-p` 作成セッションは `entrypoint: "sdk-cli"` で記録される。`entrypoint` は `bXa` / `g`（152695476、152697777）が決定し、`CLAUDE_CODE_ENTRYPOINT` 未設定なら非対話で `sdk-cli`、対話で `cli` となる（既存値があれば使用、ただし `cli` かつ非対話のみ `sdk-cli` に補正）。そのため**対話 `--continue` は `-p` セッションをスキップし、`-p --continue` はスキップしない**
- 旧フォーマットを除外する条件は見つからなかった（読んだ範囲では UUID ファイル名のみ要件）

### 5. `--continue --fork-session` と `--session-id`

- fork 元選択も同じ `zNs` を使用（上記の 2 判定をスキップするのみ）
- `--session-id` との組み合わせは `tl`（174800040）で検証し 174866269 で呼ぶ:

```js
function tl(e){if(!e.sessionId)return{ok:!0};if((e.continue||e.resume)&&!e.forkSession&&!e.sdkUrl)return{ok:!1,error:"Error: --session-id with --continue or --resume also needs --fork-session."};return{ok:!0}}
```

  - **`--continue --session-id X` は拒否される**。`--fork-session` を併用すれば通り、fork 先 id が X になる（起動時 id は `qvn` 160319817 が `--session-id` から取得）

### 6. 継続後の id

- `S0e` は選択ファイルの `sessionId`（`fg(k)` = ファイル名 UUID）を `sessionId:oe` として返す。対話側は `Rkr`（173969334）が `Edt(n.sessionIdOverride??e.sessionId,n.forkSession)` で採用可否を判定し、採用なら `Jb(m,"resume",...)`（152210767）で現在セッション id を切り替える
- `Edt`（158210234）:

```js
function Edt(e,o,n={}){if(o)return{adoptedSessionId:null,effectiveFork:!0};if(e===void 0)return{adoptedSessionId:null,effectiveFork:!1};
if(p3r(e,n))return{adoptedSessionId:e,effectiveFork:!1};return t(`resume: ... rejected by the adoption gate; continuing as a fork under the fresh session id`),...,{adoptedSessionId:null,effectiveFork:!0}}
```

- fork なしで id が `p3r`（`wYe`: UUID または規定名）を通れば、**継続後セッション id は選択ファイル id と同一**。通らなければ新規 id への fork になる（ただし `O3n` が UUID ファイルのみ収集するため `--continue` で弾かれる経路は見当たらない）
- print 側（196984826 付近）も `Edt(N.sessionId,!!a.forkSession,{acceptCustomIds:!!a.sdkUrl})` で同一

### 7. `--resume` 一覧との違い

`--resume` 一覧は `x3n` → `E9e` → `den`（163871519）→ `$it` で読み込み、ソートは同じ `MPe`。ただし以下 2 点が `--continue` と異なるため、**一覧の先頭が `--continue` の選択結果とは限らない**:

- 収集範囲が広い: git worktree ディレクトリ、`<slug>--claude-worktrees-*` ディレクトリ、aliases を追加
- ソート時刻が異なる: `Ten` 読込後の `modified`（`min(最終メッセージ時刻, mtime)`）でソート（`--continue` は読込前 mtime 順）

### 8. 起動せずに選択 id を出力する手段

- 見つからなかった。オプション（`--dry-run` 等）・環境変数・debug 出力を調査したが、`--continue` 選択のみ実行して id を返す経路はない
  - debug log には除外理由（`Session <id> filtered from /resume: ...`）が出るが起動が必要
  - `claude --desktop --continue` は同一の `zNs` で id を決めるが Desktop アプリへそのまま渡す副作用がある
- `claude agents` の出力は未確認
- 外部から問い合わせる手段はないため、外部側で同一ロジックを再現する必要がある

### 9. 起動前に外部から予測する手順

ASCII のみの cwd における基本形（aliases なし、自ディレクトリに候補あり）:

```sh
cwd=$(cd "$PWD" && pwd -P)                    # realpath (NFC 正規化は省略)
cfg=${CLAUDE_CONFIG_DIR:-$HOME/.claude}
slug=$(printf %s "$cwd" | sed 's/[^a-zA-Z0-9]/-/g')   # ASCII の cwd で 200 文字以下の時だけ正しい
dir="$cfg/projects/$slug"
# mtime (ms) の降順、同点は birthtime の降順に並べ、先頭から 4. の条件で除き、最初に残ったものの id
```

非 ASCII cwd、200 文字超 slug、上書き、aliases、`HQe` 置換、4. の除外を含む手順を python で実装し合成データで検証した（下の「再現スクリプト」、実 claude との突き合わせは別調査）。

外部から決定しきれない要素:

- サーバ feature flag `tengu_tender_wren`（`archived.json` 評価有無）
- 環境変数 `CLAUDE_CODE_HOVER_REST` 設定時（bg セッション子へ親が渡す）はファイルではなく storage backend から一覧・時刻を取得する（`hir`、`O3n` 先頭）。通常起動では未設定（`J()` を立てるのは `pinStorageV5FromEnv` 151971388 のみ）
- mtime・birthtime ともミリ秒同点の場合の順位
- 予測から claude 読み込みまでの他プロセス追記による mtime 変動
- 稼働セッション判定の細部（pid 再利用照合、`pidDomain`）

## 実用的な示唆

- `--continue` 順位は mtime で決まるため、**会話内容を変えないメタデータ追記（タイトル行等）でも旧セッションが最新になる**（行内 `timestamp` は無関係）
- 同一 cwd で稼働中の対話セッションも選ばれるため、daemon は「`continue` は非稼働セッションを継続する」と仮定してはならない
- 起動前に一時ディレクトリを確定させたい場合、外部で id を予測して **`--continue` の代わりに `--resume <予測 id>` で起動する**方が確実（予測と実選択のずれを排除できる）。代わりに `--continue` 固有の判定（bg 移行セッションで停止等）は失われる。`--resume <id>` と `--continue` の他部分の同一性は本調査では未確認
- 対話の `--continue` は `-p` セッションをスキップするため、webui / daemon が `-p` で走らせたセッションは後からユーザが `claude --continue` しても継続されない

## 未読・未確認箇所

- `Rkr` 以降（`Jb` での id 切替後）に稼働中対話セッションや 0 バイトファイルを再排除するか
- `xBr` の `oe()`（`continued-in` 以降の assistant 行のどれを継続済みとみなすか）の細部（再現スクリプトは user / assistant 行があれば `continued-in` 無視と近似）
- `Bes` が使う `pI` / `HZt`（ネットワークパス等で判定を外す条件）の中身
- slug 200 文字超時の `hdr` のディレクトリ確認ロジック
- `.session-aliases` の書き込み元
- storage backend（`tengu_hover_rest`）の実装
- `claude agents` 等サブコマンドの出力

## 検証の詳細

### 抽出手順

- `otool -l` で `__BUN,__bun` セクションのオフセットとサイズを取得し、`dd bs=16384 skip=7919` で抽出
- `// @bun @bytecode` 開始・NUL 終端を 1 チャンクとして扱い、主要処理は 163193333〜169133225 の 5.9MB チャンクに所在
- `import{a,b as c}from"/$bunfs/root/chunk-xxxx.js"` の名前を export 側チャンク定義へ追跡

### 再現スクリプトの合成データ検証結果

一時ディレクトリにダミー config dir を作り `CLAUDE_CONFIG_DIR` を向けて実行（実 config dir 未読）。

| ファイル（mtime 降順） | 中身 | 判定（対話） |
|---|---|---|
| E | 先頭に `"isSidechain":true` | 除外 (`isSidechain`) |
| C | `{"type":"summary",...}` のみ | 除外 (`bookkeepingOnly`) |
| B | `"entrypoint":"sdk-cli"` | 除外 (`entrypoint`) |
| A | `"entrypoint":"cli"` の user 行 | 選択 |

- 対話モードでは A、`--print` モードでは B を選択（4. の読解結果と一致）
- サブディレクトリ（`<id>/`）は候補外
- cwd は `/var/...` が `/private/var/...` へ解決された slug になった

<details>
<summary>再現スクリプト (python3、標準ライブラリのみ)</summary>

`python3 -I predict_continue.py [--print] [-v] [<cwd>]`。選択 id を 1 行出力して終了コード 0。候補なしなら `NONE` で 1、bg セッション停止時は `STOP: ...` で 2。`-v` で各候補判定を stderr へ出力。

```python
import os, sys, re, json, unicodedata

args = sys.argv[1:]
PRINT = '--print' in args
VERBOSE = '-v' in args
rest = [a for a in args if a not in ('--print', '-v')]
NFC = lambda s: unicodedata.normalize('NFC', s)

raw = rest[0] if rest else os.getcwd()
cwd = NFC(raw if raw == '/' else os.path.realpath(raw))
cfg_env = os.environ.get('CLAUDE_CONFIG_DIR')
cfg = NFC(cfg_env if cfg_env is not None else os.path.join(os.path.expanduser('~'), '.claude'))
projects = os.path.join(cfg, 'projects')
BK = 65536
UUID = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.I)

def units(s):
    b = s.encode('utf-16-le', 'surrogatepass')
    return [int.from_bytes(b[i:i + 2], 'little') for i in range(0, len(b), 2)]

def sanitize(s):
    return ''.join(chr(u) if (48 <= u <= 57 or 65 <= u <= 90 or 97 <= u <= 122) else '-' for u in units(s))

def jhash(s):
    h = 0
    for u in units(s):
        h = ((h << 5) - h + u) & 0xffffffff
    return abs(h - (1 << 32) if h >= 1 << 31 else h)

def b36(n):
    d = '0123456789abcdefghijklmnopqrstuvwxyz'
    o = ''
    while True:
        n, r = divmod(n, 36)
        o = d[r] + o
        if n == 0:
            return o

def nH(s):
    k = sanitize(s)
    return k if len(k) <= 200 else k[:200] + '-' + b36(jhash(s))

def override():
    v = os.environ.get('CLAUDE_CODE_PROJECT_DIR_NAME')
    if not cfg_env or v is None:
        return None
    if re.fullmatch(r'[A-Za-z0-9_-]{1,64}', v) and not re.fullmatch(r'con|prn|aux|nul|com[0-9]|lpt[0-9]', v, re.I):
        return v
    return None

def project_dir():
    pd = override() or nH(cwd)
    first = os.path.join(projects, pd)
    cands = [first] if os.path.isdir(first) else []
    if override() and override() != nH(cwd):
        alt = os.path.join(projects, nH(cwd))
        if os.path.isdir(alt):
            cands.append(alt)
    elif len(nH(cwd)) > 200:
        print('warn: slug > 200: prefix-scan fallback is not reproduced', file=sys.stderr)
    return (cands[0] if cands else first), first

def list_dir(d):
    out = []
    try:
        it = list(os.scandir(d))
    except OSError:
        return out
    for e in it:
        if not e.is_file(follow_symlinks=False) or not e.name.endswith('.jsonl'):
            continue
        sid = e.name[:-6]
        if not UUID.match(sid):
            continue
        st = os.stat(e.path)
        bt = getattr(st, 'st_birthtime', st.st_mtime)
        out.append({'id': sid, 'path': e.path, 'mtime': st.st_mtime_ns // 1000000, 'birth': int(bt * 1000), 'size': st.st_size})
    return out

def head_tail(p, size):
    with open(p, 'rb') as f:
        h = f.read(BK).decode('utf-8', 'replace')
        if not h:
            return '', ''
        off = max(0, size - BK)
        if off == 0:
            return h, h
        f.seek(off)
        return h, f.read(BK).decode('utf-8', 'replace')

def first_str(text, key):
    m = re.search(r'"%s": ?"((?:\\.|[^"\\])*)"' % re.escape(key), text)
    return json.loads('"%s"' % m.group(1)) if m else None

def last_str(text, key):
    ms = list(re.finditer(r'"%s": ?"((?:\\.|[^"\\])*)"' % re.escape(key), text))
    return json.loads('"%s"' % ms[-1].group(1)) if ms else None

def strict_cwd(head):
    for line in head.split('\n'):
        if '"cwd":' in line:
            try:
                v = json.loads(line).get('cwd')
                if isinstance(v, str):
                    return v
            except Exception:
                pass
    return None

def relocated(tail):
    for line in reversed(tail.split('\n')):
        if '"relocated"' in line:
            try:
                o = json.loads(line)
                if o.get('type') == 'relocated' and isinstance(o.get('relocatedCwd'), str):
                    return o['relocatedCwd']
            except Exception:
                pass
    return None

def has_rows(p, head, tail, size):
    if '"parentUuid":' in head or '"parentUuid":' in tail:
        return True
    if size <= BK:
        return False
    with open(p, 'rb') as f:
        return b'"parentUuid":' in f.read(16 * 1024 * 1024)

def continued_in(tail):
    if '"type":"continued-in"' not in tail:
        return None
    for line in reversed(tail.split('\n')):
        ci = '"type":"continued-in"' in line
        ua = '"type":"user"' in line or '"type":"assistant"' in line
        if not (ci or ua):
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        if ci and isinstance(o.get('continuedInSessionId'), str) and UUID.match(o['continuedInSessionId']):
            return o['continuedInSessionId']
        if ua:
            return None
    return None

def is_loop(head):
    for line in head.split('\n'):
        if ('"type":"user"' not in line and '"type": "user"' not in line) or '"tool_result"' in line:
            continue
        try:
            o = json.loads(line)
        except Exception:
            continue
        if o.get('type') != 'user' or o.get('isMeta') is True or o.get('isCompactSummary') is True:
            continue
        c = (o.get('message') or {}).get('content')
        texts = [c] if isinstance(c, str) else [x.get('text', '') for x in (c or []) if isinstance(x, dict) and x.get('type') == 'text']
        return any('<command-name>/loop</command-name>' in t for t in texts)
    return False

def foreign(rec):
    a, b = NFC(rec), cwd
    if sanitize(a).lower() != sanitize(b).lower() or a.replace('\\', '/').lower() == b.replace('\\', '/').lower():
        return False
    try:
        ra = NFC(os.path.realpath(a, strict=True))
    except OSError:
        return False
    return sanitize(ra).lower() == sanitize(b).lower() and ra.lower() != b.lower()

def live_sets():
    d = os.path.join(cfg, 'sessions')
    recs = []
    try:
        names = [n for n in os.listdir(d) if re.fullmatch(r'\d+\.json', n)]
    except OSError:
        return set()
    for n in names:
        try:
            o = json.load(open(os.path.join(d, n)))
            os.kill(int(n[:-5]), 0)
        except Exception:
            continue
        recs.append(o)
    if not all(r.get('kind') == 'interactive' or (r.get('kind') and r.get('sessionId')) for r in recs):
        return None
    return {r['sessionId'] for r in recs if r.get('kind') != 'interactive' and r.get('sessionId')}

own_ep = os.environ.get('CLAUDE_CODE_ENTRYPOINT')
if own_ep == 'cli' and PRINT:
    own_ep = 'sdk-cli'
if own_ep is None:
    own_ep = 'sdk-cli' if PRINT else 'cli'
SDK = {'sdk-cli', 'sdk-ts', 'sdk-py'}

pdir, cydir = project_dir()
logs = list_dir(pdir)
logs.sort(key=lambda x: (-x['mtime'], -x['birth']))

def is_foreign_log(l):
    h, t = head_tail(l['path'], l['size'])
    rec = relocated(t) or strict_cwd(h)
    return rec is not None and foreign(rec)

if re.search(r'[^a-zA-Z0-9/\\:-]', cwd) and all(is_foreign_log(l) for l in logs):
    alt = []
    for name in (os.listdir(projects) if os.path.isdir(projects) else []):
        d = os.path.join(projects, name)
        if d == pdir or not os.path.isdir(d):
            continue
        ls = sorted(list_dir(d), key=lambda x: -x['mtime'])
        if not ls:
            continue
        h, t = head_tail(ls[0]['path'], ls[0]['size'])
        rec = relocated(t) or strict_cwd(h)
        if rec and rec.replace('\\', '/') == cwd.replace('\\', '/'):
            alt += ls
    logs = sorted(alt, key=lambda x: (-x['mtime'], -x['birth']))
alias_file = os.path.join(cydir, '.session-aliases')
if os.path.isfile(alias_file):
    best = {l['id']: l for l in logs}
    for a in dict.fromkeys(x for x in open(alias_file).read().split('\n') if x):
        for l in list_dir(a):
            if l['id'] not in best or l['mtime'] > best[l['id']]['mtime']:
                best[l['id']] = l
    logs = sorted(best.values(), key=lambda x: (-x['mtime'], -x['birth']))

live = live_sets()
for l in logs:
    h, t = head_tail(l['path'], l['size'])
    why = None
    if h:
        rec = relocated(t) or strict_cwd(h)
        kind_line = next((x for x in h.split('\n') if '"parentUuid":' in x), h)
        kind = first_str(kind_line, 'sessionKind')
        ep = first_str(h, 'entrypoint') or last_str(t, 'entrypoint')
        ci = continued_in(t)
        ci_path = os.path.join(os.path.dirname(l['path']), (ci or '') + '.jsonl')
        if rec is not None and foreign(rec):
            why = 'recorded cwd is a different directory with the same slug'
        elif '"isSidechain":true' in h or '"isSidechain": true' in h:
            why = 'isSidechain'
        elif first_str(h, 'teamName'):
            why = 'teamName'
        elif kind in ('daemon', 'daemon-worker'):
            why = 'sessionKind=' + kind
        elif own_ep not in SDK and ep in SDK:
            why = 'entrypoint=' + ep
        elif own_ep not in SDK and is_loop(h):
            why = '/loop session'
        elif not has_rows(l['path'], h, t, l['size']):
            why = 'bookkeepingOnly'
        elif ci and live is not None and ci in live:
            print('STOP: newest conversation continued in live background session %s' % ci)
            sys.exit(2)
        elif ci and os.path.isfile(ci_path) and has_rows(ci_path, *head_tail(ci_path, os.path.getsize(ci_path)), os.path.getsize(ci_path)):
            why = 'superseded by ' + ci
        elif live is not None and l['id'] in live:
            why = 'live non-interactive session'
        elif live is None and (kind == 'bg' or ci):
            why = 'live registry unreadable and sessionKind/continued-in present'
    if why is None and os.path.isfile(os.path.join(os.path.dirname(l['path']), l['id'], 'archived.json')):
        print('warn: %s has archived.json; skipped only if the server flag is on' % l['id'], file=sys.stderr)
    if VERBOSE:
        print('%s mtime=%d birth=%d %s' % (l['id'], l['mtime'], l['birth'], why or 'PICK'), file=sys.stderr)
    if why is None:
        print(l['id'])
        sys.exit(0)
print('NONE')
sys.exit(1)
```

</details>

- スクリプトは `--fork-session` 未対応（fork 時は稼働セッション除外と `continued-in` 中断をスキップするのみ）
- `sessions/<pid>.json` 照合は pid 生存確認のみ（claude 本体は pid 再利用照合 `Fv` / `procStart` も行う）
