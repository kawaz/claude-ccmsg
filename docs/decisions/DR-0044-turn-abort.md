# DR-0044: webui から走行中セッションの main loop の turn を中断する (`turn_abort`)

- Status: Accepted (2026-10-28、kawaz 裁定) — ✅ 実装済み (protocol の op `turn_abort` と ErrorCode `no_module` / `no_turn` / `abort_failed`、サイドカーの依頼 `turn.abort`、daemon の `abortTurn`、module の関心 `turn-abort`、webui の `TurnResponding` の `中断` ボタン)。実機の確認は [findings 2026-10-28-turn-abort-verify](../findings/2026-10-28-turn-abort-verify.md)
- Date: 2026-10-28

## Context

端末 (TUI) では Esc で実行中の turn を止められるが、webui 閲覧中 (スマホ等から端末を触れない状況) には長い応答や tool 連鎖を止める手段が無い。既存の手段は Status タブの終了・再起動 ([DR-0028](./DR-0028-session-kill.md)) のみだが、プロセスごと終了するため turn 中断だけには過大であり、background プロセスや teammate まで止まってしまう。

kawaz 提案 (2026-10-28): TL の「応答中…12s」の横にボタンを置き、押すと走行中の turn を中断する (TUI の Esc 相当)。ボタンはアイコン (×) ではなく文字ラベル `中断` とする (kawaz 2026-10-28 追加)。

### 既存仕様・実測の前提

- mods の `$.turn.abort({ turnId })` は main loop の実行中 turn を中断マーカー無しで停止する。型定義には「its running tools stopped」とあるが、実機 (2.1.312) では実行中の Bash は終了せず background shell へ移行した (§3)。`turnId` は main loop の `turn.start` が渡した id で、現在実行中の turn でなければ両 id を示して reject する (`.claude-plugin/types/claude-code/index.d.ts`、reference の `claude-mods/dollar-api`)
- ユーザが Esc で中断した turn の `turn.complete` は `reason: 'aborted'` で発火する (reference の `claude-mods/dollar-api` `process` 節の実測)。`$.turn.abort` でも同様に `reason: 'aborted'`、`isAborted: true` となった (findings)
- `turn.start` / `turn.complete` は subagent・teammate の turn でも発火し、main loop のイベントは `e.agentId` を持たない (reference の `claude-mods/events`)
- TL の「応答中」表示は module の facts の `turn` (main の `turn.start` / `turn.complete`、[DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) から導出される (`session-status-view.ts` の `respondingSince`)。module の無いセッションには表示されない
- daemon → module の依頼はサイドカー経路 (DR-0035 §3) を使う。[DR-0041](./DR-0041-request-model-effort-override.md) §3 の `request.override` が同じ形の前例 (op ごとの args/result スキーマ、生存中の全 run へ同時送信) である
- 遅い op は 1 応答の相関 RPC で返し、同一接続の他リクエストをブロックしない ([DR-0029](./DR-0029-async-io-principle.md) 追補)。`session_kill` や `claude_update` ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §6) も同じ形を採る

## Decision

### 1. 経路

```mermaid
sequenceDiagram
  participant W as "webui (user role)"
  participant D as "daemon"
  participant M as "hooks module (全生存 run)"
  participant E as "Claude Code Engine"
  W->>D: "op: turn_abort { session_id }"
  D->>M: "sidecar依頼: turn.abort {}"
  M->>E: "$.turn.abort({ turnId })"
  E-->>M: "resolve / reject"
  M-->>D: "aborted / no_turn / refused"
  D-->>W: "{ ok: true } or error"
  E-->>M: "turn.complete (reason: aborted)"
  M->>D: "session_facts (turn: idle)"
  D->>W: "facts 更新 (応答中表示が消える)"
```

webui (user role) → daemon の op `turn_abort { session_id }` → 対象セッションの生存中の全 run の module へサイドカー依頼 `turn.abort` (args `{}`) → module が保持している main loop の `turnId` で `$.turn.abort({ turnId })` を呼ぶ。

- module の関心 `turn-abort` は、main loop の `turn.start` (`e.agentId` なし) の `turnId` を記憶し、main loop の `turn.complete` で破棄する。subagent・teammate の turnId は記憶しない
- 依頼の結果は 3 種: `aborted` (`$.turn.abort` が resolve)、`no_turn` (記憶中の turn なし、`$.turn.abort` は呼ばない)、`refused` (`$.turn.abort` が reject、文言を `message` に格納)
- 生存中の全 run へ同時に送信する (`request.override` と同様)。同一 sid に 2 プロセスが存在し両方 turn を実行していれば両方止まる。ユーザの意図は「このセッションの turn を止める」であり、run を個別に選ぶ手段は持たない
- 新しい通信経路は作らず、既存のサイドカー依頼に op を 1 つ追加するだけとする

### 2. op `turn_abort` (user role)

- request: `{ op: "turn_abort", session_id }`
- response: `{ ok: true }` (いずれかの run の module が `aborted` を返した)
- error:
  - `bad_request`: user role でない。session role のエージェントが自身や他セッションの turn を中断できないようにする (DR-0028 の `session_kill` と同方針)
  - `invalid_args`: `session_id` が無い、または空
  - `session_not_found`: 該当 sid の生存 run が無く稼働中セッションにも数えられていない、または `/clear`・`/resume` で別 sid へ移行済み
  - `no_module`: セッションは稼働中だが生存 run (サイドカー) が無い。module 非搭載セッション向けに CLI・端末への Esc 送鍵・signal 等の別経路は作らない ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §7)
  - `abort_failed`: `aborted` が 1 つも無く、いずれかの module が `refused` を返した (msg に module 文言)、または期限内に応答が無い・op 形式で読めなかった (中断できたか不明と msg に明記)。旧 plugin の module は `turn.abort` を解釈できず無応答となるため後者になる
  - `no_turn`: 応答した全 module が `no_turn` だった (押下時点で turn 終了済み)
- 期限は `TURN_ABORT_DEADLINE_MS` = 5 秒 (書き込み + module 応答 1 回。応答は `POST /op` で数 ms ([DR-0046](./DR-0046-module-op-over-http.md))、`request.override` と同値)
- module 応答を待つ遅い op のため 1 応答の相関 RPC とし、同一接続の他リクエストを待たせない (DR-0029 追補)
- `daemon.log` に 1 行記録する: `turn_abort: session_id=<sid> result=<aborted|error code> tries=[<id> <socket> <run の結果>, ...]`

### 3. 中断の痕跡

- `$.turn.abort` は中断マーカーを残さない。transcript にユーザ中断行は書かれず、model は次回リクエストで中断された事実を知らない (続きを求める場合はユーザがプロンプトで伝える)。応答途中で止めた場合、そこまでのテキストが `stop_reason` なしの assistant 行として transcript に残る
- tool 実行中に中断すると、実行中だった Bash は kill されず background shell に移り、`tool_result` は「Command running in background with ID: …」となる (TUI には「1 shell still running」表示)。TUI の Esc は Bash を kill して `[Request interrupted by user for tool use]` を残すため、挙動が異なる (findings の比較)。移行した shell は他の background shell と同様にユーザまたは model が停止する
- `turn.complete` が `reason: 'aborted'` で発火して facts の `turn` が `idle` に戻り、webui の応答中表示が消える
- 中断の履歴は daemon にも webui にも永続化しない。押下したタブにのみ「中断しました」を短時間表示し、他タブや再読み込みには残さない

### 4. webui

- ボタンはアイコンにせず文字ラベル `中断` とし、TL 末尾の「応答中…12s」行のすぐ横に配置する。表示条件はその行が出ている間 (module が main turn 実行中を報告している間) のみ。accessible name は `中断`、hover 説明は「応答を中断」
- クリック時に確認ダイアログ (`window.confirm`、「応答を中断しますか?」) を出し、OK 時のみリクエストを送ってボタンを disabled にする。会話自体は継続する操作だが、誤押下で turn のコンテキストを無駄にするため確認を挟む (kawaz 2026-11-30「間違えて押しちゃってコンテキスト無駄にしちゃうことがあるので alert とかで確認入れる様にして」)
- 応答後の表示:
  - `ok`: 応答中行の位置に「中断しました」を 4 秒表示する。応答中行自体は `turn.complete` による facts 更新で `中断` ボタンごと消える
  - error: code ごとの短いメッセージを応答中行の位置に出し、次の `中断` 押下または別セッション遷移まで残す (`no_turn`: 「中断する応答がありませんでした (既に終わっていた)」、`no_module`: 「このセッションには hooks module が無いので中断できません」、`session_not_found`: 「セッションが見つかりません」、`abort_failed` その他: msg を添える)
- 対象セッションの view を離れると結果表示は消える (保存しない)
- module の無いセッションには応答中行が出ないため `中断` ボタンも表示されない。`no_module` メッセージが出るのは facts の responding が残ったまま run が消えた場合などに限られる

### 5. 対象外

- subagent・teammate の turn。`$.turn.abort` は main loop 専用であり subagent の turnId を受け付けない。main turn 中断時にその turn 内で実行中の前景 Agent や background の subagent・teammate がどうなるかは未確認 (Bash は §3 のとおり background へ移行)
- 中断後に自動でプロンプト（「中断しました」等）を送信すること。後続行動はユーザが決める

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 端末へ Esc を送鍵する (hyoui の `input`、tmux `send-keys`) | hyoui 外起動セッションには端末が無い。ダイアログ表示中だと Esc がダイアログ閉じになり結果も daemon が検証できない。module 非搭載用の別経路も増える (DR-0039 §7) |
| Status タブの終了・再起動 (DR-0028) で代替する | プロセス終了により background プロセスや teammate まで止まり、cron / schedule の再設定も必要。Status タブへの移動も手間 |
| 何もしない (端末で Esc する運用) | スマホ等で webui から操作している際に端末へ戻れない。提案の動機そのもの |
| daemon が facts の `turn` を見て `idle` なら module へ聞かずに `no_turn` を返す | facts は module 状態の写しであり伝播遅延分だけ古い。中断可能な turn の有無は module のみが正確に知る |
| 受付のみ先行応答し、結果は後から push する | 遅い op は 1 応答の相関 RPC とし、並行 dispatch で他リクエストをブロックしない方針 (DR-0029 追補)。中断成否は `$.turn.abort` の resolve で 5 秒以内に確定できる |
| 中断を daemon が記録して全タブへ push する、または transcript に印を足す | kawaz 指定の「保存しない」に反する。`$.turn.abort` が中断マーカーを残さない以上、ccmsg 独自の記録は transcript と食い違う |

## Consequences

- protocol に op `turn_abort`、ErrorCode 3 種 (`no_module`、`no_turn`、`abort_failed`)、サイドカー依頼 op `turn.abort` が増える。module の `describe` の `ops` に `turn.abort` が加わる
- 本 DR 以前の旧 plugin で起動したセッションは `turn.abort` を解釈できず、押下後 5 秒待って `abort_failed` (無応答) になる。plugin 更新後に再起動したセッションから有効になる
- webui からの中断事実は会話にも transcript にも残らず、後から transcript を見ると turn が途中で終わっていることしか分からない
- **制約: tool 実行中に中断すると turn は止まるが、実行中だった Bash は kill されず background shell として走り続ける** (engine の `$.turn.abort` の仕様、§3)。TUI の Esc とは異なり、`中断` ボタンは「turn を止める操作」であって「実行中子プロセスを kill する操作」ではない
- module から実行中 tool プロセスを直接 kill する `$` API は存在しない。`$.process.run` / `$.process.spawn` で止められるのは module 自身が起動した子プロセスのみで、`tool.call` hook の `next.signal` も中断通知に留まり engine が起動した tool の子には届かない
- 退行防止のテスト観点:
  - user role 以外の `turn_abort` は `bad_request` を返し module へ何も送らない
  - module は subagent・teammate の `turn.start` で main の `turnId` を上書きせず、subagent の `turn.complete` でも破棄しない
  - 記憶中の turn が無い時、module は `$.turn.abort` を呼ばずに `no_turn` を返す
  - main の `turn.complete` 後に記憶済み id を使わない (終了済み turn を止めに行かない)
  - 生存 run が無い時、稼働セッションには `no_module`、非稼働セッションには `session_not_found` を返し別経路を試さない
  - 2 つの run のうち 1 つが `aborted` なら `ok` を返す
  - module 無応答時は `no_turn` ではなく `abort_failed` を返す
  - `中断` ボタンは応答中行の表示中のみ出現し、押下すると `turn_abort` が 1 回だけ送信され応答まで disabled になる
  - 「中断しました」は押下したタブにのみ表示され store に入らない

## 関連

- [DR-0028](./DR-0028-session-kill.md) — セッションの終了・再起動 (プロセスごと止める操作)
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — サイドカーの依頼と facts の `turn`
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §7 — module の無いセッションは no_module の 1 状態
- [DR-0041](./DR-0041-request-model-effort-override.md) §3 — daemon から module への依頼の前例 (`request.override`)
- [DR-0029](./DR-0029-async-io-principle.md) 追補 — 遅い op も 1 応答の相関 RPC
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §6 — error code の付け方の前例 (`claude_update`)
