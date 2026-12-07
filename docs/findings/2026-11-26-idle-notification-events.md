# teammate の待機通知 (`idle_notification`) が現れる module イベントと文脈追記のタイミング

- Date: 2026-11-26
- 対象: Claude Code 2.1.332 (対話セッション、tmux 内)。teammate は in-process (`teammateMode: "in-process"`)。モック API へ送られたモデル名は `claude-opus-5-5`。ccmsg 本体は不使用 (観測専用 mod のみ)
- 動機: 統括セッションへ teammate の待機通知が届くたびに「やることはありません」応答が発生し TL のノイズとなっていた。kawaz 裁定 (2026-11-26) に基づき、待機通知到着時に限り ccmsg module から「新しく伝えることがなければ本文を `nothing_to_reply` の 1 語のみとする」指示を文脈へ追記する設計とする。実装前に (1) 待機通知が現れるイベント、(2) 他通知との識別可否、(3) 追記文が当該通知ターンの初回リクエストに間に合うか、を検証した
- 方法:
  - リポジトリ外の一時ディレクトリに隔離 config dir (`settings.json`: `{"env":{"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS":"1"},"teammateMode":"in-process","crossSessionInbound":"accept"}`、`.claude.json`: onboarding 済み・ダミー API キー承認・作業ディレクトリ trust)、空 git リポジトリ、ローカルモック Messages API、試験プラグイン (`idleprobe`) を配置。`env -i` 下で `ANTHROPIC_BASE_URL` をモック API に向け、専用ソケット tmux (`tmux -f /dev/null -S <sock>`) 内で `claude --plugin-dir <plugin> --debug --model claude-opus-5-5 --permission-mode default --allowedTools "Agent,SendMessage,Bash" --name "🤖ccmsg-verify-idle-notice"` を起動した
  - モック API シナリオ: main の最新 user 文が `SPAWNTM <name> <QUICK|MSG>` なら名前付き `Agent` (teammate 起動)、`SPAWNSUB <tag>` ならバックグラウンド subagent、`BGBASH <tag>` ならバックグラウンド Bash (`sleep 3; echo ...`)、`SENDTM <name> <語>` なら teammate への `SendMessage`、`SENDWAIT <name> <語> <秒>` なら `SendMessage` 後にフォアグラウンド `sleep <秒>` (main ターン実行中に待機通知を到達させる)。teammate は `QUICK` なら 1 文で `end_turn`、`MSG` なら `team-lead` へ `SendMessage` 後に `end_turn`。全リクエストの `messages` を記録した
  - 観測 mod: `*` hook で UI 以外の全イベントを記録し、`session.receive` / `session.append` / `prompt.submit` / `turn.start` / `agent.report` 等は全入力と `next` 結果も記録。環境変数で選択した追記口 (後述表) からマーカー (`MARK-<口>-<種別>-<連番>`) を追記し、モック API 受信リクエスト上の搭載位置を確認した
  - 別セッションからの文は `uds-send.py` で試験セッションの peer ソケットへ `<cross-session-message from="lab">` 封筒を送信した
  - 実行セッションは計 4 本: `r1` (観測のみ)、`r2` (全追記口同時有効)、`r3` (`turn.start` のみ)、`r4` (`session.append` 後のみ)。待機通知は計 18 回 (`r1` 4、`r2` 3、`r3` 5、`r4` 6)

## 結論

1. **待機通知は `session.receive`・`session.append`・`turn.start` に現れ、`prompt.submit` と `agent.report` には現れない** (18/18 回一致)。`classic.TeammateIdle` は teammate ターン終了時に発火するが main 到達前であり本文 (`result`) を持たない
2. **他通知と明確に識別できる**。`session.receive` 入力は `origin: { kind: "peer", teammate: "<名前>", isVerified: true }` で `text` が通知 JSON (`{"type":"idle_notification",...}`) そのもの (teammate の通常メッセージは同一 `origin` で `text` が本文)。バックグラウンドタスク・subagent 報告は `session.receive` を通らず `prompt.submit` (`origin.kind: "task-notification"`) を通る。別セッション文は `session.receive` を通るが `origin` に `teammate` がない (`{ kind: "peer" }`)。会話行 (`session.append`) では `door: "note"`・`origin: { kind: "engine" }` の `<teammate-message teammate_id="<名前>" ...>` 封筒内に出現する
3. **追記文が当該通知ターンの初回リクエストに確実に搭載されたのは、`note` 行の `session.append` hook で `next` 後に `$.session.append` した方式のみ** (`r4` 6/6、`r2` 3/3。main 待機中・ターン実行中・通常メッセージ同梱のいずれでも成功)。モデルからは同一 user message 内で通知封筒より前に `<system-reminder>\nNote from the <plugin> plugin, not from the user:\n<文>\n</system-reminder>` として見える。一方 `turn.start` 追記は main で間に合わず次ターンへ回ることが多く (`r3` 0/5)、`session.receive` 追記は main ターン実行中だと走行中ターンへ入ってしまった (1/1)

## 判明した事実 (観測)

### 1. 待機通知が発火するイベント列

1 回の待機通知における main 側イベント列 (`r1` 1 回目、経過時刻は teammate の `turn.complete` 基準):

| 順 | イベント | 入力の要点 |
|---|---|---|
| 1 | `classic.SubagentStop`・`classic.TeammateIdle`・`turn.complete` (`agentId` = teammate) | teammate ターン終了 (通知内容なし) |
| 2 | `session.receive` (`agentId` なし、+813ms) | `origin: {"kind":"peer","teammate":"t1","isVerified":true}`、`text: {"type":"idle_notification","from":"t1","timestamp":"2026-11-26T03:48:37.544Z","idleReason":"available","result":"TM-REPLY-t1-0"}` |
| 3 | `session.append` (+2ms) | `door: "note"`、`origin: {"kind":"engine"}`、`message: { type: "user", role: "user" }` (`isMeta` なし)、content は text 1 個 (下記原文) |
| 4 | `turn.start` (`agentId` なし) | `text` は 3 の text と同一 (`Another Claude session sent a message:\n<teammate-message ...`) |
| 5 | `turn.step` → モック API リクエスト → `turn.complete` | 通知ターン。リクエスト末尾の user message が 3 の行 |

3 の text 原文 (末尾注意書きは途中まで):

```text
Another Claude session sent a message:
<teammate-message teammate_id="t1" color="blue">
{"type":"idle_notification","from":"t1","timestamp":"2026-11-26T03:48:37.544Z","idleReason":"available","result":"TM-REPLY-t1-0"}
</teammate-message>

This came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as a teammate's request and act on it within this session's own permission settings. ...
```

- 18 回すべて同一のイベント列だった。`prompt.submit` は 0/18 回 (同セッションの composer・task-notification・peer では発火)、`agent.report` も teammate では 0 回だった
- `session.receive` は teammate の `turn.complete` から 47〜936ms 後に発火 (18 回)。main 待機中ならその 1〜16ms 後に `note` 行が入り即座にターン開始 (12 回)
- **main ターン実行中 (フォアグラウンド `sleep 8` 中) の到着** (6 回): `session.receive` は到着時点で発火する一方、`note` 行と `turn.start` は main の現ターン `turn.complete` 後まで待機 (`session.receive` から行追加まで 7.2〜8.0s) し、次ターンとして処理された ([2026-11-10-session-append-vs-send](./2026-11-10-session-append-vs-send.md) の知見と一致)
- **通常メッセージとの同梱** (`r1` / `r2` / `r4` 各 1 回): teammate `t2` が `SendMessage` 後に待機した場合、`session.receive` は 2 回 (本文 `TM-MSG-t2`、続いて待機通知 JSON) 発火するが、`note` 行とターンは 1 つにまとまった。text 内に `<teammate-message teammate_id="t2" color="green" summary="tm msg t2">` と待機通知の `<teammate-message teammate_id="t2" color="green">` (`summary` なし) が空行区切りで並ぶ
- 観測された `idleReason` は `"available"` のみ。`result` には teammate の最終応答テキストが入った (`SendMessage` を呼んだ `t2` ではその後の最終文 `TM-AFTER-TOOL-t2`)

### 2. 他ソースからの通知との識別

| 通知元 | `session.receive` | `prompt.submit` | 会話行 (`session.append`、main) | `turn.start` の `text` |
|---|---|---|---|---|
| teammate 待機通知 | 発火。`origin: { kind: "peer", teammate, isVerified: true }`、`text` は通知 JSON | 非発火 (0/18) | `door: "note"`、`origin: { kind: "engine" }`、`isMeta` なし。`Another Claude session sent a message:` + `<teammate-message teammate_id="<名前>" color="...">` + JSON + 注意書き | 行の text と同一 |
| teammate 通常メッセージ (`SendMessage` 宛 `team-lead`) | 発火。`origin` は同上、`text` は本文 | 非発火 | 同上 (封筒に `summary` 付き)。同時到着の待機通知と 1 行に統合 | 行の text と同一 |
| バックグラウンドタスク (Bash `run_in_background`) | 非発火 | 発火 (`origin: { kind: "task-notification" }`) | `door: "queue"` (`origin: engine`) 行および `door: "prompt"`・`origin: { kind: "task-notification" }` 行。モデルからは `<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]...<task-notification>...` | `<task-notification>` 本文 |
| バックグラウンド subagent 報告 | 非発火 | 発火 (`task-notification`、`<result>` に報告) | バックグラウンドタスクと同一 | 同上 |
| 別セッション文 (peer ソケット `<cross-session-message>`) | 発火。`origin: { kind: "peer" }` (`teammate` なし)、`text` は封筒 | 発火 (`origin: { kind: "peer" }`) | `door: "prompt"`、`origin: { kind: "peer" }`、`isMeta: true`。`Another Claude session sent a message:` + 封筒 + 注意書き | 封筒のみ (前置きなし) |

- バックグラウンド subagent 報告では加えて `agent.report` (`{ agentId, subagentType: "general-purpose", status: "completed", provider: { plugin: "engine", tier: "core" }, text: "SUB-REPLY-s1" }`) が発火し、続いて `task-notification` が `prompt.submit` を通過した (`r1` 2 回・`r2` 1 回)
- `run_in_background` なしの `Agent` 呼び出し (`r1` の `SPAWNFG`) でも起動通知が返って後続ターンに `task-notification` で報告が届いた (本構成ではフォアグラウンド化せず。`SubagentHandback` ツール未付与のため hand-back 形式は未観測)
- main の `door: "note"`・`origin.kind: "engine"` 行は全 4 セッションで teammate 配達 (待機通知・通常メッセージ) 以外に出現しなかった (同形式は agent 側 (`agentId` 付き) でもターン開始時の `Other agents active in this session ...` (`isMeta: true`) として出現)

### 3. 追記口ごとの反映位置と成功率

検証した追記口:

| 記号 | 追記口 | 方法 |
|---|---|---|
| `RA` | `session.receive` (main 宛) | `next` 前に `$.session.append` (`type: "user"`) |
| `RT` | `session.receive` | `next({ ...e, text: e.text + "\n" + 印 })` |
| `AW` | `session.append` (配達行) | `next` に渡す `message.content` 末尾へ text block 追加 |
| `AA` | `session.append` (配達行) | `next` 後に `$.session.append` (`type: "user"`) |
| `TA` | `turn.start` (main) | `next` 前に `$.session.append` を await |
| `PC` | `prompt.submit` | `next({ ...e, context: [...context, 印] })` |
| `RW` | `agent.report` | `next({ ...e, text: e.text + "\n" + 印 })` |

待機通知ターンの初回リクエストへの搭載結果 (マーカー初出リクエストで判定):

| 口 | main 待機中 | main ターン実行中到着 | 通常メッセージと同梱 | モデルからの見え方 |
|---|---|---|---|---|
| `AA` | `r2` 1/1、`r4` 3/3 | `r2` 1/1、`r4` 2/2 | `r2` 1/1、`r4` 1/1 | 同一 user message 内で通知封筒より前の text block (`<system-reminder>\nNote from the idleprobe plugin, not from the user:\n<印>\n</system-reminder>`) |
| `RA` | `r2` 1/1 | **0/1** (走行中 main ターンの次リクエスト — フォアグラウンド Bash の `tool_result` 直後 `role: "system"` — に入り通知ターンへ載らず) | `r2` 1/1 | `AA` と同じ (搭載回) |
| `TA` | `r2` 1/1、**`r3` 0/3** | `r2` 0/1、`r3` 0/2 | `r2` 1/1 | 非搭載回はすべて次ターン (次のユーザ prompt ターン) の初回リクエストへ繰越。搭載回は `AA` と同じ |
| `RT` | `r2` 1/1 | `r2` 1/1 | `r2` 1/1 | `<teammate-message teammate_id="t1" ...>` 封筒内の JSON 次行 (同梱時は最終封筒内) |
| `AW` | `r2` 1/1 | `r2` 1/1 | `r2` 1/1 | 封筒 + 注意書き text block の後ろに枠なし text block |
| `PC` | 非発火 | 同左 | 同左 | — |
| `RW` | 非発火 | 同左 | 同左 | — |

- **`AA` は計 9/9 回すべて成功**。`r4` (`AA` 単独) の全 6 回とも通知ターンの唯一リクエストに搭載された。`session.append` hook 完了後に `turn.start` が発火するため、ターン開始前に確実に積まれる
- **`TA` は main に対して不安定** (`r3` で待機通知 0/5、バックグラウンドタスク 1/1。`r2` で待機通知 2/3、バックグラウンドタスク 0/2、別セッション 0/1)。非搭載回はすべて次ターン初回リクエストへ繰り越された (`r2` 非搭載回でも `turn.start` 内 append は `turn.step` の 1ms 前に resolve していた。搭載回は 6ms 前)。agent ループでの `turn.start` 追記が確実に乗る挙動 ([2026-11-25-agy-tool-claude-code-probes](./2026-11-25-agy-tool-claude-code-probes.md) M20) とは異なる
- **`RA` は main の状態に左右される**。ターン実行中到着でも即時発火するため、走行中ターンの次リクエストへ吸われてしまう (`$.session.append` の仕様「A `user` row waits for the next request of its loop」どおり)
- **`RT`・`AW` は通知自体を改変する副作用がある**。`RT` は teammate 封筒内へ混入して teammate 発言のように見え、`AW` は transcript 通知行そのものを改変し TUI にユーザ prompt 行 `❯ MARK-AW-idle-3` として描画された。さらに `RT` / `AW` 有効時の `r2` では TUI 表示が `Teammate @t1 finished` から `› Message from @t1` へ変化した (`AA` 単独の `r4` では `Teammate @t1 finished` を維持)
- `PC` (`prompt.submit` の `context`) はバックグラウンドタスク・subagent 報告・別セッション文に有効で、当該ターン user message 先頭 block に `<system-reminder>\nprompt.submit hook additional context: <印>\n</system-reminder>` として搭載 (task 2/2、peer 1/1)
- `RW` (`agent.report` の `text`) は subagent 報告に有効で、`task-notification` の `<result>` 内次行へ搭載 (1/1)
- `$.session.append` で追記した行は transcript に `type: "attachment"`, `attachment.type: "plugin_note"` (`heldContent` 行と送信後の `content` / `sentAs: "beside"` 行の 2 行) として残り、TUI には描画されない。追記行は会話履歴に残り以降の全リクエストに搭載され続ける
- 自プラグインの `$.session.append` は自身の `session.append` hook を再帰呼び出ししない (debug log: `session.append: hooks 3 left out for re-entry (origin idleprobe#3)`)。`*` hook には `by: { plugin: "idleprobe" }` で現れる

## 型定義・既存コードからの確認

- Claude Code 2.1.332 型定義 (`.claude-plugin/types/claude-code/index.d.ts`。ccmsg リポジトリ同梱版は 2.1.322 で古い):
  - `SessionReceiveInput`: 「one inbound delivery, sanitized, before it is queued」。agent-team mailbox 経由の `origin` は `teammate` と `isVerified` を持ち、`next({ ...e, text })` で書き換え、`next` なしで `{ consumed }` を返すとキュー・transcript・モデルいずれにも届かない
  - `SessionAppendInput`: `door` は `prompt` / `command` / `response` / `tool-result` / `tool-message` / `delivery` / `attachment` / `hook-context` / `note` / `compaction` / `notice` / `queue` の閉集合で matcher キーとなる。`message.content` の text block は書き換え可能だが戻り値の差し替えは不可
  - `SessionAppendArgs.message` (`$.session.append`): 「A `user` row waits for the next request of its loop (on an idle main, the next turn that calls the model)」「It goes out as a reminder under a line naming the plugin」「Anywhere else it is fenced in the user turn」— 観測と一致
  - `PromptOrigin` の `unclassified`: 「An idle notice or a delivery receipt the engine queued isMeta with no stamp is one too」(本検証の待機通知は `prompt.submit` 非通過のため未観測)
  - `agent.report`: 「one report of an agent, before it reaches the loop that waits for it」(teammate 待機通知は非通過)
- ccmsg module (`hooks/bus.ts`) は現在 `session.receive` 未登録、`session.append` は transcript-push が単一登録で使用中 (`bus.ts` は 1 イベント 1 登録)
- 待機通知 JSON 形式 (`<teammate-message>` 内の `{"type":"idle_notification",...}`) は [2026-07-17-transcript-teams-context-shapes](./2026-07-17-transcript-teams-context-shapes.md) と一致。待機通知による main 起床は [2026-11-10-session-append-vs-send](./2026-11-10-session-append-vs-send.md) に記録あり

## 実装方針の所見

### 有望案: `session.append` の `note` 行で `next` 後に `$.session.append` (`AA`)

- 利点
  - main の状態 (待機中 / ターン実行中) や同梱有無を問わず 9/9 回で通知ターン初回リクエストに搭載された唯一の手法
  - 通知行・封筒・TUI 表示・transcript 通知行を一切改変せず、plugin note として明確に分離される
  - ccmsg はすでに `session.append` を hook しており、`bus.ts` へ concern を 1 つ追加するだけで収まる
- 識別方式の選択肢
  - 行内容のみで判定: `agentId` なし、`door === "note"`、`origin.kind === "engine"`、text 内 `<teammate-message ...>` 中身が `{"type":"idle_notification",...}` JSON
  - `session.receive` との併用: `session.receive` の構造化 `origin.teammate` と生 JSON `text` を保持しておき、後続 `note` 行と照合する (エンジン封筒文面への依存を避けられるが、`session.receive` 登録と数秒以上の状態保持が必要)
- 留意点
  - 追記文は通知封筒より **前** に配置されるため、後続通知を指す文面設計が必要
  - 通常メッセージと待機通知が 1 行に同梱されるケースがある (3/3 回)。行内全ブロックが待機通知の場合に限定しないと、返答が必要な通常メッセージにも `nothing_to_reply` 指示が付いてしまう
  - 行内容判定はエンジン封筒形式 (`<teammate-message>`) に依存するためバージョン変化に注意が必要
  - 追記行は会話履歴へ蓄積し後続リクエストごとに再送される
  - 自プラグインの `$.session.append` は re-entry 抑止で自身の `session.append` hook を通らないため transcript-push hook を経由しない (JSONL には `plugin_note` 行として記録、webui 描画は未確認)

### 不採用とすべき口

- `turn.start` で append (`TA`): main で間に合わず次ユーザターンへ漏れるリスクが高い (`r3` 0/5)
- `session.receive` で append (`RA`): main ターン実行中到着時に走行中ターンへ混入する
- `session.receive` の `text` 書き換え (`RT`): teammate 封筒内に入り teammate の発言と誤認される
- `session.append` の `content` 書き換え (`AW`): TUI 表示や transcript 通知行が変質する (webui の `parsePeerRelay` 等への影響リスクあり)
- `prompt.submit` の `context` (`PC`) / `agent.report` の `text` (`RW`): 待機通知が通過しない

### 類似ノイズの発生源

- バックグラウンドタスク通知・subagent 報告は `prompt.submit` (`origin.kind: "task-notification"`) を通るため `context` 追記 (`guidance.ts` と同一イベント) が使える。また `session.append` (`door: "prompt"`, `origin.kind: "task-notification"`) で `next` 後 append しても当該ターンに搭載された (`r4` 2/2)
- 別セッション文 (`<cross-session-message>`) は `prompt.submit` (`origin.kind: "peer"`) を通るが、通常返答を要するためノイズ対象に含めるかは別途判断が必要

## 検証環境の制約

- モデル応答はモックの固定文であり、実モデルが追記文に従って `nothing_to_reply` 1 語で応答するかは未検証
- 搭載形式はモック API (非 first-party) 向けリクエストでの観測かつ `claude-opus-5-5` のみ
- teammate は in-process のみ (split pane 構成では型定義上 leader 側 `isVerified: false` となる見込みだが未観測)

## 未確認事項

- split pane teammate の待機通知 (`session.receive` の `origin`・行形式)
- 複数 teammate の待機通知が 1 行に同梱されるケース
- `idleReason` が `"available"` 以外 (失敗・中断) の待機通知
- 待機通知が `prompt.submit` (`origin.kind: "unclassified"`) を通過する条件の有無
- main の `turn.start` append が間に合う回と間に合わない回の分岐条件
- 実モデルでの応答挙動、webui TL での `plugin_note` 行の表示、および compaction 後の扱い
