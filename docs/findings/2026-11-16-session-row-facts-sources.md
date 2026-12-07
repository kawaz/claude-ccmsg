# SESSIONS 行の情報（経過時間・model/effort・最終プロンプト時刻・名前・既読）の供給元と daemon 再起動時の挙動

kawaz 2026-11-16 の指摘（「一度でもリストしないとモデル表示されない」「アイドル時間が daemon の再起動でリセットされている」）を受け、サイドバー SESSIONS の 1 行に表示される情報と kawaz が挙げた 5 種（idle、model/effort、最終プロンプト時刻、セッション名、say / permit の既読）について、現行実装における供給元と daemon 再起動時の挙動をコード読解および隔離 daemon 再現で確認した（設計提案は含めない）。

## 判明した事実

### 1. 経過時間（`last_activity_at`）

- 決定権は daemon のみにある。`SessionEntry.lastActivityAt`（`packages/daemon/src/server.ts:327-331`）は `handleOneRequest` 末尾（`server.ts:2193-2200`）で、`role: "session"` 接続からのリクエストが 1 件完了するたびに `nowIso()` で上書きされる。基準は daemon のリクエスト受信時刻であり、transcript の `timestamp` ではない
- 対象リクエストには module の `POST /op`（`packages/daemon/src/op-http.ts`、hello は `role: "session"`、`op-http.ts:258`）も含まれる。module は会話に行が入るたび `transcript_push` を送る（`hooks/transcript-push.ts:73`）ため、module 付きセッションでは「daemon 稼働中に最後に行が push された時刻」とほぼ一致する。CLI の `ccmsg` 実行、sidecar の hello / `sidecar_hello`、`session_facts` でも上書きされる
- 値は daemon メモリ上のみで永続化されない。daemon 再起動後は `sessions` が空から始まり、agents poll で再登録されたエントリには `lastActivityAt` がない（`server.ts:955`、`syncSessionsFromAgents` `server.ts:1216-1262`）。webui 行は `last_activity_at` 不在時に経過時間を表示しない（`packages/webui/src/client/components/SessionList.tsx:177-179`, `:294`）
- 再起動後、module 付きセッションは sidecar が再登録する（`packages/cli/src/sidecar.ts:154`, `:194-221`、間隔 250ms〜5s）ため、その hello 時刻が `last_activity_at` となり、経過時間は「再起動（= sidecar 再登録）からの経過時間」にリセットされる（再現確認済み）。module なしセッションは何らかのリクエストが来るまで経過時間が消えたままになる（再現確認済み）
- `ev:"peers"` push は `last_activity_at` の変化だけでは発火しない（`peersCompareKey` `server.ts:1626-1657` が本フィールドを比較対象外としている、`maybeBroadcastPeers` `server.ts:1959-1975`）。webui 側の表示値は他フィールド変化時の push、接続時 `peers` op（`packages/webui/src/client/ws.ts:731`）、サイドバー ↻（`Sidebar.tsx:38-52`）の時点に留まる（再現で daemon 側が 17 秒進んでも webui が旧値のままなことを確認）
- transcript 末尾の `timestamp` を `last_activity_at` に用いる経路はない。末尾読み取りユーティリティは §7 のとおり model/effort 取得専用

### 2. model / effort

- 行の model/effort は `resolveModelEffort`（`SessionList.tsx:604-620`）が `formatSessionModelEffort`（`packages/webui/src/client/session-status-view.ts:241-252`）へ以下 3 候補を優先順に渡し、model を持つ最初の候補のみ採用する:
  - (1) `sessionStatuses.get(sid)?.context` — `session_status_subscribe` の snapshot。model と effort の双方を持つ
  - (2) `llmRequests.get(sid)?.model` — gateway の `ev:"llm_requests"`。model のみ（effort なし）
  - (3) 呼び出し側の凍結値 — ピン行のみ渡す（`SessionList.tsx:487`）。SESSIONS 行（`:660`）は渡さない
- (1) は現在開いているセッション限定である。`SessionView` は `active` かつタブが timeline / status / files かつ transcript が存在する間だけ subscribe し（`packages/webui/src/client/components/SessionView.tsx:246`, `:267-306`）、cleanup で unsubscribe して store から削除する（`store.ts:1484-1489`）。「一度開けば表示される」のではなく「開いている間だけ表示される」ため、別セッションへ移ると前の行から消える（再現確認済み）
- (2) は prompt cache 窓が開いている間のみ有効（`LlmRequestCache.snapshot` が閉じた series を破棄、`packages/daemon/src/llm-events.ts:233-245`）。webui は main series のみ保持（`store.ts:1241-1251`）。窓が閉じたセッションや gateway 非経由セッションは表示されない
- daemon 側は未 subscribe セッションの model/effort を既に把握しているケースがあるが、webui 全体向け push event には載せていない:
  - module facts（`SessionFacts.model` / `.effort`、`packages/protocol/src/sidecar.ts:204-220`）を `SessionFactsStore`（`packages/daemon/src/session-facts.ts`）に sid 別保持。sidecar 登録のたび `session.facts` を再問い合わせする（`server.ts:1017-1037`, `:3267`）ため再起動後も module 付きセッションは揃う。用途は `session_status` の `context.engine` / effort 上書き（`packages/daemon/src/session-status.ts:2005-2027`）と agents 行の `turn`（`agentsWithModule` `server.ts:1147-1160`）のみで、agents 行に model/effort は載せない
  - live セッション（module run が登録済み）は transcript relay の fold（`sessionStatusFold` `session-status.ts:1911-1963`）が `store.folds` に context を保持しているが、push は subscriber が存在する sid のみ（`pushSnapshot` `session-status.ts:2118-2142`）
  - agents 行のソース（`<config dir>/sessions/<pid>.json`）に model/effort フィールドはない（`packages/protocol/src/session-files.ts:21-55`）
- transcript から最終時点の model / effort を取得できる行（実 jsonl 3 本、CC 2.1.278 / 2.1.316 / 2.1.325 で確認）:
  - `type: "assistant"` 行の `message.model`（例 `claude-fable-5-2`）および行直下の `effort`（例 `low`、`message` 配下ではない）。`isSidechain: true`（subagent）と `message.model === "<synthetic>"`（CC 生成エラー）は除外。3 本とも assistant 行のほぼ全件に `effort` が存在した（1 本で 272 行中 1 行のみ欠落）。CC 2.1.211 以前は `effort` を記録しない（`session-status.ts:378-381` 注記）
  - CC 2.1.316 / 2.1.325 の 2 本には `type: "api-request"` 行もあり、`params.model`（短い起動名、例 `fable`）と `params.output_config.effort` を持つ。ccmsg はこの行種別を未読（`packages/protocol/src/transcript-row.ts:179-186` の既知種別外）

### 3. 最終プロンプト時刻

- 既に存在する。daemon の `PeerInfo.last_user_input_at`（`packages/protocol/src/response-sessions.ts:175-188`）で、fold は `packages/daemon/src/session-user-input.ts`（`classifyUserInputRow` `:120`、`sessionUserInputFold` `:198`）。`ev:"peers"` に載り（`withUserInput` `server.ts:1425-1428`）比較キーにも含まれる（`server.ts:1654-1656`）ため変化時に push される。webui はソート（`utils.ts:309-332`、sort key `prompt`）にのみ使用し、行表示には出していない
- 判定規則（`classifyUserInputRow`、含める条件のみ定義）:
  - `type: "user"` または `"attachment"` で `isSidechain` でなく `timestamp` を持つ行
  - `origin.kind === "human"`（`promptSource` が `typed` / `queued` / `sdk` のいずれでも）はユーザ入力
  - `<command-name>` を含み `<command-args>` が非空の slash command はユーザ入力
  - `promptSource === "system"` の行のうち、ccmsg の `from: "u1"` msg event または `ccmsg-from="user"` 直接配送を含むものはユーザ入力
  - `queued_command` attachment は内包 prompt を同一規則で判定
  - 最大値を保持（後続に古い turn が差し込まれても巻き戻らない）
- webui の `classifyUserMessage`（`packages/webui/src/client/transcript-model.ts:1701-1760`）は TL 表示用に全種別を分類する別系統の実装であり、daemon fold とは独立（slash command の args 規則のみ同期、`session-user-input.ts:58-69`）
- 本値が得られるのは fold を持つセッション（module run が登録済みの live セッション）のみ。module なしセッションは transcript にユーザ prompt があっても値が空になる（再現確認済み）。再起動後は sidecar 再登録で relay が live 化し、transcript を先頭から読み直して元の値へ復帰する（再現確認済み、後続 `task-notification` より前のユーザ prompt 時刻が選択された）
- 実物 40 本の `type: "user"` 行を判別可能なフィールド組（検証詳細の表参照）: `origin.kind`（`human` / `peer` / `task-notification` / `plugin`）、`promptSource`（`typed` / `queued` / `system` / `sdk`）、`isMeta`、`isCompactSummary`、content の `tool_result` 配列有無。`origin` も `isMeta` もない文字列行のうち 509 行は「Another Claude session sent a message:」始まりの peer 中継であり、`origin` のみではユーザ入力と区別できない（現行 fold は `origin.kind === "human"` を要求するため除外される）

### 4. セッション名

- 行タイトルは `sessionRowTitle`（`packages/webui/src/client/utils.ts:707-709`）= `row.agent?.name` → cwd 末尾 → sid 先頭 8 文字。`agent.name` は `<config dir>/sessions/<pid>.json` の `name`（`packages/daemon/src/agents.ts:113-152`）に由来し、peers の `name` も同ソース（`sessionNamesOf` `server.ts:1472-1478`、`withName` `:1464-1467`）
- 再起動直後でもプロセスが生存し `sessions/<pid>.json` に `name` があれば、初回 poll（起動直後、以後 5 秒間隔 + `sessions/` 監視、`agents.ts:25-35`, `:285`）で未オープンセッションを含め名前が出る（再現確認済み）。transcript は読まない
- rename は組み込み `/rename` のみ書き込み可能（DR-0047 §1）。CC は `sessions/<pid>.json` の `name` を更新し、transcript に `type: "custom-title"`（`customTitle`・`sessionId`、timestamp なし）と `type: "agent-name"`（`agentName`・`sessionId`）の 2 行を追記する。これら 2 行は rename 時以外にも繰り返し追記され（実物で 153 回・14 回、rename 後に新値へ変化）、最後の `custom-title` が最新名となる
- daemon の Session Search の `title`（DR-0021、`session-search.ts:425-492`）は先頭窓で最初に見つかった `custom-title` を採用するため、rename 済みセッションでは旧名になる（コード確認。実物で新旧 2 値が並ぶファイルを確認、Session Search 実機実行は未実施）

### 5. say (🔔) と permit (🔐) の既読

- 未読状態自体は保存しない。daemon が transcript から say / permit 呼び出しを検出し（live セッションは relay fold、非 live セッションはタブオープン時の `session_status` 一回読み、`server.ts:580-605`）、既読 id 集合と `since`（それ以前は全既読扱い）を差し引いて未読を算出する
- 既読 id は daemon がディスクに永続化している: `<stateDir>/say-read.json`（`{ since, read: { <sid>: [tool_use id...] } }`、`packages/daemon/src/say-unread.ts:42-50`）および `<stateDir>/permit-state.json`（`{ since, read, granted, applied }`、`packages/daemon/src/permit-state.ts:59-67`）。`stateDir` 既定は `${XDG_STATE_HOME:-~/.local/state}/ccmsg`（`packages/protocol/src/paths.ts:5`）。実機既定 state dir に両方存在する
- webui で既読操作すると `say_read { ids }` / `permit_read { ids, granted? }`（`packages/protocol/src/request-sessions.ts:147-151`, `:193-200`）を送信する。daemon はディスク書き込み後に応答し、`ev:"say_unread"` / `ev:"permit_state"` を全 user subscriber へ push する（`server.ts:2593-2632`）。webui は既読を localStorage に保持しない
- 再起動をまたいで維持されるが、起動時の `pruneNotificationState`（`server.ts:1744-1770`）でその時点で稼働していないセッションの既読 id は削除される
- 再起動後に未読が算出されるのは live セッション（sidecar 再登録で relay が先頭から読み込み）とタブが開かれたセッションのみ。module なしで誰も開いていないセッションの未読は集計されない（コード確認、再現では say / permit 未生成）
- ファイル不在時は `since` を起動時刻としてメモリのみで開始し、初回既読書き込みまでファイルを作成しない（`say-unread.ts:144-155`）。隔離 daemon 3 回起動でファイル未生成を確認

### 6. daemon が未知セッションを初めて検知する経路と処理

- daemon は `claude agents --json` を実行せず、`<config dir>/sessions/<pid>.json` を直接読む（`pollAgents` / `pollOne` `agents.ts:113-152`、`readSessionsDir` `session-runs.ts`）。一部コメント（`server.ts:1731`）は `claude agents --json` と記述している
- 起動時（`server.ts:4313-4345`）:
  - `pruneNotificationState`（既読クリーンアップ）
  - `startAgentsPoller`: 初回即実行、以後 5 秒間隔（`CCMSG_AGENTS_POLL_MS`）および `sessions/` 変更監視
- poll ラウンドごと:
  - `syncSessionsFromAgents`（`server.ts:1216-1262`）: 未知 sid を cwd realpath、repo/ws 導出、transcript 探索（`adoptTranscriptPath`）、config dir とともに `registerSession` する。`connectedAt` = 現在時刻、`lastActivityAt` は未設定。名前を `sessionNames` に取得
  - `maybeBroadcastAgents`（`server.ts:1166-1180`）、`resolvePendingTranscripts`（transcript 未発見 sid の再探索）、`forgetUnlistedHellos`、`sidecarRuns.reconcile`
- hello（CLI / module、`registerSession` `server.ts:882-983`）: 未知 sid なら同様にエントリ作成（`connectedAt` = 現在時刻）。hello リクエスト自体で `lastActivityAt` が設定される
- `sidecar_hello`（`server.ts:3238-3270`）: run を登録し、`refreshReadiness` → `syncLiveRelays` で live 化して transcript 先頭からの catch-up を開始する（`transcript-relay.ts:404-428`）。fold は 5 種（session status、API error、最終ユーザ入力、say 未読、permit、`server.ts:580-592`）。続いて module に `session.facts` を問い合わせ（`askSessionFacts`）、session override を再送する
- 接続中の全 webui（user role subscriber）へ push される event（`packages/protocol/src/stream-event.ts`）:
  - `ev:"peers"` `{ peers: PeerInfo[] }`（`:145`）: 全セッション一覧。比較キー変化時のみ
  - `ev:"agents"` `{ agents: AgentInfo[], polled_at }`（`:133`）: agents 一覧（+ module の terminal と `turn`）
  - `ev:"say_unread"` `{ says }`（`:40`）、`ev:"agent_says"`（`:65`）、`ev:"permit_state"` `{ unread, granted, applied }`（`:78`）: 常に全量
  - `ev:"llm_requests"`（`:260`）、`ev:"session_errors"`（`:279`）、`ev:"request_overrides"`（`:105`）
  - `ev:"session_status"`（`:268`）は該当 sid を subscribe 中の subscriber にのみ配信され、全体へは届かない

### 7. transcript を末尾から読む既存ユーティリティ

- `readSessionLaunchContext(file)`（`packages/daemon/src/session-search.ts:288-366`）: 末尾 64 KiB（なければ 256 KiB）を読み、末尾側から最初の main assistant 行の `message.model` と `effort` を返す。用途は Session Search hit と resume 時 model/effort 補完（`session-runs-as.ts:16-29`）。キャッシュなし
- `readAgentEngine`（`session-status.ts:1229-1283`）: subagent transcript 末尾 128 KiB から同様に取得。mtime/size キャッシュ付き（`createMtimeCache`）
- 実物 3 本（9.4 MB / 3.4 MB / 0.38 MB）で `readSessionLaunchContext` は 2.6ms / 0.5ms / 1.2ms で model/effort を返却。全行 `JSON.parse` では 17.7ms / 5.8ms / 0.7ms
- `timestamp` のみ・`custom-title` のみ・ユーザ prompt のみを末尾から探す関数はない。relay catch-up、`last_user_input_at` / say / permit の fold、`session_status` 一回読みはいずれも先頭から全読する

### 現行実装とデータ構造上取りにくい情報

- 最終 `timestamp` からの idle 算出: transcript 末尾行が `timestamp` を持つとは限らない。実物 3 本の末尾行は `system`（`turn_duration`）/ `queue-operation` / `cost-state`（timestamp なし）であり、`custom-title` / `agent-name` / `last-prompt` / `mode` / `permission-mode` 等の metadata 行は timestamp なしで末尾付近に繰り返し追記されるため、末尾から `timestamp` 付き行まで遡る必要がある
- 最終プロンプト時刻: ユーザ prompt（`origin.kind === "human"`）は会話中盤にあることが多く末尾窓に収まるとは限らない。現行は先頭からの fold のため module なしセッションでは未取得。`type: "last-prompt"` 行（`lastPrompt` 文字列、`leafUuid`）は末尾付近にあるが timestamp を持たない
- model/effort: 未 subscribe セッションは gateway 窓が開いている間の model のみで、effort は subscribe 以外の経路で webui へ届かない

## 実用的な示唆 / ベストプラクティス

- 隔離 daemon で agents 行を再現するには、`CCMSG_CLAUDE_CONFIG_DIRS` に一時ベース配下の fixture config dir を渡し、`sessions/<pid>.json` の `pid` に自前起動した生存プロセス（`sleep`）を指定すれば実セッションに触れず SESSIONS 行を作れる
- fixture の assistant 行の `usage` に `cache_read_input_tokens` を含めないと `session-status` fold の prefilter（`session-status.ts:106`）を通過せず `context` が null になる
- `ccmsg sidecar --sid <fixture sid> --run <id> --started-at <ms>` を起動すれば module なしでもセッションを live 化でき、relay catch-up と `last_user_input_at` fold を観測できる

## 検証の詳細

### 環境

- 作業コピー: v0.271.0（main `8026e0d2`）の jj workspace
- 隔離 daemon: `HOME` / `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` を一時ベース配下、`CCMSG_HTTP_BIND=127.0.0.1:18642`、`CCMSG_NETWORK_WATCH=off`、`CCMSG_CLAUDE_CONFIG_DIRS=<ベース>/fx/cfg`
- 実 `claude` は未起動。fixture config dir に生存 `sleep` 2 つを pid とした `sessions/<pid>.json` と手書き jsonl 2 本を配置:
  - A: 初回 turn が `claude-opus-5` / effort `high`、最終 turn が `claude-fable-5-2` / `low`。最終ユーザ prompt は約 3 時間前、その後ろに `task-notification` 行。`custom-title` は旧名 → 新名の順、`sessions/<pid>.json` の `name` は新名
  - B: `claude-opus-5` / `max`、約 5 時間前
- webui は `playwright-cli` headless で開き行 DOM（`.session-idle`、`.session-model`、`li` title の `last activity:`）を取得。daemon 側値は CLI `peers`（user role）で取得

### 観測

| 時点 | A の daemon 側 | A の行 | B の行 |
|---|---|---|---|
| 起動直後、何も開いていない | `connected_at` = 起動時刻、`last_activity_at` なし、`last_user_input_at` なし | 新名、経過時間なし、model なし | 名前あり、経過時間なし、model なし |
| CLI を A の sid で 1 回実行 | `last_activity_at` = 実行時刻 | 経過時間 10s、model なし | 同上 |
| A を開く（TL） | 同上 | `fable/low`（hover `model claude-fable-5-2 / effort low`） | model なし |
| B に移る | 同上 | model が消える | `opus/max` |
| daemon 再起動（sidecar なし） | `connected_at` = 再起動時刻、`last_activity_at` なし | 経過時間が消える | 開いたまま `opus/max` |
| A の sidecar 起動 | `last_activity_at` = 登録時刻、`last_user_input_at` = 最終ユーザ prompt 時刻（後続 `task-notification` ではない）、`input_readiness` = `no_terminal` | 経過時間 7s、model なし（live でも未 subscribe） | 同上 |
| daemon 再起動（sidecar あり） | sidecar が 3 秒で再登録、`last_activity_at` = 再登録時刻、`last_user_input_at` は元の値へ復帰 | 経過時間は再起動から起算 | 同上 |
| CLI を A の sid で再実行 | `last_activity_at` が 17 秒進行 | webui の `last activity:` は旧値のまま（push されない） | — |

- B は module も sidecar もないため、transcript にユーザ prompt があっても最後まで `last_user_input_at` が付かなかった
- 再起動中、webui は WebSocket 再接続を繰り返し（console に接続拒否 4 件 × 2 回）、再接続後に一覧を再取得した
- `say-read.json` / `permit-state.json` は隔離 state dir に最後まで作成されなかった（既読操作なしのため）

### 実 transcript のフィールド（読み取り専用、フィールド名と値形式のみ）

3 本（`~/.claude-personal/projects/` の更新日時降順 3 / 40 / 200 番目）:

| | 9.4 MB | 3.4 MB | 0.38 MB |
|---|---|---|---|
| CC 版 | 2.1.325 | 2.1.316 | 2.1.278 |
| assistant 行（effort あり / なし） | 638 / 0 | 271 / 1 | 1 / 0 |
| `custom-title` 行（異なる値） | 153 (1) | 14 (2) | 0 |
| `agent-name` 行 | 153 | 14 | 0 |
| `last-prompt` 行 | 153 | 56 | 2 |
| `api-request` 行 | 360 | 34 | 0 |
| `origin.kind: "human"` 行 | 36 | 19 | 0 |
| 最終行の type | system | queue-operation | cost-state |
| `readSessionLaunchContext` | 2.6ms、fable-5-2 / low | 0.5ms、fable-5-1 / low | 1.2ms、opus-5 / low |
| 全行読み込み＋parse | 17.7ms | 5.8ms | 0.7ms |

metadata 行の形式: `custom-title` = `{ type, customTitle, sessionId }`、`agent-name` = `{ type, agentName, sessionId }`、`last-prompt` = `{ type, lastPrompt?, leafUuid, sessionId }`、`mode` / `permission-mode` / `atis-latch` も同様に `sessionId` のみで `timestamp` なし。`api-request` = `{ type, sessionId, id, timestamp, version, querySource, params: { model, output_config: { effort }, thinking, max_tokens, betas, context_management }, ... }`（1 本で全 360 行が `querySource: "repl_main_thread"`）。

更新日時降順 40 本の `type: "user"` 行を判別フィールド組で集計:

| origin.kind | promptSource | isMeta | content | 行数 |
|---|---|---|---|---|
| (なし) | (なし) | (なし) | `tool_result` を含む配列 | 5498 |
| (なし) | (なし) | (なし) | 文字列 | 602 |
| human | typed | (なし) | 文字列 | 591 |
| peer | system | true | 文字列 | 456 |
| task-notification | system | (なし) | 文字列 | 302 |
| plugin | (なし) | true | 配列 / 文字列 | 95 / 2 |
| (なし) | (なし) | true | 文字列 / 配列 | 48 / 35 |
| human | queued | (なし) | 文字列 | 37 |
| (なし) | sdk | (なし) | 文字列 | 5 |
| human | sdk | (なし) | 文字列 / 配列 | 1 / 1 |
| (なし、`isCompactSummary: true`) | (なし) | (なし) | 文字列 | 1 |

2 行目の 602 行の内訳: 「Another Claude session sent a message:」始まりの peer 中継 509、`<bash-input>` 45、`<bash-stdout>` 45、`<local-command-stdout>` 1、`<command-name>` 1、その他 7。

### 未検証

- 実 Claude Code セッション（module 入り）での再起動挙動（fixture と CLI sidecar で代替観測、module の `transcript_push` による `last_activity_at` 上書きはコード読解のみ）
- module 付きセッションの facts（model/effort）が再起動後に揃うまでの時間
- say / permit 未読が再起動後にどう再集計されるかの実機観測（コード読解のみ）
- Session Search の `title` が rename 後に旧名を返すことの実機確認
