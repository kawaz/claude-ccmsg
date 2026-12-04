# DR-0070: mods の全 event の見本を、セッションごとに種類ごとの最新数件で集めて残す

- Status: Accepted (2026-12-01、kawaz) — 🟡 部分実装 (hooks の `event-samples.ts`、protocol の `event-samples.ts` と op `event_samples`、daemon の `event-samples.ts`。プロセスが終わる時の session.end の知らせは daemon に断られる: issue `2026-12-01-event-samples-exit-not-taken`)
- Date: 2026-12-01
- 発端: issue `2026-12-01-mods-event-samples` (kawaz の発案、webui のコメント)

## Context

mods で新しい機能を作る時は、どんな event の種類があり、中身がどんな形かを、その都度 probe の mod を書いて調べ直している。event の形は Claude Code の版で変わる (2.1.333 で session.state / session.load が増え、/compact の行が session.append に届くようになった。issue `2026-12-01-claude-code-2-1-333`)。

## 目的

mods で機能を作る時に、event の種類と中身の形を、普段の使用から集めた見本で引けるようにする。

増やしたくないもの:

- **event ごとの hook の仕事**: `*` の hook は turn ごとに何度も呼ばれる。1 回の呼び出しでする事を、参照を覚えることと時刻を取ることに留める
- **古い版で読み込まれなくなる危険**: 新しく増えた event を名前で `on()` すると、それを知らない版で module ごと読み込まれない。見本は `*` だけで受ける
- **見本の置き場**: 私用の場所 (セッションの `$TMPDIR`、daemon の state) だけに置く。中身は会話の本文や環境変数を含む

## Decision

### 1. 集め方 (kawaz 2026-12-01)

hooks module に、全 event (`*`) を聞く hook を 1 つ置く (`hooks/event-samples.ts`)。中は全部 try で囲み、例外を外へ出さず、必ず `next` に渡す (`.catch` も `next` に渡す)。他の hook より後に登録して一番内側に置く。

- event は切らずに丸ごと、engine の渡した値 (凍った値) の参照のまま覚える。JSON の文字列にすることと大きさを数えることは、書き出す時にまとめてする
- `next(e)` の答えはそのまま返す (`turn.step` の stream も包まずに返す)
- 書き出しの `process.run` の event は覚えない (ファイルの全文を持っていて、覚えると次の書き出しに前のファイルが入れ子で入っていくため)。engine は module 自身の `$` の呼び出しの event を多くは `*` の hook に渡さない (2.1.333 の debug log の `skipped: re-entry`) が、渡されたもの (`ccmsg sidecar begin` の `process.run`、daemon への `http.fetch`) もあった (実測 2026-12-01)

### 2. 種類

event の名前を種類にする。同じ名前で形の違う物は、`{ event, sep?: (e) => string }` の表 (`KIND_SEPARATORS`) で `<event>:<sep>` の別の種類に分ける。`session.append` は door で分ける (`session.append:prompt` 等。door が読めない時は `session.append:?`)。`session.state` は status で分け、waiting はさらに `waitingFor` で分ける (`session.state:busy`、`session.state:waiting:permission prompt` 等。読めない時は `session.state:?`)。busy と idle は turn ごとに往復して最新 10 件を埋め、まれな waiting (確認待ちで止まった記録) を押し出すため (lab-claude の提案、2026-12-05)。tool の event (`tool.call` `tool.check` `tool.judge` `classic.PreToolUse` `classic.PostToolUse` `classic.PostToolUseFailure`) は tool の名前 (`tool`、無ければ classic の `tool_name`。MCP の tool も名前のまま) で、`classic.SessionStart` は `source` で分ける。Bash が他の tool を押し出し、形も tool ごとに違うため。resume と compact の SessionStart はまれで、裏取りに一番要るため (同)。分けたい物に気づいたら表に 1 行足す。

### 3. 覚え方 (種類ごと)

新しい方から積み、最大 10 件。合計が 2MB を超えた所で、その件と古い方を落とす。ただし最新の 2 件は大きさに関係なく残す (5MB の event なら最新 2 件の 10MB を持つ)。大きさは 1 件の JSON の文字列の UTF-8 のバイト数。この決まりは protocol の `keptSamples` で、hooks module と daemon が同じものを使う。

hooks module は、10 件の上限を event を覚える時に、大きさの決まりを書き出す時に当て、書き出した時にメモリもその件数に揃える。書き出してもメモリからは消さない。

### 4. 各件に付ける物

- `claude_code_version`: `$.session.version()` の `version` (最初の書き出しで読む。engine が答えない時は付けない)
- `received_at`: hook が受けた時刻 (ISO 8601)

### 5. 書き出し

最大 1 時間に 1 回と、session.end で書き出す。

- 1 時間の throttle は「前に書き出しを始めた時刻 (module を読み込んだ時刻から数える) から 1 時間経っていれば、次の event で書く」形で、タイマーは使わない。`engine.create` では書かない (`$` がまだ空)
- session.end では throttle によらず書き、書き終わってから `next` に渡す。セッションは `e.sessionId` (終わるセッション)。/clear の後もメモリは消さないので、後のセッションのファイルにも前の見本が入る
- 置き場は `$TMPDIR/ccmsg-event-samples-<sid>.json`。中身は `{ "kinds": { "<種類>": [<件>, ...] } }` で、件は新しい順、種類は名前の順
- ファイルは `process.run` の `/bin/sh -c 'umask 077 && cat > "$1"'` に標準入力で渡して書く。`$.fs.write` は 4 MiB を超える文字列を断り、見本は種類ごとに最新 2 件を大きさによらず持つのでそれを超えうるため
- 書いたら op `event_samples { path }` (session role だけ) で daemon にパスを知らせる (`POST /op`、DR-0046)

### 6. daemon

知らされたパスのファイルを読み、セッションごとの見本 `<stateDir>/sessions/<sid>.event-samples.json` (mode 0600) に集め直す。形は §5 のファイルと同じ。

- 受けた境界で valibot で parse する。外側を読んでから、件を 1 件ずつ `EventSampleSchema` (event は `JsonValue`) で読み、8ms ごとに event loop を譲る (DR-0029)
- 既にある見本と合わせ、同じ件 (同じ文字列) は 1 つにし、新しい順に並べて §3 の決まりで切る。書き込みは一時ファイルと rename で、同じセッションの依頼は 1 つずつ
- 読めないファイル (無い) は `not_found`、見本として読めないファイル (壊れた JSON、件の形の違い) は `invalid_args` で断り、セッションの見本はそのまま残す。daemon の log に warn を出す
- セッションの見本のファイル自体が読めない時は、log に出して新しい見本で置き換える
- daemon はセッションごとに持つだけにする。セッションをまたいで見る時は、`find <stateDir>/sessions -name '*.event-samples.json' -mtime -5` 等で集めて jq で並べ直す

### 7. 消す時機

セッションごとの記録 (`<stateDir>/sessions/` のファイル: state のファイル、コメント、キュー) を掃除するのと同じ時機に消える。`ccmsg sidecar begin` の `pruneOldSessionFiles` が、`sessions/` の最後に書かれてから 30 日を超えたファイルを消す。見本のファイルは daemon が集め直すたびに書かれるので、最後の書き出しから 30 日で消える。

## Consequences

- 見本の書き出しは、1 時間ごとと session.end に、全種類の全件を JSON の文字列にする。request の hook (`turn.step` 等) のような大きい event の種類は、その時に数 MB〜十数 MB を文字列にする
- hooks module のメモリは、種類ごとに次の書き出しまで最大 10 件を持つ (大きさで切るのは書き出しの時)。`turn.step` の request が 1 件数 MB なら、書き出しの間に最大 10 件分を持つ。書き出した後は種類ごとに §3 の決まりの分になる
- session.end の hook の連鎖は全体で 1.5 秒の上限の中で走る (engine の `SessionEndInput`)。見本が大きいと書き出しがそれを超え、その時の書き出しは途中で止まりうる (それまでの 1 時間ごとの書き出しは残る)
- daemon は 1 時間ごと・セッションごとに、ファイルの JSON を 1 度で parse する (その間は event loop を譲らない)。件の読みと集め直しは時間で譲る
- protocol の版を 2.29 にした (op を足した)
- プロセスが終わる session.end (/exit、`-p` の終わり) では、daemon が `event_samples` を `unknown_peer` で断る。その時には Claude Code が `<config dir>/sessions/<pid>.json` を消していて、daemon が依頼のプロセスをセッションと照合できない (DR-0046)。/clear の session.end は届く。`$TMPDIR` のファイルは書かれて残る (実測 2.1.333、2026-12-01。issue `2026-12-01-event-samples-exit-not-taken`)
- `*` の hook を置いたことで、ccmsg が名前で聞いていなかった event (`ui.render`、`command.describe`、`env.get` 等) も毎回 module の worker を往復する。2.1.333 の対話 5 turn ほど (/clear を含む) で ccmsg の hook の往復は 760 回 (うち `env.get` 201、`command.describe` 102、`ui.render` 65)。往復が足す遅れは測っていない

## 関連

- issue `2026-12-01-mods-event-samples` (archive) — kawaz と決めた形
- issue `2026-12-01-claude-code-2-1-333` — 2.1.333 で増えた event と `*` の発火
- [DR-0046](./DR-0046-module-op-over-http.md) — hooks module から daemon への依頼の口
- [DR-0029](./DR-0029-async-io-principle.md) — 長い走査は時間で譲る
- `hooks/event-samples.ts`、`packages/protocol/src/event-samples.ts`、`packages/daemon/src/event-samples.ts`、`packages/cli/src/session-begin.ts` (`pruneOldSessionFiles`)
- `hooks/event-samples.test.ts`、`packages/protocol/test/event-samples.test.ts`、`packages/daemon/test/event-samples.test.ts`
