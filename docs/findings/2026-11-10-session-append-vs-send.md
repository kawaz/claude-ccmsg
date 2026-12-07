# agent 宛て `$.session.append` と `$.session.send` の実機比較

- Date: 2026-11-10
- 対象: Claude Code 2.1.322（対話セッション、tmux 内）。ccmsg は未使用（比較対象は engine の 2 API そのもの。リポは v0.232.8 時点）
- 動機: ccmsg はセッション内の subagent / teammate へのメッセージ配送に `$.session.append({ message, agentId })` を使用している（`hooks/subagents.ts` の `appendToAgent`、DR-0039 §6）。待機中 teammate に対しては `refused: no running loop is <agentId>` で拒否されるため、`$.session.send({ to: { agentId } })` で代替できるか、両者は補完関係か包含関係かを宛先状態ごとに検証した

## 結論

- **両者は補完関係であり、どちらも他方を包含しない**。`append` にしかできないことと `send` にしかできないことがそれぞれ存在する
- **`append` にしかできないこと**: 走行中の in-process teammate の現在 turn に割り込むこと。`append` は次のリクエスト（`tool_result` と同じ user message）に載った（2/2）。`send` は現在 turn には入らず、turn 終了後に新しい turn として読まれた（2/2）。main 会話でも同様に、`append` は現在 turn の次リクエストに載り（2/2）、`send`（`"team-lead"` 宛て）は turn 終了後の新 turn になった（2/2）
- **`send` にしかできないこと**: 走行中でない宛先に届けること。待機中 teammate は起動して新 turn を開始し（5/5）、終了済み subagent は transcript から resume して新 turn を開始し（2/2）、split pane の teammate（別プロセス）にも届いた（2/2）。`append` はこれらをすべて拒否した（待機中 0/2、終了済み subagent 0/2、split pane 0/2、存在しない id 0/2）
- **走行中 subagent（name なしの Agent）は両者とも現在 turn に入る**（各 2/2）。違いは載り方であり、`append` は user の text block に本文そのまま、`send` は `role: "system"` の message に「The coordinator sent a message while you were working:」〜「Address this before completing your current task.」の枠付きで載る
- **両者とも宛先外（main）のリクエストに本文は漏れない**（main の全リクエストで agent 宛て印は 0 件）。ただし `send` で起動した agent は turn 終了時に main を起こす（teammate は `idle_notification`、resume した subagent は `task-notification`）。`append` は誰も起こさない
- **`append` は「次リクエストに積む」API でありリクエストを起動しない**。idle の main に 3 回 `append` しても 60 秒間リクエストは 0 回であり、次に開始した turn の初回リクエストに 3 件が順に載った。拒否されるのは対象 agent の loop が未走行の時のみで、main は idle でも拒否されない（下の「追加の観測」§2）
- **`append` の成功は「読まれた」ことを保証しない**。agent が最終応答を stream している最中（以降リクエストを出さない段階）の `append` は成功を返すが、その turn では読まれない。teammate では後に `send` で起こしたリクエストにも入らなかった（2/2、2 回起こしても入らない。transcript には最終応答の親行として残る）。subagent は resume 時のリクエストに入り（2/2）、main は次リクエストに入った（2/2）。いずれも位置は最終応答より前になる（§4）
- **`send` の受信側から見た送信元は常に leader の会話になる**（subagent には「The coordinator」、teammate には `teammate_id="team-lead"`）。plugin 名はモデルの読む文には現れない（agent リクエストで 0 件）。teammate がその封筒に `SendMessage` で返信すると宛先は `team-lead` になり、leader の main 会話に届く（2/2）。本来の送信元（別セッション）へは戻らない（§1）

## 方法

- 隔離 `CLAUDE_CONFIG_DIR`（`settings.json` は `{"env":{"CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS":"1"},"teammateMode":"in-process","crossSessionInbound":"accept"}`、認証値なし）と `.claude.json`（onboarding 済み・ダミー鍵承認・作業ディレクトリ trust）を用意した。作業ディレクトリは temp base 配下の空 git repo
- モデルは Messages API モック（reference `claude-mods/lab-setup`）。`env -i` 上で `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`、ダミー `ANTHROPIC_API_KEY`、`TMPDIR` / `XDG_*_HOME` を temp base 配下に向けて起動した
- 起動: 専用ソケットの tmux 内で `claude --plugin-dir <probe mod> --debug --permission-mode default --allowedTools "Agent,SendMessage,Bash" --name "🤖ccmsg-verify-append-send"`。split pane 検証のみ、別 tmux server（server 自体を `env -i` で隔離起動）内で `--settings '{"teammateMode":"tmux"}'` を追加した 2 本目を使用
- モックの台本（リクエスト内容で応答を決定）:
  - main の最新 user 文に `SPAWN <sub|tm> <slow|quick> <tag>` があれば `Agent` の `tool_use`（`subagent_type: general-purpose`、`run_in_background: true`、`tm` のみ `name: <tag>`、prompt は `PROBE-AGENT-<tag> SLOWBASH|QUICK`）を返す。`MAINBASH <秒>` なら `Bash` の `tool_use`（`timeout <秒> tail -f /dev/null`）、その他は `ok` で `end_turn`
  - 最初の user message に `PROBE-AGENT-<tag>` を含むリクエストはその agent の loop として扱い、`SLOWBASH` で assistant 行がまだなければ `Bash` の `tool_use`（`timeout 12 tail -f /dev/null`）、それ以外は文で `end_turn`
  - 全リクエストの body を jsonl に記録し、印文字列（`MK-<試行>-APP` / `MK-<試行>-SND`）がどのリクエスト・message・block にどの枠で載ったかを集計した
- 観測 mod（`probe-as`）:
  - `*` hook で `session.append` / `session.send` / `session.receive` / `prompt.submit` / `turn.*` / `agent.*` / `classic.Subagent*` / `classic.Teammate*` および Agent / SendMessage / Bash の `tool.call` を記録した
  - `/probe` コマンドで append / send を発火: `/probe append <main|agentId> <印>`、`/probe send <宛先> <印>`（宛先は `{ agentId }` / `{ sessionId }` / 文字列）、`/probe arm <loop> ...`（対象 loop の次 Bash `tool.call` の 1.5 秒後に発火し、走行中 turn の途中に当てる）、`/probe after <ms> ...`（timer）
  - 送信本文は 2 行とし、1 行目は ccmsg の印に似せた `ccmsg:PROBEFROM から:`、2 行目を `MK-...` とした
- 「起動するか」は宛先の `turn.start`（`agentId` 付き）とモックへの新規リクエスト有無で判定した
- 待機は記録ファイルの変化（`fs.watch`）で行った

## マトリクス

「読むタイミング」のうち「次リクエスト」は現在 turn 内の後続リクエスト、「新 turn」は現在 turn 終了後（または待機状態から）開始する turn を指す。

| 宛先 | append | send |
|---|---|---|
| 1. 走行中 subagent（tool 実行中） | 成功 2/2。返り値 `{ message: { type: "user", role: "user", isMeta: true, content }, uuid }`。次リクエストで `tool_result` と同一 user message の text block に本文そのまま | `{ agentId }` 1/1、agent id 文字列 1/1 で `isDelivered: true`。次リクエストで `role: "system"` の message に枠付きで載る（下の「枠」）。起動不要で現在 turn 内で読まれる |
| 2. 走行中 in-process teammate（tool 実行中） | 成功 2/2。1 と同形式で次リクエストに載る | `{ agentId }` 1/1、名前文字列 1/1 で `isDelivered: true`。現在 turn には入らず、turn 終了時に受信され新 turn の最初の user message になる（2/2） |
| 3. 待機中 in-process teammate | 拒否 2/2（reject: `HooksError: $.session.append: refused: no running loop is <agentId>`） | 起動して新 turn（計 5/5）: `{ agentId }` 2/2、名前文字列 1/1、agent id 文字列 1/1、`{ agentId: <teammateId> }` 1/1。`teammateId` 文字列は拒否 1/1（`<tool_use_error>to must be a bare teammate name — there is only one team per session</tool_use_error>`） |
| 4. 終了済み subagent（`agent.list()` で `completed`） | 拒否 2/2（3 と同一文言） | `{ agentId }` 1/1、agent id 文字列 1/1 で resume。新 turn の最初の user message（`isMeta`）に枠付きで載る。その turn 終了時に main へ `task-notification` が届き main の turn が始まる |
| 5. 存在しない agent id | 拒否 2/2（3 と同一文言） | `{ agentId }`: `Agent "<id>" could not be resumed: No transcript found for agent ID: <id>. If you read this id in a message from another Claude Code process (...) it never ran in this session — reply through "team-lead" or the session that sent it instead of the raw id.`。名前: `No agent named 'nobody' is reachable.\nUse ListAgents to see everyone you can message.`。`{ sessionId }`: `no live session on this machine has id <id> (...)`（各 1/1） |
| 6a. main（idle） | 成功 2/2（`agentId` なし。1 回は 3 回連続）。turn は始まらない（12 秒間、60 秒間）。次に始まった turn の初回リクエストで、後続行と同一 user message の text block に載った | `{ sessionId: 自分 }` は拒否（`no live session on this machine has id <自分の sid> (...)`）、`"main"` は拒否（`You are the main conversation — "main" addresses you. Send to a named agent instead.`）、`"team-lead"` は `isDelivered: true`。teammate を起動済みの session では 0.4 秒後に新 turn 開始（1/1）。teammate 未起動の session では受信箱ファイルに未読で残り、約 150 秒後に最初の teammate を起動した時点で読まれて main の turn になった（1/1、§3） |
| 6b. main（tool 実行中） | 成功 2/2。次リクエストで `tool_result` と同一 user message に載る | `"team-lead"` 2/2。`session.receive` は約 1 秒後に発火したが現在 turn には入らず、turn 終了直後の新 turn で読まれた |
| 7. split pane teammate（別プロセス） | 拒否 2/2（`no running loop is <name>@session-<sid8>`） | 名前文字列 2/2 で `isDelivered: true`。teammate プロセスで `session.receive` が直ちに発火し、現在 turn には入らず turn 終了後に新 turn の最初の user message になった（1/1。もう 1 回は teammate プロセスに API 鍵が渡っておらず新 turn のリクエスト記録までで停止） |

### 枠（受信側リクエスト内の形式）

| 経路 | リクエスト内の形式 | 本文 1 行目の印 |
|---|---|---|
| append（全宛先） | user message の text block。枠なし、本文そのまま | 残る |
| send → 走行中 subagent | `role: "system"` の message の text（直前の `agent_listing` reminder と 1 block に連結）。`The coordinator sent a message while you were working:\n<本文>\n\nAddress this before completing your current task.`。transcript 記録には `<system-reminder>` の囲みがあるが、リクエストの system message 内にはない | 残る |
| send → 終了済み subagent（resume） | 新 turn の最初の user message。文面は上と同じ「while you were working」枠（resume の turn でも同一文面） | 残る |
| send → in-process / split pane teammate | 新 turn の user message。`<teammate-message teammate_id="team-lead" summary="<本文の 1 行目>">\n<本文>\n</teammate-message>` | 残る。`summary` 属性に本文 1 行目がそのまま入る（今回は `ccmsg:PROBEFROM から:`） |
| send → main（`"team-lead"`） | user message の text block。`Another Claude session sent a message:\n<teammate-message teammate_id="team-lead" summary="...">...</teammate-message>\n\nThis came from another Claude session — not typed by your user, ...`（peer 注意書き段落付き） | 残る |

### transcript（jsonl）に残る行

| 経路 | 行 |
|---|---|
| append（main・agent とも） | `type: "user"`、`isMeta: true`、`origin: { kind: "plugin", name: "<plugin>" }` |
| send → 走行中 subagent | `type: "attachment"`、`attachment.type: "queued_command"`、`attachment.origin: { kind: "coordinator", plugin: "<plugin>" }`、`renderedRole: "system"` |
| send → 終了済み subagent | `type: "user"`、`isMeta: true`、`origin: { kind: "coordinator", plugin: "<plugin>" }` |
| send → in-process teammate | agent の jsonl に `type: "user"`、content は文字列の `<teammate-message ...>`。`isMeta`・`origin` なし |
| send → main（`"team-lead"`） | main の jsonl に `type: "user"`、content は文字列の `Another Claude session sent a message: ...`。`isMeta`・`origin` なし |

agent 宛ての印は main の jsonl に 0 件。

### event

- 受信側の `session.receive`（`send` のみで発火、`append` では不発）:
  - 走行中 subagent: `origin: { kind: "coordinator", plugin }`、`agentId` 付き。送信時ではなく、tool 終了後に loop が受信箱を空ける時点で発火（送信から約 10.7 秒後）
  - in-process teammate: `origin: { kind: "coordinator", plugin, teammate: "team-lead", isVerified: true }`、`agentId` 付き。走行中なら turn 終了時、待機中なら直ちに発火
  - main（`"team-lead"`）: `origin: { kind: "coordinator", plugin, teammate: "team-lead", isVerified: true }`、`agentId` なし
  - split pane teammate: 当該プロセスで `origin: { kind: "peer", plugin, teammate: "team-lead", isVerified: false }`、`agentId` なし（当該プロセスでは main 会話）
- 受信側の `session.append`（`door` / `origin`）: `append` は `note` / `{ kind: "plugin", name }`（`agentId` 付きで拒否された `append` でも hook に届く）。`send` は走行中 subagent が `delivery` / `{ kind: "coordinator" }`（`type: attachment`、`name: queued_command`）、teammate と resume 済み subagent が `prompt` / `{ kind: "coordinator" }`、main と split pane teammate が `note` / `{ kind: "engine" }`
- `turn.start`（`agentId` 付き）は `send` で起動した時（3・4・2 の turn 後）に発火。`append` では不発
- `prompt.submit` は agent の turn にも mailbox 経由の main turn にも発火しなかった（発火したのは composer と `task-notification` のみ）
- 送信側: `command.run` hook 内から `$.session.send` を呼ぶと、自 plugin の `*` hook に `tool.call`（`SendMessage`、`by: { plugin }`）と `session.send` が現れた。`session.send` の `e.to` は正規化されており、teammate の `{ agentId }` は名前（`"t2a"`）、subagent の `{ agentId }` は id 文字列になる。終了済み subagent への `send` では加えて `agent.spawn`（prompt に本文）が発火し、`SendMessage` 結果は `Resuming agent <id>`。timer callback（`$.clock.after`）から呼んだ `send` は自 hook に一切現れなかった
- `isDelivered: true` は受信箱に入った時点で返る（13〜30 ms）。読まれた時点ではない（上の `session.receive` タイミングを参照）

## 追加の観測（2 回目の session）

同じ隔離環境でセッションを起動し直して実行した（tmux server も `env -i` で隔離起動）。モックの台本に次を追加した:

- `SPAWN <sub|tm> end <tag>` の agent と `MAINSLOWEND <秒>` の main は、最終応答（tool を呼ばない `end_turn` の文）の stream を `content_block_start` 後に 10 秒停止してから流す。この 10 秒間を「最終応答の最中」（以降リクエストを出さない段階）とした
- agent の最新 user message に `PLEASE-REPLY` と `<teammate-message teammate_id="X"` があれば、`SendMessage { to: "X", message: "REPLY-FROM-<tag> to <印>" }` の `tool_use` を返す（封筒の送信元へ返信するモデル役）
- 観測 mod に 3 回連続実行する `append3` / `send3` と、対象 loop の `turn.start` から遅延発火する arm を追加した

Bun の既定 idle timeout（10 秒）により 10 秒停止した stream が 1 回切断された（その turn は `ECONNREFUSED` の API error）。該当回は除外し `idleTimeout: 0` に設定して再実行した。

### 1. 受信側から見た送信元と返信先（send）

| 宛先 | モデルの読む封筒（原文） | `session.receive` の `origin` | 返信先 |
|---|---|---|---|
| 走行中 subagent | `The coordinator sent a message while you were working:\n<本文>\n\nAddress this before completing your current task.` | `{ kind: "coordinator", plugin: "probe-as" }` | 封筒にアドレスはない。subagent の回答は turn 終了時の `task-notification` として main へ届く |
| 終了済み subagent（resume） | 同上（新 turn の最初の user message） | `session.receive` は不発（resume の `agent.spawn` の prompt として渡る） | 同上 |
| in-process teammate | `<teammate-message teammate_id="team-lead" summary="<本文の 1 行目>">\n<本文>\n</teammate-message>` | `{ kind: "coordinator", plugin: "probe-as", teammate: "team-lead", isVerified: true }` | `teammate_id` は `team-lead`。モックモデルがそこへ `SendMessage` で返信すると、結果は `Message sent to team-lead's inbox`（`routing.sender` は teammate 名、`target` は `@team-lead`）となり、leader の main 会話に `Another Claude session sent a message:\n<teammate-message teammate_id="<teammate の名前>" color="..." summary="reply">\nREPLY-FROM-...\n</teammate-message>` として入って main の turn が始まった（2/2）。leader の `session.receive` は `{ kind: "peer", teammate: "<teammate の名前>", isVerified: true }` |
| split pane teammate | in-process teammate と同じ `<teammate-message teammate_id="team-lead" ...>` | 当該プロセスで `{ kind: "peer", plugin: "probe-as", teammate: "team-lead", isVerified: false }` | 未試行（封筒上は in-process と同じく `team-lead`） |
| main 自身（`"team-lead"`） | `Another Claude session sent a message:\n<teammate-message teammate_id="team-lead" summary="...">...</teammate-message>` + peer 注意書き | `{ kind: "coordinator", plugin: "probe-as", teammate: "team-lead", isVerified: true }` | — |

- `send` では送信元を指定できず、受信箱記録（`teams/session-<sid8>/inboxes/<名前>.json`）の `from` は `team-lead`（leader プロセスの plugin が送信したため）になる。plugin 名は同記録の `from_plugin` と `session.receive` の `origin.plugin` にのみ入り、agent のリクエストには一切現れない（全 agent リクエストで `probe-as` は 0 件）
- 本来の送信元（別セッション）をモデルに伝える手段は本文のみ（1 行目の `ccmsg:<sid> から:` は全封筒内で保持された）。teammate がその印を読んで別セッションへ返信しようとするかは実モデル未検証
- 実モデルでの返信は未検証（モックが封筒の `teammate_id` へ返す動作を固定しているため、実モデルがどちらを返信先に選ぶかは未確認）

### 2. append はリクエストを起動するか、連続積載時の挙動、拒否条件

| 場面 | 返り値 | リクエスト | 載り方 |
|---|---|---|---|
| main が idle（ユーザ prompt も queue もなし）で 3 回連続 | 3 回とも成功（`{ message, uuid }`） | append 後 60 秒間 0 回、`turn.start` もなし（1/1）。1 回目 session の 1 回 append でも 12 秒間 0 回（1/1） | 次のユーザ入力 prompt の turn 初回リクエストで、1 つの user message 内に別々の text block として append 順に載った（command 行と交互に記録順） |
| main が tool 実行中に 3 回 | 3 回とも成功 | 増えない（現在 turn の次リクエストに載る） | `tool_result` と同一 user message に 3 つの text block が順に載った。tool 実行中にユーザが入力した prompt（`The user sent a new message while you were working: ...`）の block は、append より後に入力したにもかかわらず append の 3 件より前に配置された |
| 走行中 subagent / teammate が tool 実行中に 3 回 | 3 回とも成功（各 1/1） | 増えない | `tool_result` と同一 user message に 3 つの text block が順に載った |
| agent が待機中・終了済み・存在しない・split pane | reject（`HooksError: $.session.append: refused: no running loop is <id>`） | — | — |

- 拒否エラー文言は本調査の全ケースで `refused: no running loop is <id>` の 1 種のみだった。reference（events）にある `refused: this session keeps no conversation to append to`（起動時 `classic.SessionStart` 内の append）は本検証では未試行のため未観測
- 「次のリクエストが見込めない時に拒否される」という仮説は観測と合わない。main は idle でも最終応答中でも受理し、agent も最終応答中（以降リクエストなし）に受理した。拒否条件は純粋に「対象 `agentId` の loop が走行中かどうか」である
- 拒否された append も、`command.run` hook から呼んだ場合は自 plugin の hook に `session.append`（door `note`、`origin: { kind: "plugin" }`）として届く

### 3. send はリクエストを起動するか、連続送信時の挙動

| 場面 | event 列（時刻は send からの経過） | turn |
|---|---|---|
| 待機中 teammate に 1 回 | `tool.call`（SendMessage、送信側）→ `session.send` → `isDelivered: true`（10 ms）→ 受信側 `session.receive`（約 270〜300 ms）→ 受信側 `turn.start`（`agentId` 付き）。`prompt.submit` 不発 | 1 回 |
| 待機中 teammate に 3 回連続（20 ms 以内） | 3 つの `session.receive` が 1 ms の間に連続し、`turn.start` は 1 回 | 1 回。新 turn の最初の user message の 1 text block に 3 つの `<teammate-message>` が空行区切りで順に並んだ |
| 走行中 teammate に 3 回（tool 実行中） | 現在 turn 中は何も起きず、`turn.complete` の 4 ms 後に 3 つの `session.receive`、続いて `turn.start` | turn 後に 1 回。並び方は上と同じ |
| 走行中 subagent に 3 回（tool 実行中） | `session.receive` は tool 終了後に発火 | 現在 turn の次リクエストに入る（新 turn なし）。`role: "system"` の message 内に 3 つの「The coordinator sent a message while you were working: … Address this before completing your current task.」が順に並んだ |
| main（`"team-lead"`）、teammate 未起動 session で 3 回（tool 実行中） | `isDelivered: true` が 3 回。受信箱ファイル（`inboxes/team-lead.json`）に `read: false`、`from: "team-lead"` で 3 件残留。現在・次 turn ともに入らず、約 150 秒後に最初の teammate を起動した直後に 3 つの `session.receive` が発火し main の turn が始まった | 150 秒間 0 回、その後 1 回 |

- 1 回目 session での「`"team-lead"` 宛て send で main に新 turn が始まる」現象は、teammate を既に起動済みの session での観測だった。leader 受信箱のポーリングは team に teammate がいる時のみ稼働していると見られる（2 回目 session の 1 例。条件の厳密な切り分けは未実施）
- 3 回の send が 1 turn にまとまったのは 20 ms 以内連送時と走行中蓄積時。間隔を空けて送った際に turn が分かれるかは未試行

### 4. 最終応答の stream 中に追加した文

| 宛先 | append | send | ユーザ prompt（TUI queue） |
|---|---|---|---|
| 走行中 subagent | 成功（2/2）。現在 turn では読まれず turn 終了。後に `send` で resume したリクエストでは最初の user message 内（最終応答より前）に入っていた（2/2） | 現在 turn には入らず、turn 終了直後に resume（`agent.spawn`、prompt に本文）で新 turn を開始（1/1）。枠は「while you were working」 | — |
| 走行中 teammate | 成功（2/2）。現在 turn では読まれず、後に `send` で起こしたリクエストにも入らなかった（2/2。te1 は 2 回起こしても双方になし）。transcript には `type: user`、`isMeta: true`、`origin: plugin` 行として最終応答行の親（`parentUuid` 連鎖で最終応答直前）に残る | turn 後に新 turn（1/1） | — |
| main | 成功（2/2）。現在 turn では読まれず。次リクエスト（queue に積んだユーザ prompt の turn）で最終応答前の user message（当該 turn の prompt と同一 message）内に入っていた（2/2） | 未試行（本 session は teammate 不在のため `"team-lead"` 宛ては受信箱に残る） | turn 後に新 turn の prompt になった（2/2）。現在 turn のリクエストには入らない |

- 「`append` が成功を返した」と「agent が読んだ」が一致しないケースがある。最終応答 stream 中の `append` は現在 turn では必ず読まれず、teammate では後続 turn でも読まれなかった（in-process teammate の loop が保持し続ける会話配列へその行が入らないと推測される。subagent は transcript から resume するため読まれたと推測されるが内部未確認）
- 読まれる場合でも位置は最終応答より前になるため、モデルからは「応答前に届いていた文を無視して回答した」履歴に見える
- tool 結果待ち中（§2・§3 の tool 実行中）は、`append` は現在 turn の次リクエストに入り、`send` は subagent のみ同一リクエスト、teammate・main は turn 後に回る。まとめると、`append` と subagent 宛て `send` は「現在 turn に後続リクエストがあればそこへ入る」、teammate・main 宛て `send` は現在 turn に後続リクエストがあっても入らず turn 後に回る（受信箱メッセージは turn 途中ではモデルへ渡されない）

## 問いへの答え

観測から言えること:

- 包含関係ではない。`append` は「自プロセスで走行中 loop の現在 turn」のみに届き、`send` は「loop 未走行の宛先」にも届く。走行中 teammate と main では `send` は現在 turn に入らないため割り込みには `append` が必須であり、待機中・終了済み・別プロセス agent には `append` が必ず拒否されるため `send` が必須となる
- 重複するのは走行中 subagent のみであり、そこでは両者とも現在 turn の次リクエストに入る（枠・role・transcript 行形式は異なる）
- `send` は受信側に engine の枠を付与し、送信元を「coordinator」「team-lead」として見せる（plugin 名は `session.receive` の `origin.plugin` のみに残りモデル入力には出ない）。本文 1 行目の印は全経路で保持される
- 「`append` は次リクエスト向けに積むだけでリクエストを起こさず、`send` は到達時にリクエストを起こし相手が走行中なら積まれる側に回る」という理解は概ね観測と一致する。ただし `send` が現在 turn に入るのは subagent のみ（teammate・main は turn 後）。また `append` の拒否条件は「次リクエストの見込み」ではなく「対象 `agentId` の loop が走行中か」であるため、受理されても読まれない `append` が生じ得る（§4）

観測から言えないこと:

- 実モデルが枠なし `append` 文と枠付き `send` 文をどう扱い分けるか（モックのため解釈挙動は未確認。本検証での「届いた」はリクエストへの搭載を意味する）
- first-party API 向けリクエストでも `role: "system"` message 形式になるか（モックの host は first-party ではない）
- 走行中 teammate への `send` が、tool を複数回繰り返す長い turn の途中（2 回目以降の tool 合間）に入るか（今回の teammate turn は tool 1 回のみであり、tool 後リクエストには入らず turn 後に回った）
- 実モデルが teammate 宛て `send` の封筒（`teammate_id="team-lead"`）と本文の `ccmsg:<sid> から:` のどちらを返信先として選ぶか

## ccmsg が agent 配送 API を選ぶ判断材料

| 軸 | append | send |
|---|---|---|
| 現在 turn への割り込み | 走行中なら常に可能（subagent・teammate・main） | 走行中 subagent のみ。teammate・main は turn 後 |
| 停止中宛先の起動 | 不可（拒否される） | 可能（待機中 teammate、終了済み subagent の resume、split pane teammate） |
| 本文の印の保持 | 可。枠がなく印がモデルから見える唯一の出所表示 | 可。ただし外側に engine の枠（coordinator / team-lead）が付く。teammate 宛ては本文 1 行目が `summary` 属性にも入る |
| 送信元の見え方 | 本文の印のみ | 「coordinator」「team-lead」（親会話）からの文。ユーザ（ccmsg 経由）や別セッション由来であることは印でしか伝わらない |
| 宛先外への影響 | 漏れない。誰も起こさない | 本文は漏れないが、起動した agent が turn 終了時に main を起こす（`idle_notification` に teammate の最終回答、`task-notification` に subagent の結果が載る） |
| 到達範囲 | 自プロセスで走行中の loop のみ | 自 session の全 agent（終了済み subagent は transcript がある場合）、split pane teammate（名前指定）。`teammateId` 文字列は不可（`{ agentId: <teammateId> }` は可） |
| 失敗通知 | reject（`refused: no running loop is <id>`） | `{ isDelivered: false, reason }`（`reason` は `SendMessage` の文言） |
| 配送確定の意味 | 返り値の行は保存済み。現在 turn に後続リクエストがあれば載る。最終応答中に追加すると現在 turn で読まれず、teammate では後続 turn でも読まれなかった | `isDelivered` は受信箱格納のみを意味する。読まれる時期は宛先状態次第（teammate 不在 session の `"team-lead"` 宛ては 150 秒未読） |
| リクエスト起動 | 起こさない（積むだけ） | 未走行宛先なら起動（連続送信は 1 turn に集約） |
| 受信側から見た送信元・返信先 | 封筒なし。送信元も返信先手掛かりも本文の印のみ | leader 会話（coordinator / `team-lead`）。teammate の返信は `team-lead` へ向かい leader の main 会話に入る（2/2）。本来の送信元には戻らない |

選択の分岐点は「停止中 agent を起こしてでも届けたいか」と「走行中 teammate の現在 turn に割り込みたいか」の 2 点であり、単一 API では両立しない。走行状態は `$.agent.list()` の `status` と `turn.start` / `turn.complete` から判別できる（ccmsg が既に保持している情報）。

## reference（`claude-mods/`）との差異と追記候補

- `dollar-api` の `append`: 「上の plugin が拒めば `{ deny }`」とあるが、未走行 `agentId`（待機中・終了済み・不在・split pane）の拒否は `{ deny }` ではなく reject（`HooksError: $.session.append: refused: no running loop is <id>`）。追記: `agentId` 付き `append` が届くのは自プロセスで走行中の loop のみ
- `dollar-api` の `$.session.send`: 追記候補として、agent 宛ての枠（subagent は「The coordinator sent a message while you were working」、teammate は `<teammate-message teammate_id="team-lead" summary="<1 行目>">`）、走行中 teammate・main では現在 turn に入らない点、待機中 teammate 起動と終了済み subagent resume、起動した agent が main を起こす点、自 session は `{ sessionId }` も `"main"` も拒否され `"team-lead"` で自会話へ届き新 turn になる点
- 型定義の `{ agentId }` 説明「A live teammate's `teammateId` reaches it too」は `{ agentId: <teammateId> }` 形式でのみ成立する。`teammateId` を文字列で `to` に渡すと `SendMessage` 検証で拒否される
- `events` の「plugin 自身の `$.session.send` は自 plugin の `session.send` hook を通らない (`skipped: re-entry`)」: `command.run` hook 内から呼んだ `send` は自 plugin の `*` hook に `tool.call`（`SendMessage`）と `session.send` として現れた。現れなかったのは timer callback からの呼び出し時（debug log に timer からの `$` 呼び出しの `skipped: re-entry` が出力）。`on('session.send')` を明示指定した hook の挙動は未確認
- `capabilities` の「event を待たずに会話へ 1 行足す」（`append`、`agentId?`）: 追記: `agentId` 付きは走行中 loop のみ。main は idle でも追加でき次 turn のリクエストに載る（turn は開始しない）
- 2026-10-18 findings の `$.agent.list()` の `completed`: 終了済み subagent は一定時間後に一覧から消えた。終了 0.1 秒後・10 秒後の一覧には `completed` で残り、44 秒後・118 秒後には消失していた（4 subagent、一覧取得 4 回）。消失条件（経過時間か次 subagent 完了か）は未切り分け
- `lab-setup` 追記: モックで teammate（agent teams）も動かせる（`settings.json` の `env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1"`、Agent `tool_use` 入力に `name`）。split pane teammate は tmux server の環境を継承するため、Claude Code 内 Bash から素で tmux server を起動すると親の `CLAUDE_CODE_SESSION_ID` / `CLAUDE_CODE_CHILD_SESSION` / `CLAUDECODE` が混入し `ANTHROPIC_API_KEY` が欠落する。tmux server 自体を `env -i` の隔離環境で起動する必要がある。また split pane teammate の tool 許可は leader 画面に出る（`--allowedTools` は継承されない）
- `lab-setup` 追記: 本バージョンではモックへのリクエスト `messages` に `role: "system"` message が入る（attachment reminder、走行中 subagent への send）
- `lab-setup` 追記: Bun で遅延応答モックを書く際は `Bun.serve` の `idleTimeout`（既定 10 秒）を 0 にする
- `capabilities` の append 行および `events` の queue 項目への追記: 最終応答 stream 中の `append` はその turn で読まれず、in-process teammate では後続 turn でも読まれなかった（§4）。main と resume 済み subagent では次リクエストで最終応答より前に配置される
- `dollar-api` の `$.session.send` 追記: `"team-lead"` 宛て（main から自分へ）は teammate 不在 session では受信箱ファイルに残り、teammate 起動まで読まれなかった（§3）。受信箱記録の `from` は送信 plugin が属する会話（`team-lead`）であり、plugin 名は `from_plugin` のみに入る

## 試験環境に由来すること

- 1 本目の tmux server を Claude Code 内 Bash から起動したため、split pane の 1 回目（p7a）の teammate プロセスは親セッション（本調査の依頼元）の `CLAUDE_CODE_SESSION_ID` と `CLAUDE_CODE_CHILD_SESSION=1` を継承し API 鍵を欠いていた（`CLAUDE_CONFIG_DIR` と `ANTHROPIC_BASE_URL` は隔離値で messaging socket 変数は未混入、transcript も隔離 config dir 内のみに記録）。気付き次第停止し、2 回目（p7b）は隔離環境の tmux server で実行した
- teammate の turn は tool 1 回の短い構成。待機中判定は `$.agent.list()` の `status: "idle"` と `classic.TeammateIdle` で行った

## 未検証

- 実モデルでの解釈差（枠なし `append` と coordinator / team-lead 枠付き `send` の扱いの違い）
- first-party API 向けリクエスト形式（`role: "system"` message になるか）
- 走行中 teammate で tool を複数回繰り返す turn の途中での `send`
- 実モデルでの返信先選択（モックは封筒の `teammate_id` へ固定返信）。split pane teammate からの返信
- 間隔を空けて連続送信した `send` で turn が分かれるか
- main の最終応答中における `send`（teammate が存在する session で）
- teammate の最終応答中 `append` が失われる内部原因、および agent が tool を呼ぶ応答（最終応答でない）stream 途中での `append`
- 起動時 `classic.SessionStart` 内 `append` の拒否（`this session keeps no conversation to append to`）の本バージョンでの再現
- `$.agent.list()` から消失した後の終了済み subagent への `send`（transcript で resume する見込み）
- 別 `CLAUDE_CONFIG_DIR` の session の agent への `send`（agent は session 内宛先のため未試行）
- iTerm2 split pane、`claude -p` 内の agent、subagent から subagent への `send`、compaction を挟んだ `append`
- `on('session.send')` / `on('session.append')` を明示指定した hook での自 plugin 呼び出しの見え方

## 実装後の実機確認（2026-11-11）

ccmsg の `send` における `agent_id` 付き送信を、sidecar リクエスト `agent.send`（module が `$.session.send({ to: { agentId }, text })` を呼ぶ）へ切り替えた後（DR-0039 §3）、ビルド済み plugin で通し確認した。

- 環境: Claude Code 2.1.322、上の「方法」と同じモック API と隔離 `CLAUDE_CONFIG_DIR`（`env -i` で起動した専用 tmux server 内）。試験セッションを 2 つ起動した: 受信側 T と送信側 S（`--name 🤖ccmsg-verify-agent-send-<T|S>`）。双方に `--plugin-dir` で本変更 workspace（`hooks/register.bundle.js`）と観測 mod `probe-as` を渡し、`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` を temp base 配下に向けた隔離 daemon（セッション起動時に module が自動起動）へ接続した
- モック台本に、S の main の最新 user 文が `CCSEND <sid> <agentId> <印>` なら `mcp__ccmsg-v1__send` の `tool_use`（`{ session_id, agent_id, text: "<印> from the sender" }`）を返す分岐を追加した。本バージョンではリクエスト末尾に `role: "system"` message が置かれるため、台本指示は最終 message ではなく最新 user message から読むよう修正した
- 送信側モデルが読む文言は、S の次リクエスト内 `tool_result` から転記した

| 宛先（T 内） | daemon.log | 受信側リクエスト | S の tool 結果（原文） |
|---|---|---|---|
| 待機中 in-process teammate（`at1-...`、`$.agent.list()` で idle） | `agent-send -> <T> at1-89e28aae21ddbb3a: delivered tries=[<id> <T>.<run>.sock delivered]` | teammate が起動し、新 turn の user message が `<teammate-message teammate_id="team-lead" summary="ccmsg:<S> から:">\nccmsg:<S> から:\nMK-V1-IDLE from the sender\n</teammate-message>`。turn 終了時に T の main が `idle_notification`（`"result":"agent t1 reply"`）で起動 | `1 件の宛先すべてに届いた。`<br>`- session_id: <T>, name: "🤖ccmsg-verify-agent-send-T", cwd: "<T の cwd>": 届いた` |
| 走行中 subagent（Bash 実行中） | `... a0e3cd4709df2da5d: delivered ...` | tool 終了後の次リクエスト（同一 turn）の `role: "system"` message に `The coordinator sent a message while you were working:\nccmsg:<S> から:\nMK-V2-RUN from the sender\n\nAddress this before completing your current task.` | 上と同文（`届いた`） |
| 存在しない id（`a0000000000000000`） | `... a0000000000000000: not_delivered (no_agent) tries=[... not_delivered:no_agent "Agent \"a0000000000000000\" could not be resumed: No transcript found for agent ID: a0000000000000000. If you read this id in a message from another Claude Code process (...) — reply through \"team-lead\" or the session that sent it instead of the raw id."]` | — | `1 件の宛先のうち 0 件に届いた。届いた宛先には送り直さない。`<br>`- session_id: <T>, ...: 届かなかった。そのセッションにその agent_id の subagent / teammate が居ない (agent_id の誤りか、別のセッションの agent)。agent_id と宛先のセッションを確かめて送り直す` |
| 終了済み subagent（上の走行中 subagent が turn 終了して約 90 秒後） | `... a0e3cd4709df2da5d: delivered ...` | `agent.spawn`（resume）と `turn.start` が発火し、新 turn 最初の user message に「The coordinator sent a message while you were working:\nccmsg:<S> から:\nMK-V4-DONE ...」。その後 T の main が `task-notification` で起動 | 上と同文（`届いた`） |

- Claude Code の英文エラー詳細（`No transcript found ...`）は `daemon.log` のみに出力され、モックへの全リクエストで 0 件（S のモデルには露出していない）
- T の debug log では、module の `$.session.send` は engine の `SendMessage` の `$.tool.call` として通り、ccmsg 自身の `tool.call` hook は `skipped: re-entry (the plugin's own code raised it; origin ccmsg-v1)` でスキップされた（sidecar リクエスト契機の呼び出し）。上の「reference との差異」にある `command.run` hook 内から呼んだ際に自 hook へ現れたケースとは契機が異なる。ccmsg は `session.send` を hook せず、`tool.call` も自 tool matcher のみ対象とするため、いずれの見え方でも ccmsg の動作は変わらない
- subagent が `launch` を呼び、結果到達前に turn を終了したケース（2 回目 session。daemon の `session_launcher.launch_command` を入力破棄・20 秒スリープ後に `stand-in launch done` を出力するモックに置換、claude 未起動）: subagent の tool 結果は `起動コマンドがまだ終わっていない。結果は終わった時に ccmsg からこの会話に届く` となり、subagent は次リクエストで `end_turn` し `turn.complete`（`agentId` 付き）が発火。7 秒後に起動コマンドが終了すると、`daemon.log` に `agent-send -> <T> acaf71923aa26d074: delivered ...`・`launch_tool: told <T> agent acaf71923aa26d074: delivered` が出力され、`agent.spawn`（resume）と `turn.start` が発火した。新 turn の最初の user message は `The coordinator sent a message while you were working:\nccmsg:daemon から:\nccmsg の launch (cwd: <ws>) が終わった: {"session_id":"bee30fab-...","exit_code":0,"stdout":"stand-in launch done\n","stderr":""}\n\nAddress this before completing your current task.` であり、turn 終了後に T の main が `task-notification` で起動した（1/1）
- 観測 mod の `session.send` は 1 回目 session の 4 回すべてで `origin: { kind: "plugin", name: "ccmsg-v1" }`、`to` は teammate が名前（`t1`）、subagent が id 文字列だった（上の「event」節と同じ正規化）

### この確認で未実施の項目

- 旧 module（`agent.send` 未対応 plugin で起動したセッション）への送信: 実機未検証（旧版 plugin セッション未起動）。旧 module は未知 op に応答しないため、daemon は 5 秒タイムアウトで `unconfirmed` を返す。無応答 run の扱いは daemon 単体テストで確認済み
- webui から走行中 subagent への入力（`user_message`）が `agent.append` のままであること: 実機未検証。daemon wire テストで同一セッションへの `user_message` が sidecar に `agent.append`（送信元なし）として書かれることを確認済み
- 走行中 teammate、split pane teammate、teammate 最終応答中への送信（上の §4 の場面）は本確認では未実行
- 実モデルが封筒（`team-lead` / coordinator）と本文印のどちらを返信先と解釈するか（上の「未検証」と同じ）
