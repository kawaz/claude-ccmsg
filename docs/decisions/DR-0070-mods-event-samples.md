# DR-0070: mods の全 event の見本をセッション・種別ごとの最新数件で収集・保存する

- Status: Accepted (2026-12-01、kawaz。§5〜§7 と §2 の保存の形式・§4 の切り詰めは 2026-12-09、kawaz) — ✅ 実装済み (hooks の `event-samples.ts`、protocol の `event-samples.ts`、daemon の `event-samples.ts` と op `event_samples`、CLI の `pruneOldSessionFiles`)。op `event_samples` の受け口は古い版の module のための移行期間のみ残す (§6、削除は issue `2026-12-09-remove-event-samples-op`)
- Date: 2026-12-01
- 発端: issue `2026-12-01-mods-event-samples` (kawaz の発案、webui のコメント)

## Context

mods で新機能を実装する際、どんな event 種別があり payload がどのような構造かを、毎回プローブ用 mod を書いて調べ直している。event 構造は Claude Code のバージョンアップでも変化する (例: 2.1.333 で `session.state` / `session.load` が追加され、`/compact` 行が `session.append` に届くようになった。issue `2026-12-01-claude-code-2-1-333`)。

## 目的

mods で機能を開発する際、日常利用から自動収集した見本を参照して event の種別と構造をすぐ確認できるようにする。

増やしたくないもの:

- **event ごとの hook 負荷**: `*` hook は turn ごとに何度も呼ばれるため、1 回の呼び出しではオブジェクト参照と受信時刻を保持するのみにとどめる
- **古いバージョンでの読み込み失敗リスク**: 新規 event 名を個別に `on()` すると、その event を知らない古い Claude Code で module ごと読み込まれなくなる。見本収集は `*` のみで受ける
- **見本の露出範囲**: 会話本文や環境変数を含むため、プライベートな場所 (daemon の state dir、ディレクトリは mode 0700、ファイルは 0600) のみに保存する。`http.fetch` の §4 に列挙した認証のヘッダの値は、保存の前に伏せる

## Decision

### 1. 収集方法 (kawaz 2026-12-01)

hooks module に全 event (`*`) を受ける hook を 1 つ登録する (`hooks/event-samples.ts`)。処理全体は `try` で囲んで例外を外に出さず、必ず `next` に渡す (`.catch` も `next` へ渡す)。他の hook より後に登録して最も内側に配置する。

- event は engine が渡したオブジェクト (frozen な値) の参照のまま保持する。JSON 文字列化・サイズ計測・`http.fetch` の切り詰め (§4) は書き出し時にまとめて行う
- `next(e)` の返り値はそのまま返す (`turn.step` の stream 等もラップしない)
- 書き出し処理自身の `process.run` event (§5 の計測と書き込み) は記録しない (書き込みの標準入力に書き出す行の全文を含むため、記録すると次回の書き出しに前回の行が入れ子で膨らむ)。engine は module 自身の `$` 呼び出しの多くを `*` hook に渡さない (2.1.333 の debug log で `skipped: re-entry`) が、`ccmsg sidecar begin` の `process.run` のように渡されるケースもあった (実測 2026-12-01)

### 2. 種別 (kind) の分類

基本は event 名をそのまま種別にする。同一 event 名で構造が異なるものは、`{ event, sep?: (e) => string }` の表 (`KIND_SEPARATORS`) により `<event>:<sep>` として細分化する。細分化が必要になった event が見つかり次第、表に 1 行追加する。

| event | 分割キー (`sep`) | 例・理由 |
|---|---|---|
| `session.append` | `door` (読めない時は `?`) | `session.append:prompt` 等 |
| `session.state` | `status` (`waiting` はさらに `waitingFor` を付与、読めない時は `?`) | `session.state:busy`、`session.state:waiting:permission prompt` 等。`busy` / `idle` が turn ごとに往復して最新 10 件を埋め、まれな `waiting` (確認待ち停止) を押し出すのを防ぐ (lab-claude 提案、2026-12-05) |
| `tool.call` / `tool.check` / `tool.judge` / `classic.PreToolUse` / `classic.PostToolUse` / `classic.PostToolUseFailure` | `tool` (無ければ classic の `tool_name`。MCP tool もそのまま) | `Bash` が他の tool を押し出し、payload 構造も tool ごとに異なるため (同) |
| `classic.SessionStart` | `source` | `resume` や `compact` の SessionStart はまれで、挙動の裏取りに最も必要なため (同) |

**保存の形式** (kawaz 2026-12-09): セッションごとのディレクトリ `<stateDir>/sessions/<sid>.event-samples/` に、種別ごとの JSON Lines のファイル `<種別のファイル名>.jsonl` を置く。

- stateDir は daemon の state dir (`$CCMSG_STATE_DIR`、無ければ `$XDG_STATE_HOME/ccmsg`、既定は `~/.local/state/ccmsg`。protocol の `stateDirOf`)
- 種別のファイル名は、種別の `[A-Za-z0-9._-]` 以外の文字をすべて `_` に置き換えたもの (`classic.PostToolUse:Edit` は `classic.PostToolUse_Edit.jsonl`。protocol の `eventSamplesKindFile`)。置き換えで同じ名前になる種別は 1 つのファイルを共有し、受信の時刻順に並ぶ。保持の規則 (§3) はファイルを単位として適用する。種別が同じファイル名にならないようにするのは、分割キーの関数 (`sep`) を作る側の責務とする
- 各行は 1 件の見本の JSON で、元の種別の名前を `kind` として持つ。行は古い順に並ぶ

### 3. 保持ルール (種別ごと)

最大 10 件まで保持する。新しい方から数えてサイズの合計が 2MB を超えた時点で、その件以降 (古い方) を切り捨てる。ただし最新 2 件はサイズに関係なく必ず残す (1 件 5MB の event なら最新 2 件で 10MB を保持)。サイズは 1 件の行 (改行を除く) の UTF-8 バイト数。

- 選定は protocol の `keptSamples` として共通化し、hooks module と daemon で同一の関数を使う
- ファイルへの書き込みでは、既存の行と新しい行を合わせて行の数と行のバイト数で判定し、行の JSON はパースしない。全行が残る場合は新しい行を追記し、古い行を切り捨てる場合は残す行のみを書き直す (protocol の `kindFileWrite`)
- 書き直しは一時ファイルに書いて rename で置き換える
- hooks module のメモリは種別ごとに最大 10 件を保持し、書き出し時にサイズの規則も適用する

### 4. 各件に付与するメタデータと切り詰め

- `kind`: 種別の名前 (§2)
- `claude_code_version`: `$.session.version()` の `version` (初回書き出し時に取得。engine が応答しない場合は省略)
- `received_at`: hook が受信した時刻 (ISO 8601)
- `http.fetch` (kawaz 2026-12-09、統括 2026-12-09): 要求の本文 `init.body` (文字列) は先頭 4 KiB (UTF-8 で 4096 バイト、文字の途中では切らない) に切り詰め、切り詰めた場合は元の UTF-8 バイト数を `truncated` に記録する (`{"init.body": <バイト数>}`)。`init.headers` の `authorization`・`proxy-authorization`・`x-api-key`・`cookie`・`set-cookie` (大文字小文字を区別しない) の値は `<redacted>` に置き換え、元の長さも残さない。表と組の配列以外の形のヘッダは全体を `<redacted>` にする。見本の目的は構造の確認であり、本文の全体と認証の値は不要なため。対象は種別の event の名前 (種別の最初の `:` より前。protocol の `eventOfKind`) が `http.fetch` の件で、分割キーを付けた種別も含む。他の event は丸ごと残す。`*` hook は event の入力のみを受けるため、応答は見本に含まれない
- 規則は protocol の `cutHttpFetch` として共通化し、hooks module と daemon で同一の関数を使う

### 5. 書き出し (kawaz 2026-12-09)

hooks module が自ら保存先に書く。最大 1 時間に 1 回、および `session.end` のタイミングで書き出す。

- **1 時間スロットル**: タイマーは使わず、「前回書き出し開始時刻 (初回は module 読み込み時刻) から 1 時間経過していれば次の event で書き出す」方式。`engine.create` では書き出さない (`$` がまだ未初期化のため)
- **`session.end`**: スロットルにかかわらず書き出し、完了後に `next` へ渡す。対象セッションは `e.sessionId` (終了するセッション)。プロセスの終了時の `session.end` でも `$.process.run` は通るため (中継プロセスの接続と `$.process.open` は使えない。issue `2026-12-01-event-samples-exit-not-taken`)、`/clear`・`/resume`・`/exit`・Ctrl+D のいずれでも保存される
- **書き込み手段**: `$.process.run` で 2 回のプロセスを起動する。1 回目 (計測) は書き込む種別のファイルの各行の UTF-8 バイト数を `awk` (`LC_ALL=C`) で返す。module はそれと新しい行から §3 の規則で追記か書き直しかを決め、2 回目 (書き込み) で `/bin/sh` と `awk` がそのとおりに書く。書き込みは `umask 077` で行い、ディレクトリは 0700、ファイルは 0600 で作られる。書き直しはディレクトリ内の一時ディレクトリに書いてから `mv` で置き換える
- **手段の理由**: `$.fs.write` は 4 MiB 超の文字列を拒否し (見本は種別ごとに最新 2 件をサイズ無制限で持つ)、追記も rename もできない。`$.fs.read` で既存のファイルを読むと各行の全文を module に渡すことになるが、規則の判定には行の数とバイト数のみが必要なため、計測もプロセスで行う
- **メモリ**: 書き出しの開始時に、書き出す見本をメモリから除く。書き込みに失敗した見本は debug log に記録して捨て、再び書かない
- **失敗と競合への備え**: 見本は追い出しもあるサンプリングのデータであるため、保存の処理に失敗や競合への備え (再試行、重複の除去、途中で切れた行の検出) は置かない (kawaz 2026-12-09)
- 保存先の `<stateDir>/sessions/` は `ccmsg sidecar begin` も書く場所であり、サンドボックスで書き込みを許可する場所は増えない

### 6. daemon の処理

daemon は見本を集めない。次の 2 つを、§2〜§4 と同じ規則 (protocol の関数) で新しい形式に書く。同じセッションへの書き込みはセッションごとに直列に行う。

- **古い版の module からの op `event_samples`** (移行期間のみ): この決定より前の版の hooks module は、見本を `$TMPDIR/ccmsg-event-samples-<sid>.json` (`{ "kinds": { "<種別>": [<件>, ...] } }`、件は新しい順) に書き、そのパスを op `event_samples { path }` (session role のみ) で daemon に通知する。daemon はそのファイルを valibot で読み (外枠を読んだ後、各件を 1 件ずつ `EventSampleSchema` で読み、8ms ごとにイベントループを譲る。DR-0029)、セッションのディレクトリの既存の行の後に書く。古い版の module は書き出しのたびに保持している全件を送るため、既存の行と同一の行は書かない。ファイルが存在しない場合は `not_found`、壊れた JSON やスキーマ違反は `invalid_args` で拒否し、既存の見本を温存して daemon.log に warn を出力する。受け口は、古い版の module のセッションが居なくなったことを確認した後に削除する (issue `2026-12-09-remove-event-samples-op`)。新しい版の module は op を送らない
- **旧い形式のファイルの移行**: 起動の後にバックグラウンドで 1 回、`<stateDir>/sessions/<sid>.event-samples.json` (daemon が以前に集めていた形式) を順に新しい形式に変換し、変換できたファイルを削除する。セッションのディレクトリが既にある場合は、旧い件を既存の行の前に置いて §3 の規則でまとめる (既存の行と同一の行は書かない)。読めないファイルと書き込みに失敗したファイルは残して daemon.log に warn を出力し、次の起動で再び試す。書き込みの後・削除の前に止まった場合も、次の起動で同じ結果になる。ファイルの間と件の読み込みの途中でイベントループを譲り、daemon の終了の処理が始まったら次のファイルに進まない。したがって、変換に失敗したファイルを除き、旧い形式と新しい形式は併存しない
- 複数セッションを横断して調べる際は、`find <stateDir>/sessions -name '*.jsonl' -path '*.event-samples/*' -mtime -5` 等で集めて `jq` で集計する

### 7. 削除タイミング (kawaz 2026-12-09)

他のセッションごとの記録 (`<stateDir>/sessions/` 配下の state ファイル、コメント、キュー等) と同じ掃除処理で、ディレクトリごと削除される。`ccmsg sidecar begin` の `pruneOldSessionFiles` が最終更新から 30 日超のものを削除する。ディレクトリの最終更新は、ディレクトリ自体と中のファイルのうち最も新しい mtime とする (ファイルへの追記ではディレクトリの mtime は変わらないため)。

## Consequences

- 書き出し時 (1 時間ごと・`session.end`) に、前回の書き出しの後に受けた件を JSON 文字列化する。`turn.step` の request など大きな event 種別では、このタイミングで数 MB〜十数 MB のシリアライズが発生する
- hooks module のメモリは、次の書き出しまで種別ごとに最大 10 件を保持する (サイズ切り詰めは書き出し時)。書き出しを始めた件は、成否にかかわらずメモリから除かれる
- 書き出しのたびに 2 回のプロセス (`/bin/sh` と `awk`・`mkdir`・`mv`) を起動し、計測と書き直しで対象の種別のファイルを読む。保持の規則を満たした種別では、新しい件があるたびにファイルを書き直す
- `session.end` の hook チェーン全体には 1.5 秒の上限がある (engine の `SessionEndInput`)。見本が大きいと書き出しが上限を超えて途中で打ち切られうる (それ以前の 1 時間ごとの書き出しは残る)
- 書き込みの失敗・打ち切り・別のプロセス (同じセッションを再開した別のプロセス、移行期間の daemon) との競合では、見本が欠けたり壊れた行が残ったりしうるが、サンプリングのデータであるため許容する (保存の処理に失敗時の備えは無い)
- daemon は起動の後に旧い形式のファイルを順に読む (合計で数百 MB ありうる)。ファイル全体の JSON の一括パースの間はイベントループを譲らない
- module が op `event_samples` を送らなくなったことと protocol の `event-samples.ts` の変更に伴い、protocol バージョンを 2.39 に上げた (DR-0002 §4。古い版の module の受け口は残すため、古い版の module はそのまま動く)
- `*` hook を配置したことで、ccmsg が個別に購読していなかった event (`ui.render`、`command.describe`、`env.get` 等) も毎回 module worker を往復するようになる。2.1.333 の対話約 5 turn (`/clear` 含む) で hook 往復は 760 回 (うち `env.get` 201、`command.describe` 102、`ui.render` 65)。この往復による遅延は未計測

## 関連

- issue `2026-12-01-mods-event-samples` (archive) — kawaz と合意した仕様
- issue `2026-12-01-claude-code-2-1-333` — 2.1.333 で追加された event と `*` の発火
- issue `2026-12-01-event-samples-exit-not-taken` (archive) — プロセスの終了時の見本と保存の形式の決定
- issue `2026-12-09-remove-event-samples-op` — 古い版の module の受け口の削除
- [DR-0071](./DR-0071-module-pipe-connection.md) — module と daemon の中継プロセスの接続
- [DR-0029](./DR-0029-async-io-principle.md) — 長い走査でのイベントループ譲渡
- `hooks/event-samples.ts`、`packages/protocol/src/event-samples.ts`、`packages/daemon/src/event-samples.ts`、`packages/cli/src/session-begin.ts` (`pruneOldSessionFiles`)
- `hooks/event-samples.test.ts`、`packages/protocol/test/event-samples.test.ts`、`packages/daemon/test/event-samples.test.ts`、`packages/cli/test/session-begin.test.ts`
