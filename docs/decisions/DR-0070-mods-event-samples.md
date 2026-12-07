# DR-0070: mods の全 event の見本をセッション・種別ごとの最新数件で収集・保存する

- Status: Accepted (2026-12-01、kawaz) — 🟡 部分実装 (hooks の `event-samples.ts`、protocol の `event-samples.ts` と op `event_samples`、daemon の `event-samples.ts`。プロセスが終わる時の session.end の知らせは daemon に断られる: issue `2026-12-01-event-samples-exit-not-taken`)
- Date: 2026-12-01
- 発端: issue `2026-12-01-mods-event-samples` (kawaz の発案、webui のコメント)

## Context

mods で新機能を実装する際、どんな event 種別があり payload がどのような構造かを、毎回プローブ用 mod を書いて調べ直している。event 構造は Claude Code のバージョンアップでも変化する (例: 2.1.333 で `session.state` / `session.load` が追加され、`/compact` 行が `session.append` に届くようになった。issue `2026-12-01-claude-code-2-1-333`)。

## 目的

mods で機能を開発する際、日常利用から自動収集した見本を参照して event の種別と構造をすぐ確認できるようにする。

増やしたくないもの:

- **event ごとの hook 負荷**: `*` hook は turn ごとに何度も呼ばれるため、1 回の呼び出しではオブジェクト参照と受信時刻を保持するだけにとどめる
- **古いバージョンでの読み込み失敗リスク**: 新規 event 名を個別に `on()` すると、その event を知らない古い Claude Code で module ごと読み込まれなくなる。見本収集は `*` のみで受ける
- **見本の露出範囲**: 会話本文や環境変数を含むため、プライベートな場所 (セッションの `$TMPDIR` と daemon の state dir) のみに保存する

## Decision

### 1. 収集方法 (kawaz 2026-12-01)

hooks module に全 event (`*`) を受ける hook を 1 つ登録する (`hooks/event-samples.ts`)。処理全体は `try` で囲んで例外を外に出さず、必ず `next` に渡す (`.catch` も `next` へ渡す)。他の hook より後に登録して最も内側に配置する。

- event は切り詰めず丸ごと、engine が渡したオブジェクト (frozen な値) の参照のまま保持する。JSON 文字列化とサイズ計測は書き出し時にまとめて行う
- `next(e)` の返り値はそのまま返す (`turn.step` の stream 等もラップしない)
- 書き出し処理自身の `process.run` event は記録しない (書き出しファイル全文を含んでおり、記録すると次回の書き出しに前回のファイルが入れ子で膨らむため)。engine は module 自身の `$` 呼び出しの多くを `*` hook に渡さない (2.1.333 の debug log で `skipped: re-entry`) が、`ccmsg sidecar begin` の `process.run` や daemon への `http.fetch` のように渡されるケースもあった (実測 2026-12-01)

### 2. 種別 (kind) の分類

基本は event 名をそのまま種別にする。同一 event 名で構造が異なるものは、`{ event, sep?: (e) => string }` の表 (`KIND_SEPARATORS`) により `<event>:<sep>` として細分化する。細分化が必要になった event が見つかり次第、表に 1 行追加する。

| event | 分割キー (`sep`) | 例・理由 |
|---|---|---|
| `session.append` | `door` (読めない時は `?`) | `session.append:prompt` 等 |
| `session.state` | `status` (`waiting` はさらに `waitingFor` を付与、読めない時は `?`) | `session.state:busy`、`session.state:waiting:permission prompt` 等。`busy` / `idle` が turn ごとに往復して最新 10 件を埋め、まれな `waiting` (確認待ち停止) を押し出すのを防ぐ (lab-claude 提案、2026-12-05) |
| `tool.call` / `tool.check` / `tool.judge` / `classic.PreToolUse` / `classic.PostToolUse` / `classic.PostToolUseFailure` | `tool` (無ければ classic の `tool_name`。MCP tool もそのまま) | `Bash` が他の tool を押し出し、payload 構造も tool ごとに異なるため (同) |
| `classic.SessionStart` | `source` | `resume` や `compact` の SessionStart はまれで、挙動の裏取りに最も必要なため (同) |

### 3. 保持ルール (種別ごと)

新しい方から積み、最大 10 件まで保持する。サイズ合計が 2MB を超えた時点で、その件以降 (古い方) を切り捨てる。ただし最新 2 件はサイズに関係なく必ず残す (1 件 5MB の event なら最新 2 件で 10MB を保持)。サイズは 1 件あたりの JSON 文字列の UTF-8 バイト数。この選定ロジックは protocol の `keptSamples` として共通化し、hooks module と daemon で同一の関数を使う。

hooks module は、event 記録時に 10 件上限を適用し、書き出し時にサイズ上限を適用してメモリ上の保持数もその結果に揃える。書き出し後もメモリからは消去しない。

### 4. 各件に付与するメタデータ

- `claude_code_version`: `$.session.version()` の `version` (初回書き出し時に取得。engine が応答しない場合は省略)
- `received_at`: hook が受信した時刻 (ISO 8601)

### 5. 書き出し

最大 1 時間に 1 回、および `session.end` のタイミングで書き出す。

- **1 時間スロットル**: タイマーは使わず、「前回書き出し開始時刻 (初回は module 読み込み時刻) から 1 時間経過していれば次の event で書き出す」方式。`engine.create` では書き出さない (`$` がまだ未初期化のため)
- **`session.end`**: スロットルにかかわらず書き出し、完了後に `next` へ渡す。対象セッションは `e.sessionId` (終了するセッション)。`/clear` 後もメモリは破棄しないため、後続セッションのファイルにも以前の見本が含まれる
- **出力ファイル**: `$TMPDIR/ccmsg-event-samples-<sid>.json`。構造は `{ "kinds": { "<種類>": [<件>, ...] } }` で、件は新しい順、種別は名前順
- **書き込み手段**: `process.run` で `/bin/sh -c 'umask 077 && cat > "$1"'` を起動し stdin で渡す。`$.fs.write` は 4 MiB 超の文字列を拒否するが、見本は種別ごとに最新 2 件をサイズ無制限で持つため 4 MiB を超えうるため
- **daemon 通知**: 書き出し完了後、op `event_samples { path }` (session role のみ) で daemon にファイルパスを通知する (`POST /op`、DR-0046)

### 6. daemon の処理

通知されたパスのファイルを読み込み、セッションごとの見本ファイル `<stateDir>/sessions/<sid>.event-samples.json` (mode 0600) にマージする。ファイル形式は §5 と同一。

- 受信境界で valibot によりパースする。外枠を読んだ後、各件を 1 件ずつ `EventSampleSchema` (event は `JsonValue`) でパースし、8ms ごとにイベントループを譲る (DR-0029)
- 既存の見本とマージし、同一内容 (同一文字列) の重複を除いたうえで新しい順に並べ、§3 のルールで切り詰める。書き込みは一時ファイル + rename で行い、同一セッションの依頼は直列実行する
- ファイルが存在しない場合は `not_found`、壊れた JSON やスキーマ違反は `invalid_args` で拒否し、既存のセッション見本を温存して daemon.log に warn を出力する
- セッションの見本ファイル自体が破損して読めない場合は、ログ出力したうえで新しい見本で置き換える
- daemon はセッション単位で保持するのみ。複数セッションを横断して調べる際は、`find <stateDir>/sessions -name '*.event-samples.json' -mtime -5` 等で集めて `jq` で集計する

### 7. 削除タイミング

他のセッションごとの記録 (`<stateDir>/sessions/` 配下の state ファイル、コメント、キュー等) と同じ掃除処理で削除される。`ccmsg sidecar begin` の `pruneOldSessionFiles` が最終更新から 30 日超のファイルを削除する。見本ファイルは daemon がマージするたびに更新されるため、最後の書き出しから 30 日後に消える。

## Consequences

- 書き出し時 (1 時間ごと・`session.end`) に全種別の全件を JSON 文字列化する。`turn.step` の request など大きな event 種別では、このタイミングで数 MB〜十数 MB のシリアライズが発生する
- hooks module のメモリは、次の書き出しまで種別ごとに最大 10 件を保持する (サイズ切り詰めは書き出し時)。`turn.step` が 1 件数 MB であれば書き出しまでの間に最大 10 件ぶん保持し、書き出し後に §3 の件数へ縮む
- `session.end` の hook チェーン全体には 1.5 秒の上限がある (engine の `SessionEndInput`)。見本が大きいと書き出しが上限を超えて途中で打ち切られうる (それ以前の 1 時間ごとの書き出しは残る)
- daemon は 1 時間ごと・セッションごとにファイル全体の JSON を一括パースする (この間はイベントループを譲らない)。各件のバリデーションとマージは時間で譲る
- op 追加に伴い protocol バージョンを 2.29 に上げた
- プロセス終了を伴う `session.end` (`/exit`、`-p` 終了) では、daemon が `event_samples` を `unknown_peer` で拒否する。この時点で Claude Code が `<config dir>/sessions/<pid>.json` を既に削除しており、daemon が依頼元プロセスとセッションを照合できないため (DR-0046)。`/clear` 時の `session.end` は正常に届く。`$TMPDIR` のファイル自体は書き出されて残る (実測 2.1.333、2026-12-01。issue `2026-12-01-event-samples-exit-not-taken`)
- `*` hook を配置したことで、ccmsg が個別に購読していなかった event (`ui.render`、`command.describe`、`env.get` 等) も毎回 module worker を往復するようになる。2.1.333 の対話約 5 turn (`/clear` 含む) で hook 往復は 760 回 (うち `env.get` 201、`command.describe` 102、`ui.render` 65)。この往復による遅延は未計測

## 関連

- issue `2026-12-01-mods-event-samples` (archive) — kawaz と合意した仕様
- issue `2026-12-01-claude-code-2-1-333` — 2.1.333 で追加された event と `*` の発火
- [DR-0046](./DR-0046-module-op-over-http.md) — hooks module から daemon への依頼経路
- [DR-0029](./DR-0029-async-io-principle.md) — 長い走査でのイベントループ譲渡
- `hooks/event-samples.ts`、`packages/protocol/src/event-samples.ts`、`packages/daemon/src/event-samples.ts`、`packages/cli/src/session-begin.ts` (`pruneOldSessionFiles`)
- `hooks/event-samples.test.ts`、`packages/protocol/test/event-samples.test.ts`、`packages/daemon/test/event-samples.test.ts`
