# DR-0053: SESSIONS 行の値は daemon がセッションを認知した時点で transcript 通読により補完し、live 値と同じフィールドへ流す

- Status: Accepted (2026-11-16、kawaz 指示) — ✅ 実装済み (`packages/daemon/src/transcript-facts.ts` の `readTranscriptFacts`、daemon の `queueTranscriptFacts` / `takeTranscriptFacts`、活動の op の一覧 `ACTIVITY_OPS`、live の行の fold `session-activity.ts` の `sessionActivityFold`、会話の行の判定 protocol の `conversationRowTime`、`last_activity_at` の push を待たせる `PEERS_ACTIVITY_PUSH_MS`、`PeerInfo.model` / `.effort`、webui の `resolveModelEffort` の peers の候補)
- Date: 2026-11-16

## Context

サイドバー SESSIONS の各行は、経過時間 (`last_activity_at`)・model/effort・ソート用最終プロンプト時刻 (`last_user_input_at`)・セッション名・say (🔔) と許可依頼 (🔐) の未読数を表示する。kawaz の指摘 (2026-11-16):

> 一度でもリストしないと、モデル表示されないようだが？ 各セッションのアイドル時間?もおそらくdaemonの再起動タイミングにリセットされてしまっている。

> daemon再起動した時（または最初にclaude agents --jsonした時）に知らないセッションが登場したらその時点で、以下の情報はもう読み込み接続中のwebuiにpush配信する

対象はアイドル時間 (最終 timestamp 行から)、最終時点の model/effort、最終プロンプト時刻 (Claude Code 本体通知を除く)、最終 rename 名、永続化済みの say / permit 既読。さらに次の裁定が出た:

- ユーザプロンプトと本体通知の判別は既存の判定関数をそのまま流用する
- 読み込みは直列の愚直実装でよい (セッション数は 20 本強。1 本ずつ await し読めたものから push。並行化も末尾読み最適化も不要)

調査結果 ([findings 2026-11-16-session-row-facts-sources](../findings/2026-11-16-session-row-facts-sources.md)) の要点:

- `last_activity_at` は daemon メモリのみで、session role の全リクエスト完了時に現在時刻で上書きしていた。そのため daemon 再起動で消失しサイドカー名乗り直し時刻になってしまい、単独変化では `ev:"peers"` も push していなかった
- 行の model/effort は開いている間の `session_status` 購読 → gateway prompt cache 窓 → ブックマーク凍結値の順に取っており、未閲覧行や別セッションへ移った行に表示されなかった。daemon は `SessionFacts.model` / `.effort` を持つが `ev:"peers"` に載せていなかった
- `last_user_input_at` は module run 接続中の fold 値のみで、module 非搭載セッションには無かった
- 名前 (`sessions/<pid>.json` の `name`) と say / permit の既読ファイルは既に再起動を跨いで機能していた

## 目的

SESSIONS 行の値 (経過時間・model/effort・最終プロンプト時刻・名前・未読数) を、「webui で開いたか」「daemon 起動時刻」「module 有無」に左右されず、transcript と daemon 永続状態の正しい値にする。

増やしたくないのは場面別の供給元乱立である。追加する供給元は「transcript 通読値」の 1 本に留め、既存 live 値と同一フィールド (`PeerInfo` の `last_activity_at` / `last_user_input_at` / `model` / `effort`) へ合流させる。

## Decision

```mermaid
flowchart LR
  REG["registerSession / resolvePendingTranscripts / transcript_push"] -->|"未読のみ積む"| Q["直列キュー (createSerial)"]
  Q -->|"1本ずつ await"| R["readTranscriptFacts (全行パース)"]
  R -->|"last_activity_at / model / effort / last_user_input_at"| E["SessionEntry.fromTranscript"]
  LIVE["live 値 (ACTIVITY_OPS / SessionFacts / fold)"] --> M["PeerInfo 合成 (§4 優先規則)"]
  E --> M
  M -->|"通常フィールド変化・通読完了: 即時"| P["ev:peers → 全 webui"]
  M -->|"last_activity_at のみ変化: 5秒まとめ"| P
```

### 1. 読む契機

daemon が未読の sid を知り `transcript_path` が確定した時点で 1 回、先頭から末尾まで通読する。

- 初回 `agents` poll・後から出現したセッション・`hello` 登録のいずれも `registerSession` を通るため、ここで通読をキューへ積む
- 登録時点で transcript 場所が未確定だったセッションは、`agents` poll ごとの再探索 (`resolvePendingTranscripts`) または transcript 付き `hello` (`registerSession`) で確定した時に積む
- 重複読込防止のため、積込済み・読込済み状態を `SessionEntry.fromTranscript` に記録する (`forgetSession` 後に再登場した場合は新エントリとして再度読む)
- 宣言パスにファイルがまだ存在しない (初回プロンプト前) 場合は「読込済み」にせず未積込状態へ戻す。タイマーは足さず、既存の `resolvePendingTranscripts`・次回 `hello`・`transcript_push` で積み直す (通常状態のためログ出力しない)
- 読込完了時に積込時のパスと現在の `transcript_path` を照合し、途中で別ファイルへ変わっていれば破棄して新パスで積み直す (完了後の `relayRetarget` では live 値が引き継ぐため読み直さない)

### 2. 読み方

- `createSerial` の直列キューで登録順に 1 本ずつ await して全行を読む (並行化しない)
- 1 本完了するごとに該当セッションへ反映し、§5 の待機を挟まず即座に `ev:"peers"` を全 webui へ push する
- ファイルは存在するが読込失敗 (権限不足等) の場合は値なしで「読込済み」確定とし、`daemon.log` に 1 行 (`transcript facts <sid>: <file> not read: <理由>`) を残して再試行しない
- JSON エスケープ差による取りこぼしを避けるため部分文字列フィルタはせず全行を JSON パースする (20 本強の初回 1 回のため負荷は問題にならない)
- 不正行 (非 JSON、`timestamp` 非文字列) はスキップして読める行から抽出し、スキップ発生時のみ `daemon.log` に 1 行記録する (`transcript facts <sid>: <N> lines of <file> did not read; the rest were read`)。末尾改行の無い書き込み途中行は読まない
- daemon 終了時は待機中キューを破棄し、実行中の 1 本のみ完了を待ってファイルハンドルを確実に閉じる

### 3. 1 回の通読で取る値と `last_activity_at` の活動定義

`readTranscriptFacts` が 1 回の走査で 3 つの値を抽出する:

- **最後の活動時刻**: `timestamp` を持つ会話の行の最大値。会話の行かどうかは protocol の `conversationRowTime` で判定し、webui の TL 末尾の最終ターンからの経過時間 ([DR-0054](./DR-0054-timeline-day-bands.md) §4) と同じ規則にする (queue の出し入れの記録 `type: "queue-operation"`、transcript だけに記録された行 `queueTranscriptOnly: true`、SessionStart の hook の記録 `attachment.hookEvent: "SessionStart"` を除き、見分ける欄が読めない行は会話の行として扱う)。再起動 (人の再起動・resume、[DR-0079](./DR-0079-auto-restart-stale-sessions.md) の prompt 無しの resume) で書かれる行で経過時間が再起動からの時間にならないようにする (kawaz 2026-12-11「再起動からの時間なんて全く興味ないです」)。末尾には `timestamp` 無しの metadata 行 (`custom-title`、`agent-name`、`last-prompt`、`cost-state` 等) が並ぶことが多く、また resume / fork で古い turn が後ろに入ることもあるため「最終行」ではなく「`timestamp` 最大値」を採る
- **最終時点の model / effort**: sidechain でも `<synthetic>` でもない最後の `type: "assistant"` 行から、Session Search と共通の `launchContextFromRow` で `message.model` と行直下 `effort` の組を取る (`effort` 無し行に前行の `effort` を混ぜない)
- **最終プロンプト時刻**: live fold と同一関数 (`session-user-input.ts` の `userInputAtOfLine` / `classifyUserInputRow`) でユーザ入力と判定された行の `timestamp` 最大値 (task-notification・peer 中継・`tool_result` を除外)。ツールの実行中にユーザが入力したプロンプトの `queued_command` の attachment の行 (`origin.kind:"human"`) は、Timeline がユーザの吹き出しとして表示する判定 (protocol の `queuedPersonPrompt`) と同じ判定で含め、行の `timestamp` (キューへの投入の時刻) を使う

`last_activity_at` の供給元は次の 5 つとし、現在値より新しい場合のみ更新する (別端末の時計進み等による逆行を防ぐ):

- **通読値**: 上の最後の活動時刻
- **live の transcript の行**: module のあるセッションで、`transcript_push` を受けて daemon が読み進めた main thread の行 (DR-0045 §5 の fold、`session-activity.ts`) を、通読と同じ `conversationRowTime` で判定し、会話の行の `timestamp` を採る。push の時刻ではなく行の時刻を使うのは、再起動の時に module が SessionStart の hook の記録や queue の行も push するため (実測 2026-12-11、event samples の `session.append:hook-context` に `origin.event: "SessionStart"` の行、`session.append:queue` に task-notification の行)。セッションが live になった時の先頭からの読み直し (catch-up) の行は採らず、それまでの値は通読値に任せる (§1 の通読が終わるまで活動を未確定とする判定、DR-0077 §8 を保つため)
- **人の入力の push**: `transcript_push` の main thread の行のうち人の入力 (protocol の `pushedPersonInput`: door が `prompt`、または tool の実行中に入って `queued_command` になった `delivery` で、`origin.kind` が `composer`。端末で打った入力と、webui が composer に入れた入力 (DR-0035) はどちらも `composer`。実測は [findings 2026-10-28-session-append-vs-jsonl](../findings/2026-10-28-session-append-vs-jsonl.md) §5 と event samples。jsonl の側の `origin.kind: "human"` とは別の値) は、push の時刻を採る。module は Claude Code がその入力を会話に入れた時点で push するので、push の時刻はその入力が会話を動かした時刻であり (行の時刻との差は push の遅れの分)、relay が行を読めない場合 (ファイルが無い・読めない、行の書き込みが relay の待ち `RELAY_WAIT_MS` を越える、catch-up の途中) にも取りこぼさない
  - relay が既に読んだ uuid の push (同じ入力の再配信) は動かさない
  - tool の実行中に打った入力 (`delivery`) は、行の時刻が Enter の時刻で、push は tool が終わって会話に入った時刻になり、tool が長いと大きく離れる (実測で約 90 秒、[findings 2026-10-06-composer-fill-and-asuser-submit-2.1.290](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md))。push の時刻を採る (統括の判断 2026-12-11)。その時刻には tool の結果の行が書かれて会話が動いており、最後に会話が動いた時刻として正しいため。Enter の時刻を採ると、tool が終わって model が動き出した直後のセッションを、入力から時間が経ったものとして扱うことになる
  - 人の入力でない push (`response`・`tool-result`・`queue`・`hook-context`、peer・task-notification・coordinator・engine の `prompt` / `delivery` 等) は push の時刻を採らず、行を読んだ時の行の時刻でだけ動く。`/compact` の後に残した assistant の行が同じ uuid の `response` として再び push される (jsonl に新しい行は無い、同 findings §1・§4) が、これで動かない
  - module は push の行に `origin` (`{ kind }`、`session.append` の origin の種類) を付ける (protocol 2.48)。2.48 より前の module の push は `origin` を持たないので人の入力と分からず、行を読めた時だけ動く
  - module は push を溜めて送り直さない (pipe が無い・答えが無い push は捨て、その行は次の push の時に jsonl から読む。`hooks/transcript-push.ts`、DR-0071 Q6)。daemon が居ない間の人の入力は push の時刻を残さず、daemon がセッションを知った時の通読の値 (行の時刻) になる
- **agent の行の push**: `transcript_push` のうち subagent・teammate の行 (`agent_id` あり、door が `queue` でないもの) は、そのファイルを読まないので push の時刻を採る
- **活動として数える op (`ACTIVITY_OPS`)**: `send_message`、`notify`、`peer_list`、`session_tool`、`agy_run`、`agy_status`、`agy_abort`、`permit_request`、`comment_reply` (完了の時刻を採る)
- **活動とみなさない op**: `hello` (接続のみ)、`sidecar_hello` (daemon 再起動時の再名乗りで経過時間がリセットされるのを防ぐ)、`sidecar_reply` (daemon 起点の応答)、`session_facts` (webui の上書き操作でも飛ぶため。turn は live の transcript の行で数える)、読み取り専用 op (`ping`、`peers`、`read` 等)
- ホワイトリスト形式にすることで、将来の新規 op 追加時に意図せず経過時間が動くのを防ぐ

### 4. 値の置き場と live 値との優先順位

| 値 | フィールド | daemon 内の優先順位 |
|---|---|---|
| 最終活動時刻 | `last_activity_at` | 通読値と現在値のうち新しい方 |
| 最終プロンプト時刻 | `last_user_input_at` | live fold の値があれば優先、無ければ通読値 |
| model / effort | `PeerInfo.model` / `.effort` (追加) | module facts に `model` があれば facts の組、無ければ通読の組 (異供給元の混在禁止) |
| 名前 | `name` | 変更なし (`agents` 行の `name` が起動直後から埋まる) |
| 未読数 | `ev:"say_unread"` / `ev:"permit_state"` | 変更なし (既読ファイル永続化済み。非 live 未閲覧分は §7 で対象外) |

- `PeerInfo` の新フィールド名は `SessionFacts` / `ModelEffortSource` と揃え `model` / `effort` とする。値は生文字列とし、短縮表示変換は webui (`formatSessionModelEffort`) が担う
- module facts 変化時も比較キーに `model` / `effort` が入るため変更時のみ `ev:"peers"` が push される
- webui の `resolveModelEffort` (`sessionRowModelEffort`) は Status タブ・状態行と同じ `requestValueInForce` ([DR-0041](./DR-0041-request-model-effort-override.md) §5) に従い、単発上書き → 通し上書き → セッション自身値の順に解決する。セッション自身値は `session_status` 購読の `engine` → `peers` 行の `model`/`effort` → gateway 直近リクエスト → ブックマーク凍結値の順で、最初に `model` を持つ組を使う。これにより未閲覧行でも表示される

### 5. `last_activity_at` 単独変化の push 制御

`ev:"peers"` は全セッション一覧を全 webui へ送るため、稼働中セッションの `last_activity_at` 更新ごとに即時送信すると過剰になる。そこで比較キーを 2 層に分ける:

- 他フィールド (名前・場所・readiness・`last_user_input_at`・`model`/`effort` 等) が変化した時と、通読完了時 (§2) は即時 push する (待機中の `last_activity_at` も同時に届く)
- `last_activity_at` のみ変化した場合は、初回変化から `PEERS_ACTIVITY_PUSH_MS` (5 秒) 後に 1 回まとめて push する。5 秒は SESSIONS 行の経過時間再描画間隔 (10 秒) の半分であり、表示遅延は最大 1 周期に収まる
- タイマーは活動イベント時のみ張り、定期ポーリングはしない (daemon 停止時に解除)。`peers` op への応答は常に最新値を返す

### 6. protocol

`PeerInfo` への `model` / `effort` 追加は webui 向け拡張であり hooks bundle (`hooks/register.bundle.js`) は不変のため、DR-0002 §4 に従い `PROTOCOL_VERSION` は変更しない。新規 op / event も追加しない。

### 7. 責務外

- Session Search が rename 後に旧名を返しうる問題 (findings 4 節) は行表示 (`agents` 由来) に影響しないため対象外
- transcript の `api-request` 行 (`params.model` 等) は読まず、assistant 行の組で代替する
- webui 行のレイアウトは変えない (`last_user_input_at` はソート専用)
- module 非搭載かつ未閲覧セッションの say / permit 未読は本通読では数えない (必要になれば既存 `sayScan` / `permitScan` を同じ走査へ流せる設計余地がある)

### 8. 実装詳細

- 契機配置は `registerSession` 末尾、`resolvePendingTranscripts`、`transcript_push` 受け口の 3 か所 (`queueTranscriptFacts` が重複抑止を保証)
- 読込値は `SessionEntry.fromTranscript` に置き、`peers` 応答組立時に live 値と §4 優先順で統合する
- 従来 `last_activity_at` が比較キーから除外されていたのは、`hello` 自体が値を動かして再送抑止が壊れる問題と高頻度 push 問題のためだった (`peersCompareKey` コメント、issue `2026-07-12-peers-live-update-protocol`)。前者は `hello` の活動除外、後者は `peersActivityKey` と 5 秒まとめ (`afterActivityWindow` 注入でテスト決定論化) で解決する
- 時刻比較は活動時刻が `Date.parse` の瞬間比較、`last_user_input_at` は fold と一致させるため文字列比較とする

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 末尾 64〜256 KiB のみ読む (`readSessionLaunchContext` 方式) | kawaz 裁定で不要。最終プロンプトは会話中盤にあり末尾窓に入らないことが多い。全体通読でも実測 2.8〜3.4 MB が 12〜21 ms、最大 218 MB で 0.65 s (2026-11-16 実測) と十分高速 |
| 並行読み込み | kawaz 裁定 (1 本ずつ await)。20 本強なら直列で数百 ms に収まり、起動直後の I/O スパイクを避けつつ読めた順に即 push できる |
| webui がセッションを開いた時に読む | 「開いたか」に依存しない値にする目的に反する |
| `last_activity_at` 変化のたびに即時 push | 稼働中セッションが毎秒複数回全一覧を全タブへ配信してしまう (§5) |
| 定期ポーリングまたは定期 push | 定期タイマーが増える。活動起点の 5 秒まとめで十分 |
| 活動除外リスト (ブラックリスト) | 新規 op の入れ忘れで経過時間が誤更新される。ホワイトリストなら安全側に倒れる |

## Consequences

- module 非搭載セッションの `last_activity_at` は初回通読値から動かず、`ccmsg notify` 等の活動 op が来た時のみ更新される (DR-0039 §7 の `no_module` 方針どおり)
- `last_user_input_at` は run 離脱で fold が閉じると初回通読値へ戻るため一時的に古くなりうる
- daemon 起動直後に受け持ち全セッションを通読する (1 MB あたり 3〜7 ms、20 本で数百 ms、200 MB 級があると 1 秒弱)。`scanTranscriptLines` が 4 MiB ごとに event loop へ譲る (DR-0029)
- module 搭載セッションでは facts の `model` 到着時に facts 組へ切り替わるが、初回 `turn.step` まで `effort` が無い場合がある
- `last_activity_at` の push 反映は最大 5 秒遅延する (`peers` 取得時は即時値)

## 関連

- [findings 2026-11-16-session-row-facts-sources](../findings/2026-11-16-session-row-facts-sources.md) — 各値の供給元、daemon の再起動での振る舞い、transcript の field
- [DR-0020](./DR-0020-session-status-tab.md) — session status (§2.1 (a): 全セッションの購読は高すぎるので、行に要る値は全体へ配る field で持つ)
- [DR-0021](./DR-0021-session-search.md) — Session Search (resume の model/effort の読み方 `readSessionLaunchContext`)
- [DR-0034](./DR-0034-peer-socket-injection.md) §5 — セッションの登録は harness の登録簿から導出する
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — module の無いセッションは no_module の 1 状態
- [DR-0040](./DR-0040-permit-request-tool.md) §4 — 許可依頼の既読 (`permit-state.json`)
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §5 / §7 — transcript の push と fold、say の既読 (`say-read.json`)、live でないセッションの一回読み
- [DR-0046](./DR-0046-module-op-over-http.md) — module の依頼は依頼ごとに hello する
- [DR-0047](./DR-0047-session-rename-via-command-run.md) — 名前は agents の行の `name` が追従する
- [DR-0002](./DR-0002-daemon-supervision.md) §4 — protocol の版
