# DR-0045: hooks module は会話行を daemon へ流すだけに徹し、daemon が行を正本として webui 中継・say 副作用・既読管理を担う

- Status: Accepted (2026-10-28、kawaz 裁定。launch は 2026-10-29 の裁定で §6 を改める) — ✅ 実装済み (§9 の段階 1〜3)
  - 段階 1: module の push (`hooks/transcript-push.ts`)、op `transcript_push`、daemon の relay (`transcript-relay.ts`)、`transcript_subscribe` の付け替え。実機の観測は [findings](../findings/2026-10-28-transcript-push-live-verify.md)
  - 段階 2: §3 の追いつきと uuid の重複除去、§5 の fold・API error・最後のユーザ入力の付け替え、`transcript.ts` の Watch の削除。実機の観測は [findings](../findings/2026-10-28-dr-0045-stage2-verify.md)
  - 段階 3: §6 の say の発声と permit の音声 (`say-speech.ts`、`row-effects.ts`)、launch の `POST /op` (`launch_tool`)、§7 の未読と既読 (`say-unread.ts`、`say-read.json`、`ev:"say_unread"`、webui の 🔔)、§8 の削除。実機の観測は [findings](../findings/2026-10-28-dr-0045-stage3-verify.md)
- Date: 2026-10-28

## Context

従来の daemon はセッションの transcript jsonl を独自に tail していた (`transcript.ts` の Watch: `fs.watch` と poll で追記を検知してリスナーへ配信)。この tail の利用者は次の 4 つである:

- webui の Timeline live 更新 (`transcript_subscribe` → `ev:"transcript"`、継ぎ目は byte offset)
- Status タブの fold (`session_status_subscribe`、[DR-0020](./DR-0020-session-status-tab.md) §3.1)
- サイドバーの API error 監視 (`session-errors.ts`)
- 最後のユーザ入力時刻の監視 (`session-user-input.ts`)

一方、エージェント tool の副作用は module のハンドラが CLI を起動して実行していた:

- `say`: `ccmsg say` が daemon へ記録を送り `/usr/bin/say` を実行。daemon は記録をメモリに保持して webui へ配信し、webui が時刻で TL に差し込む
- `launch`: `ccmsg sidecar launch` が daemon に起動を依頼し、応答を tool 結果にする

hooks module は会話行の追加を `session.append` (`{ message, door, origin, uuid, agentId? }`) で受け取れる。また module → daemon の通信は、軽量な常設経路 ([DR-0046](./DR-0046-module-op-over-http.md)、現行は [DR-0071](./DR-0071-module-pipe-connection.md)) で行えるようになった。

kawaz 2026-10-28 の裁定:

- module は会話行を解釈せずそのまま daemon へ流す
- daemon がその行を正本として webui 中継・副作用 (`say` 発声など)・既読管理を一元的に担う
- transcript の常時 tail は廃止する。ライブ更新は push 起点とし、終了済みセッションの履歴のみファイルから読む
- module の責務は engine イベント処理に限定する

## Decision

```mermaid
flowchart LR
  M["hooks module (session.append)"] -->|"op: transcript_push"| D["daemon (transcript-relay)"]
  D -->|"経路(b): e.message を直接検査"| E["row-effects (say / permit 発声)"]
  E -->|"stdin JSON"| SC["say_command / 組み込み say"]
  D -->|"経路(c): uuid 出現を局所再読込"| J["transcript jsonl"]
  J -->|"完全な jsonl 行"| F["fold (Status / API error / ユーザ入力 / say未読)"]
  J -->|"byte offset 付き行"| W["webui (ev:transcript / ev:say_unread)"]
```

### 1. 責務境界

| 担当 | 責務 |
|---|---|
| hooks module | engine イベント処理のみ。tool 応答 (`tool.call`)、`turn.step` (request 上書き、[DR-0041](./DR-0041-request-model-effort-override.md))、`turn.abort` ([DR-0044](./DR-0044-turn-abort.md))、`permit` ダイアログ ([DR-0040](./DR-0040-permit-request-tool.md))、prompt 差し込み ([DR-0035](./DR-0035-user-input-via-composer-fill.md))、セッション事実 (`session_facts`)。会話行は解釈せず daemon へ転送する (§2) |
| daemon | ライブセッションの会話行の正本 (§3)。webui 中継 (§4)。行からの状態導出 (Status fold、API error、最終ユーザ入力、say・許可依頼の未読) (§5、§7、[DR-0040](./DR-0040-permit-request-tool.md) §4)。行起点の副作用 (`say` 発声、`permit` 音声) (§6) |
| webui | daemon 配信行と `transcript_read` 履歴の描画。🔔 は `say` の `tool_use` 行、許可依頼バブルは `permit` の `tool_use` 行から描く (§7、DR-0040 §7) |

- module の無いセッションはライブ更新も副作用も持たず、daemon が tail で拾い直すフォールバック経路は作らない ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §7 の `no_module`)。履歴のみ `transcript_read` でファイルから参照できる

### 2. 行の push 経路

- module は `session.append` hook で受け取った `e` から `message` / `uuid` / `agentId` / `door` をそのまま、`origin` はその種類 (`kind`) と hook の event (`event`) だけを daemon へ送る (protocol 2.47、DR-0053 §3 の活動の判定に使う)。`say` や `launch` の `tool_use` かどうかは module で解釈しない
- content が空の行は送らない。jsonl に書かれない行を送ると daemon が存在しない行を待ってしまうためである。content が空でも書かれる行 (`hook_non_blocking_error`) は後続行の jsonl 読込で拾われる
- 経路は module と daemon を繋ぐ中継プロセス接続 ([DR-0071](./DR-0071-module-pipe-connection.md)) 上の op `transcript_push { rows: [...] }` (session role)。その接続で run が名乗っているセッションの会話として受け取る
- 送信順序は発生順とし、直列 1 本で前リクエストの応答を待ってから次を送る (daemon 側で並び替えない)。応答待ちの間に溜まった行は 1 リクエストにまとめる
- 送信失敗 (`no_daemon` / `outdated` / `unanswered`) 時は行を破棄して debug log に 1 行残し、再送しない。欠落行は次回登録時の追いつき読込 (§3) で補完する
- subagent / teammate の行 (`agentId` 付き) も送信し、daemon が `agentId` で main 行と分離して扱う

**観測結果 (段階 0、[findings](../findings/2026-10-28-session-append-vs-jsonl.md)、Claude Code 2.1.312、`claude -p`)**:

- uuid を持つ jsonl 行は全種 (user、assistant、各種 attachment、`system` の `compact_boundary`、subagent 行) が `session.append` で届く
- uuid を持たない行 (`queue-operation`、`api-request*`、`atis-latch`、`tools-used`、`last-prompt`、`cost-state`、`mode`) は来ない
- jsonl に書かれない append が存在する:
  - `door: "queue"` の user
  - content が空の `hook_success` attachment (`door: "hook-context"`、出力なしで終わった hook ごとに 1 件、findings §6)
  - compaction 後に残存行が同一 uuid で再送されるケース
- `e.message` は jsonl 行そのものではなく API message 形式 (`{ type, role?, name?, content }`) であり、timestamp、`parentUuid` / `isMeta` / `promptSource` / `origin`、assistant の `usage` / `model`、tool_result の `toolUseResult`、attachment の構造データを含まない
- assistant と tool_result の `content` は jsonl と一致し、append 順も main・各 subagent それぞれで jsonl 行順と一致する
- append 時点 (`next(e)` 実行後を含む) では jsonl にまだ行が書かれておらず、実際の書き込みは 20〜200 ms 遅れる

**用途別の正本方針** (kawaz 2026-10-28): 会話行の正本は transcript jsonl とし、用途ごとに (b) と (c) を使い分ける:

- (a) `e.message` から jsonl 行を再構築する案: attachment 構造・usage・timestamp が欠けるため不可
- (b) push の `e.message` を直接使う: **副作用 (§6)** に採用。必要な `tool_use` の `id` / `name` / `input` は jsonl と同一の値が届く
- (c) push を合図に jsonl の続きを読む: **中継 (§4)・fold (§5)・say 未読 (§7)** に採用。未読は追いつき読込でも構築するため、push と追いつきを 1 経路に揃えられ、say 時刻も行の timestamp から取れる

(c) の読込動作:

- daemon はセッションごとに jsonl の読込済み位置を保持し、push 受信時にそこから続きを読む
- 書き込み遅延 (20〜200 ms) に対応するため、push で受けた uuid が jsonl に現れるまでそのファイルのみ短い間隔で再読込する。上限 (例: 5 秒) を超えたら最終読込を 1 回行って打ち切る。常時の `fs.watch` も FSEvents も使わず、待つ uuid が無ければ一切読まない
- 読んだ行を uuid 重複除去のうえ §4・§5 へ流す。`door: "queue"` の append と既読 uuid の再 append は待機対象にしない
- 上限超過で取り逃した行も、次の push の読込で読込済み位置から続けて拾われる

対話セッション (composer プロンプト、stream 中のプロンプト、peer メッセージ) でも同一挙動を確認済み (findings §5)。tool 実行中の入力が `queued_command` attachment になるケースのみ未観測。

### 3. 正本と追いつき

- module の初期登録 (中継接続の `module_hello` で run が名乗った時、DR-0071 §3) に、daemon は対象セッションの jsonl を先頭から 1 回読んで追いつく。以後は push を合図に追従する
- 重複除去は行の `uuid` で行う。追いつき読込と push の重なりや compaction 後の同一 uuid 再送を除外する。uuid を持たない行は push されないが、必要な分は §2 (c) の jsonl 読込で得られる
- daemon は会話全文をメモリに保持しない。保持するのは各 fold の状態と重複除去用の uuid 集合 (ライブセッション分) のみとする
- 終了したセッション (module run が離脱) の uuid 集合と fold は破棄する。履歴閲覧は `transcript_read` がファイルから直接行う
- 実装仕様 (`transcript-relay.ts`):
  - **live 定義**: module run が `module_hello` (旧版 module はサイドカーの `sidecar_hello`、DR-0071 §5) で名乗ってから接続終了または harness 離脱まで。live 化時に 1 度だけ追いつき、同一 run の再名乗りではやり直さない
  - **追いつき読込**: ファイル先頭から現在末尾まで、チャンクごとに event loop を明け渡して読み込み ([DR-0029](./DR-0029-async-io-principle.md))、fold にのみ流す。追いつき中に届いた push は待機 uuid へ積み、続き読込は追いつき完了後に行う
  - **重複除去とオフセット**: relay がファイルから読んだ uuid 集合を保持し、既読 uuid の push は待たない。ファイル側は byte offset で続きを読むため同一行を二度読まない
  - **fold 差し替え**: 追いつき中は別インスタンスへ畳み込み、完了時に差し替えることで途中状態を見せない
  - **ファイル未生成時の live 化**: 初回プロンプト前に live になった場合はファイルなしで fold を開始し、最初の push 時に先頭から追いつき直す
  - **リターゲット**: ファイル縮小・別ファイル化・`hello` の transcript 変更時は、タブへ空イベントで新サイズを通知し先頭から追いつき直す。`cwd` / `repo_root` 変更時も DR-0024 の外部ファイル判定基点が変わるため追いつき直す

### 4. webui への中継

- `transcript_subscribe` の入力源を旧 Watch から §2 (c) の push 起点読込へ置き換え、購読中タブへ jsonl 行を配信する。push の `e.message` 自体は中継しない
- `ev:"transcript"` のフォーマット (`{ ev, sid, lines, start, end, size }`、行は jsonl 文字列) と webui の継ぎ目判定 (byte offset) は変更しない (統括 2026-10-28):
  - ファイルから読むため正確な byte 範囲が分かる
  - `transcript_read` (DR-0009 §3) の `after` / `before` も byte offset のため、欠落時の `after` 補完がそのまま使える
  - uuid ベースにすると uuid を持たない行 (`queue-operation` 等) で継ぎ目を誤判定する恐れがある

### 5. tail の廃止と利用者の付け替え

- `transcript.ts` の Watch (`fs.watch` と poll、`subscribeTranscriptLines`) を削除する。行の供給源は §3 の「初回追いつき + push 起点読込 (§2 (c))」へ一本化する
- tail・`fs.watch`・ポーリングの経路は一切残さない (kawaz 2026-10-28)。残すと module 非搭載セッションへの暗黙フォールバックを生むためである
- 各利用者の移行:
  - **Status fold (`session-status.ts`)**: live セッションの fold は §3 の追いつきで生成し、以降は push 起点行を `foldLine` へ通す。購読有無に関わらず常時維持し、購読は配信先制御のみ行う。非 live セッションおよび初回追いつき前の `session_status` 要求にはファイル 1 回走査で応答する (非 live の購読へは push せず、live 化して追いついた時点で push する)
  - **API error (`session-errors.ts`) / 最終ユーザ入力 (`session-user-input.ts`)**: 全 live セッションの行をタブ有無に関わらず検査・畳み込みする。非 live セッションは値を持たない
  - **say 未読 (§7)**: 同じく push 起点行から構築する

### 6. 副作用

daemon は push で受け取った `e.message` のみで副作用を実行する (§2 (b))。追いつき読込の過去行では実行しない。relay がファイルから既読の uuid (compaction 後の再送を含む) は除外し、さらに live セッションごとに実行済み `tool_use` id 集合をメモリに保持して書込前の二重 push も防ぐ。

- **追いつき中の push の保留**: 追いつき読込の途中では既読 uuid 集合が不完全なため即判定しない。push 順に保留しておき、追いつき完了後かつ続き読込 (§2 (c)) の前に、追いつきで既読か否かで振り分ける。未読 (新規) 行のみ push 順に副作用を実行する
- **追いつき失敗・live 離脱時**: 保留行の副作用は実行せず破棄し、`daemon.log` に 1 行記録する (新旧の切り分けが不可能なため。daemon 停止中の行と同じ扱い)
- **追いつき差し替え時**: `hello` による `cwd` / `repo_root` / `transcript` 変更で追いつきが置き換わった場合、保留行は新しい追いつきの完了時に判定する
- 保留・振り分けの対象は全行副作用 (`say`・許可依頼の発声、bash mode コマンド完了通知、DR-0040 §11)。保留制御は `relayAfterCatchUp` (`transcript-relay.ts`)、個別実行は `row-effects.ts` が担う

**`say`** (`mcp__ccmsg-v1__say` の `tool_use`、input `{ text }`):

- daemon が読み上げ辞書を適用し、発声ごとに config の `say_command` を起動して stdin へ単一 JSON を書いて閉じる。JSON フィールドは `kind` (`say` / `permit`)、`session_id`、`text` (原文)、`spoken` (辞書適用後)、`session` (`ccmsg peers` 行、未保持なら省略)、`url` (webui で該当バブルを開く URL。main は行 uuid 位置、subagent / teammate は 🔔 フィルタ、webui URL 無しなら省略)。コマンドは必要な欄のみ読み未知欄を無視する。仕様正本は [say-command](../design/say-command.md)
  - `say_command` 未設定時は組み込みコマンド (`packages/daemon/src/default-say-command.ts` を daemon と同じ bun で起動) を使い、`[/usr/bin/say, "--", <spoken>]` を実行する。`/usr/bin/say` が無ければ stderr に理由を出して非 0 終了する
  - `--` は `-` 始まりの本文を `say` オプションと誤認させないため必須 (実測: `say -o <file> "-v テスト"` は発声せず exit 0、`--` 付きで正常発声)
- 発声は daemon 内で直列実行し音声重複を防ぐ。1 回の発声上限は 120 秒とし、超過時はプロセスグループごと打ち切って次へ進む。非 0 終了は `daemon.log` に 1 行記録する
- **読み上げ辞書の規則** (archive の DR-0042 から継承):
  - 一致条件: 大文字小文字無視、境界は `(?<![A-Za-z0-9])word(?![A-Za-z0-9])` (下線・空白・記号・日本語・文字列端が区切り)、同位置の複数一致は最長一致、語内の正規表現記号はリテラル扱い、未登録語はそのまま
  - ファイル形式: `<config dir>/say-dictionary.tsv`。`word<TAB>読み` 形式で `#` 始まりコメント・空行は無視、不正行はその行だけスキップ、重複語は後出優先。行パースはスキーマで行う ([DR-0038](./DR-0038-json-is-parsed-by-schema.md))
  - 重ね合わせ: 同梱辞書 (`BUILTIN_SAY_DICTIONARY`: 初期値 `1Password` / `daemon` / `sidecar` / `plugin` / `OTP` / `URL` / `API` / `CI` / `PR` / `jj` / `Kyell`) の後にファイル行を重ねる (ファイル優先)
  - 配置と反映: 同梱辞書・読込・合成・置換は protocol の純関数 (`packages/protocol/src/say-dictionary.ts`)。daemon は発声のたびにファイルを読み直すため編集が即反映される。スキップ行や読込不可ファイルは `daemon.log` に 1 行ずつ記録する
  - TL の 🔔 バブルには辞書適用前の原文を表示する
- module は `say` tool 呼び出しに対し「読み上げを依頼した (daemon が読み上げる)」を即座に返す。発声成否は返さない
- subagent / teammate の `say` も発声対象とする

**`launch`** (`mcp__ccmsg-v1__launch`): 行からは起動しない。module が中継接続で daemon の `launch_tool` を 1 往復呼び出し、daemon は上限時間内で起動完了すれば同期返却、超過時は「起動中」を返して結果を `notify` で会話へ戻す (kawaz 2026-10-29、[DR-0018](./DR-0018-session-launcher.md) §3.7)。行起点だと tool 結果に `session_id` を含められず、同一 turn 内で起動先へ即送信できないためである。

**`permit` の音声**:

- push で受けた main の `mcp__ccmsg-v1__permit` の `tool_use` を、`say` と同じ発声関数で鳴らす (追いつき行は鳴らさない、同一 id は 1 回限り)。読み上げ文は入力の `voice`。スキーマ適合の入力のみ対象とし、subagent / teammate の呼び出しは module が拒否するため鳴らさない (DR-0040 §6・§9)
- op `permit_request` は行 uuid を持たないため発声しない (DR-0040 §6)
- **テスト daemon の消音**: テスト用 lifeline (`CCMSG_TEST_LIFELINE`、テスト preload が設定) 下の daemon は、config に `say_command` が無ければ発声コマンドを実行せず `daemon.log` に 1 行記録するのみとする。発声テストでは記録用コマンドを `say_command` に明示指定する。preload 1 か所で全テストの発声を防ぎつつ、本番経路に別環境変数を増やさないための設計である

### 7. say の表示と既読

- TL は main thread の assistant 行の `tool_use` (`{name:"mcp__ccmsg-v1__say", input:{text}}`) を、PushNotification と同じ境界行の 🔔 バブルとしてその行の位置・時刻で描く。照合ロジックは `packages/protocol/src/ccmsg-direct-transcript.ts` に置く
- バブルの見た目と既読操作規則は [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6.3 を踏襲する (バブルの「既読」はその say のみ、一括既読は 🔔 フィルタ末尾の「全て既読」。いずれも押下時点で TL に表示中の未読のみ対象)
- 既読キーは `tool_use` id。未読集合は daemon が把握する `say` `tool_use` (main は §3 追いつきと push、worker は push、非 live セッションは初回ステータス一回読み、`notification_list` 問い合わせ済みセッションはその走査結果) から既読集合を引いたもの (同一 id は 1 件)
- 非 live セッション (module 無し・旧版拒否・終了済み) の main `say` は、TL 閲覧時の `session_status_subscribe` に伴う一回読み (`getSessionStatus`) で数える。メモリ保持し、後に live 化して fold が追いついた時点で fold へ引き継ぎ一回読み分を破棄する (二重計上防止)。一回読みでは本体 transcript のみ読むため worker `say` は `notification_list` で拾う
- daemon は user role 購読者へ未読を `ev:"say_unread"` (`{ says: [{ session_id, tool_use_id, ts }] }`) で配信する。購読開始時 (空でも) と変化時に全件送信し、session role には送らない
- op `say_read { ids }` (user role 限定) は `tool_use` id 単位で既読にする。未読でない id が混在すれば全件反映せず `invalid_args` を返す。すべて既読済みなら成功を返して何もしない
- Sessions 一覧の 🔔 と件数はセッションごとの未読数とする
- daemon 終了処理中は `ev:"say_unread"` を送らない (fold 破棄による空通知でタブが一時的に全件 🔕 になるのを防ぐ)
- **永続化**: `<state dir>/say-read.json` にセッションごとの既読 id 集合 (`read`) と生成時刻 `since` を保存する。sid の無い旧形式の `read` を読んだ場合はその id を捨てて `daemon.log` に 1 行記録し、sid ごとの形式で書き直す (`since` は維持、kawaz 2026-11-08)
  - `since` より前の `say` は既読とみなす (初回・破損時に過去 `say` で未読が溢れないようにするため)
  - 書き込みは `say_read` ごとに一時ファイルへ書いて rename し、完了後に応答を返す
- 本永続化は [DR-0036](./DR-0036-retire-rooms-for-p2p.md) §3 (v1 永続状態を増やさない方針) の例外とする。transcript 行から描く以上、既読をメモリのみに持つと再起動のたびに過去全件が未読に戻るためである
- worker (subagent / teammate) の `say` も親セッションの未読 (`say_unread` の `agent_id`) に含め、本文を `ev:"agent_says"` で配信して親 TL に時刻合流させる ([DR-0050](./DR-0050-timeline-notification-badges.md) §10)。worker 自身の TL では transcript 行から 🔕 で描く
- op `notification_list { sid }` (user role 限定、[DR-0050](./DR-0050-timeline-notification-badges.md) §5) は該当セッションの全 `say` (既読含む) と全許可依頼 (DR-0040 §5) を本文付き時刻順で返す。初回問い合わせ時に本体 transcript と配下 agent transcript (`<sid>/subagents/agent-*.jsonl`、`<sid>/subagents/workflows/<runId>/agent-*.jsonl`) を 1 回の走査 (`session-sweep.ts`) で先頭から読み込む (live 状態不問、agent id はファイル名から取得)
  - 読込結果は daemon 停止まで保持し (再走査しない)、以降は fold が読む main 行と push の worker 行から増分追加する。走査中に到着した行も重複除去して合流させる
  - 既に push で拾っていた worker `say` は push 時刻 (`ev:"agent_says"` と同値) を維持する
  - 発見した `say` は未読集合と `ev:"agent_says"` へ合流し、変化があれば再配信する
  - 本体 transcript が読めない場合は `not_found` を返し何も保持しない (次回再試行)。読めない agent transcript はスキップする

### 8. 削除するもの

- CLI の `ccmsg say` (dispatch、help、README / README-ja / skill 記述)
- protocol の op `say`、`SayRecord`、`ev:"says"`、daemon の `say-log.ts`
- webui の `say` 時刻差し込み (`useSayBubbles` および `say-merge` の `say` 分。許可依頼の差し込みは残す)
- CLI の `sidecar permit` の発声処理と CLI 側読み上げ辞書 (`packages/cli/src/say-dictionary*`)
- module の `say` / `launch` の CLI 経由 transport、`ccmsg sidecar launch` (webui は `session_launch` を直接使う)
- `transcript.ts` の Watch (§5)
- 旧版 plugin の互換: 旧版 module は自 plugin root の `bin/ccmsg say` を起動するため旧版 CLI 経由で発声し続ける (新 daemon が op `say` を拒否しても旧 CLI は記録失敗を無視して発声する、実測済み)。旧版セッションは push しないため TL ライブ更新は無いが、🔔 未読は TL 閲覧時の一回読み (§7) で表示される
- PATH 上の `say` shim (`exec ccmsg say "$@"`) は新 `ccmsg` 切替時点で機能しなくなるため削除する

### 9. 段階的実装

| 段階 | 内容 | 前提 |
|---|---|---|
| 0 | §2 の観測 (済み: `claude -p`・対話セッション) | — |
| 1 (済み) | `transcript_push` と module 転送、daemon 受け口、§4 中継 (`transcript_subscribe` の付け替え。`ev:"transcript"` 形式と webui は不変) | DR-0046 の `POST /op` |
| 2 (済み) | §3 の追いつきと uuid 重複除去、§5 の利用者付け替えと `transcript.ts` Watch 削除 | 段階 1 |
| 3 (済み) | §6 の副作用 (`say` / `permit` 音声)、`launch_tool`、§7 の既読管理、§8 の削除 | 段階 1 (未読は段階 2 の後でも可) |

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 案 A: daemon の transcript tail にリスナーを追加して `say` `tool_use` を数え、発声は module に残す | kawaz 2026-10-28 裁定。tail が残り副作用も module と daemon に分散する |
| 案 B: module が発声し、hook から `say` の呼び出し id を daemon へ通知 (`say_mark`) する | kawaz 2026-10-28 裁定。副作用起点が tool ごとに module へ散り、daemon が行を正本とする構成にならない (試作検証: [findings](../findings/2026-10-28-say-redesign-verify.md)) |
| module が行をパターンマッチして副作用のみ daemon に依頼する | 副作用の判定ロジックが module に漏れ出し、新規副作用のたびに双方の改修が必要になる |
| tail を残して push と併用する | 行の供給源が 2 本になり、どちらが効いているか判別不能になる (フォールバックを持たない方針、DR-0039 §7) |

## Consequences

- module → daemon のリクエストは会話行数に応じて増える (1 turn あたり数〜数十行) が、直列送信が待機中の行をバッチ化し、通信往復も約 1 ms (DR-0046 実測) のため負荷は小さい
- 副作用は daemon の実行環境 (`say_command`、`<config dir>`) で動作する
- Timeline ライブ反映は旧 `fs.watch` + 2 秒ポーリングから、push 後の jsonl 書き込み待ち (実測約 200 ms) に変わり、常時ポーリングが消える
- daemon 停止中の行は再起動後の追いつきで fold・未読には反映されるが、発声などの副作用は再実行しない
- 発声成否は `say` tool の結果に含まれない
- 変更範囲: hooks (`session.append` 転送、`say`/`launch` ハンドラ)、protocol (`transcript_push`、`launch_tool`、`ev:"say_unread"`、`say_read`、辞書)、daemon (push 受け口、追いつき、fold 付け替え、Watch 削除、副作用、`launch_tool`、既読ファイル)、webui (`say` バブル、Sessions 件数)、CLI (`ccmsg say`・`sidecar launch`・permit 発声の削除)
- `say-read.json` の既読集合は `tool_use` id 数に比例して増える (1 件数十 byte)。daemon 起動時に非 live セッション (served な config dir の `claude agents --json` にプロセスが存在しない sid) の分を掃除する (一覧取得が空なら掃除しない。transcript は保存日数設定で残るため判定基準にしない、kawaz 2026-11-08)。掃除後に TL を開く (一回読み) か resume すると、`since` 以降の `say` は未読に戻る

## 関連

- [DR-0046](./DR-0046-module-op-over-http.md) — module → daemon の `POST /op` (push の経路)
- [DR-0009](./DR-0009-session-transcript-access.md) — `transcript_read` (履歴の読み) と live の継ぎ目
- [DR-0020](./DR-0020-session-status-tab.md) §3.1 — Status の fold の源
- [DR-0018](./DR-0018-session-launcher.md) §3.7 — tool `launch`
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6.3 — 🔔 バブルの見た目と既読ボタンの規則
- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) §3 — 人への経路、v1 だけの永続状態
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 / §7 / §9 — typed tool、`no_module`、notify の封筒
- [DR-0040](./DR-0040-permit-request-tool.md) §6 — 許可依頼の音声
