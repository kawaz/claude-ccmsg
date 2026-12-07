# agy ツール設計のための Claude Code 実測 (M10: permission 通過後の mod 応答、M14: append 上限、M19・M20: 起床ターンへの append 反映)

- Date: 2026-11-25
- 対象: Claude Code 2.1.332 (試験用プラグインを `--plugin-dir` で読み込んだ対話セッション)
- 動機: [DR-0066](../decisions/DR-0066-agy-conversation-tool.md) の「要る実測」から M10・M14・M19・M20 を検証する。現行 ccmsg ツールは `tool.call` で `next` を呼ばず直接応答するため permission 判定を一切通らない (DR-0066 C1)。外部サービスへデータを送る agy ツールでは permission 判定を通した上で mod が応答できる構成が必要 (M10)。あわせて、`$.session.append` のサイズ上限 (M14)、および停止中相手へ append + 起床通知を行った際に起床ターンの初回リクエストへ本文が載るか (M19・M20、DR-0066 K14・K15) を検証する
- 方法:
  - リポジトリ外の一時ディレクトリに隔離 config dir、ローカルのモック Messages API、試験用プラグインを配置し、専用ソケットの tmux で試験セッションのみを操作した (API キーはダミー)
  - 試験用プラグインが `session.start` で `$.tool.register` したツール、およびプラグイン `.mcp.json` の stdio MCP サーバツールに対し、下表の 5 パターンで応答させた。モック API はユーザ文 `CALL <tool> {json}` で対象ツールの `tool_use` を返し、`SUB <tool> {json}` でバックグラウンド subagent (`general-purpose`) を起動して内部から呼び出させる
  - permission 判定の通過有無は、プラグインの hook 記録 (`classic.PreToolUse` / `tool.check` / `tool.judge` / `classic.PermissionRequest` / 各パターン handler)、モック API が受けた `tool_result`、および TUI ダイアログ表示で判定した
  - auto mode 判定は 2.1.332 ではサーバ側 classifier の判定結果を API 応答で返す方式だった (後述「auto mode 判定のモック実装」)。モック API はツール入力に `FLAG` を含む `tool_use` を `flagged`、それ以外を `not_flagged` として返した (実サーバ classifier は未使用)

応答パターンの定義:

| パターン | 応答方式 |
|---|---|
| `f1` | `tool.call` で `next` を呼ばず `{ result }` を返す (現行 ccmsg 方式) |
| `f2` | `tool.call` で `await next(e)` により判定を通し、core が返す「no hook answered」エラーを自前の `{ result }` に差し替える |
| `f3` | `tool.call` で `$.tool.check` に問い合わせ、`deny` でなければ `{ result }` を返す |
| `f4` | `tool.run` で `{ result }` を返す (2.1.332 型定義に存在するイベント。許可後にのみ発火) |
| `f5` | `.mcp.json` の stdio MCP サーバツールを `tool.call` で `next(e)` に通し、サーバ応答を mod 側で差し替える |

## 判明した事実 (観測)

### M10: パターン × permission mode × 呼び出し元

各セルとも 2 回以上計測。`default` のダイアログは Yes (1 回許可) 選択時の結果 (No 選択時は併記)。`auto` はモック判定 `not_flagged` / `flagged` を各 2 回計測した。

| パターン | `default`・本体 | `default`・subagent | `auto`・本体 | `auto`・subagent |
|---|---|---|---|---|
| `f1` | 判定 hook が一切発火せずダイアログなしで応答 (5 回) | 同左 (2 回) | `tool.judge` 発火せず、`flagged` 呼び出しでも応答 (各 2 回) | 同左 (各 2 回) |
| `f2` | `PreToolUse` → `tool.check` が `ask` → ダイアログ。Yes で `next` が core エラーを返し差し替え応答 (2 回)、No で `next` が拒否文を返却 (2 回) | ダイアログが本体画面に表示、Yes で差し替え応答 (2 回) | `not_flagged`: `tool.judge` が `allow`、差し替え応答。`flagged`: `tool.judge` が `deny`、`next` が classifier 拒否文を返却 (各 2 回) | 同左 (各 2 回) |
| `f3` | `$.tool.check` は `ask` を返すがダイアログも `PreToolUse` も発生せず応答 (2 回) | 同左 (2 回) | `tool.judge` 発火せず、`flagged` 呼び出しでも応答 (各 2 回) | 同左 (各 2 回) |
| `f4` | `PreToolUse` → `tool.check` が `ask` → ダイアログ。Yes で `tool.run` が発火し応答 (2 回)、No で `tool.run` 非発火・拒否結果 (2 回) | ダイアログが本体画面に表示、Yes で応答 (2 回)、No で `tool.run` 非発火 (2 回) | `not_flagged`: `tool.judge` が `allow`、`tool.run` 発火・応答。`flagged`: `tool.judge` が `deny`、`tool.run` 非発火 (各 2 回) | 同左 (各 2 回) |
| `f5` | `PreToolUse` → `tool.check` が `ask` → ダイアログ。Yes でサーバ応答し mod の差し替えが `tool_result` に採用 (2 回) | 同左 (2 回) | `not_flagged` で差し替え応答、`flagged` で classifier 拒否 (各 2 回) | 同左 (各 2 回) |

- **permission 判定を通した上で mod が自前応答する方式は `f4` (`tool.run`) で実現できる**。`default` ダイアログ (Yes / No) および `auto` classifier 判定 (`allow` / `deny`) の双方に従い、拒否時は handler が呼ばれない。本体・subagent 間で挙動差なし
- subagent からの呼び出しも permission 判定を通過する (`f2` / `f4` / `f5`)。`default` ダイアログは本体画面に表示され、`tool.check` / `tool.judge` / `tool.run` の `e.agentId` には subagent ID が入る
- `f2` も判定を通るが、core エラー文言のマッチングに依存するためバージョン更新で壊れやすい (2.1.299 観測では `no tool.call hook answered`、2.1.332 では `<plugin> registered the tool <name> but no hook answered this call: add on("tool.run", { tool: "<name>" }, ($, e) => ({ result: ... })) to the plugin.`)
- `f1`・`f3` は判定を通らない。`f3` の `$.tool.check` は評価結果を照会するのみで、ダイアログ・`PreToolUse`・classifier を起動しない
- 判定を通る方式 (`f2` / `f4` / `f5`) では `default` mode で毎回ダイアログが表示され (プラグインツールは既定 `ask`)、`auto` mode では `ask` が classifier 判定へ回る
- `auto` mode でモック API が判定を返さない場合 (欠落・不正形式)、`f4` は `server-side auto mode classifier gave no verdict` で拒否され `tool.run` は発火しなかった (フェイルクローズ)。モックへ判定付与前は初回呼び出し時に `Auto mode can't check actions in this session` 画面が表示された

### M10 追加検証: `f4` ツール名の完全一致 allow ルール

試験 config dir の `settings.json` にて `permissions.allow` に `mcp__permprobe__f4` (`$.tool.register` 登録名 `mcp__<plugin>__<name>`) を設定して同様に呼び出した。

| mode | 本体 | subagent |
|---|---|---|
| `default` | ダイアログなし。`tool.check` が `{ decision: "allow", rule: "mcp__permprobe__f4" }` を返し、`tool.run` 発火・応答 (2 回) | 同左 (2 回) |
| `auto` | `tool.check` が上記同様に `allow`、`tool.judge` 非発火 (classifier へ問い合わせず)、`tool.run` 発火・応答。モックが `flagged` を返す呼び出しも同様に通過 (`not_flagged` / `flagged` 各 2 回) | 同左 (各 2 回) |

- permission ルールは `mcp__<plugin>__<name>` 形式で完全一致が機能した (`PreToolUse` は引き続き発火)
- allow ルール未設定時は `default` でダイアログ、`auto` で classifier 判定に従う (前表)。完全一致 allow を設定すれば該当ツールを判定バイパスで実行できる (DR-0066 K12 の前提)

### M14: `$.session.append` の本文サイズ上限

`tool.call` handler 内 (本体ツール実行中) で ASCII n bytes の本文を `type: "user"` として append し、次リクエストの body に載った長さを計測した。各サイズ 2 回 (2 回目は n+1 bytes)。1 MiB までは同一セッションで順次追記し、4 MiB / 8 MiB は各々新規セッションで計測した。

| n (bytes) | append 結果 | 次リクエスト搭載長 | 試行回数 |
|---|---|---|---|
| 1,000 / 4,096 / 16,384 / 65,536 / 262,144 / 1,048,576 | 成功 (14ms 以内) | n と一致 (欠損なし) | 各 2 回 |
| 4,194,304 | 成功 | n と一致 | 2 回 |
| 8,388,608 | 成功 | n と一致 | 2 回 |

- 少なくとも 8 MiB まで append は成功し、次リクエストへ欠損なく搭載された (それ以上は未試行)
- 搭載先は `tool_result` の user message 直後の `role: "system"` message 内 text block であり、本文の前に `Note from the <plugin> plugin, not from the user:` の 1 行が付与された (同一 block 先頭に `<total_tokens>…</total_tokens>` も含まれる)
- append された行は会話履歴に残り続け、以降の全リクエストに繰り返し搭載された (1 MiB までの 6 回分はすべて残存、8 MiB も次ターンリクエストに残存)
- モック API が小さな usage を返すため Claude Code は autocompact に入らなかった。実モデルのコンテキスト上限や API リクエストサイズ上限到達時の挙動は未確認

### M19: 停止中の本体へ append して起床させる挙動

本体が turn を終えて停止中に、mod コマンド (`/probe`) 内で `$.session.append` (`type: "user"`、本文は `agyid:PROBE から:` 行とマーカー行) を実行し、続いて 3 経路で起床テキストを投入した。下表は暫定テキスト `この知らせ自体への対応は不要。足された文があれば読んで続けよ` での結果であり、確定テキスト `.` での再計測結果は後述セクションに記載 (`default` mode、モデル `claude-haiku-5-5`)。

| 起床経路 | 回数 | append〜起床間のリクエスト | 起床ターン初回リクエストへの append 搭載 | 配置順 (同一 user message 内) |
|---|---|---|---|---|
| tmux 入力 (ユーザプロンプト相当) | 2 | 0 | 搭載 (2/2) | append が先頭、起床テキストが末尾 |
| mod の `$.prompt.submit` (コマンド後にタイマー経由) | 2 | — (`submit` は 300ms 後) | 搭載 (2/2) | append が先頭、起床テキスト (`The permprobe plugin sent a message:` 枠付き) が末尾 |
| 試験セッション自身の peer ソケットへ封筒送信 (`<cross-session-message from="ccmsg:wakeup">`) | 2 | 0 | 搭載 (2/2) | append が先頭、封筒 (`Another Claude session sent a message:` 注意書き付き) が末尾 |

- 停止中本体への append 自体はリクエストを発生させない (append〜起床間のリクエスト 0 件、各 2 回)
- `command.run` hook 内から `$.prompt.submit` を直接呼ぶと `prompt.submit: called from a command.run hook, it would wait on the turn this hook is holding; submit from a later event` で拒否された (2/2)。タイマー (`$.clock.after`) 経由なら成功した
- 起床ターン初回リクエストの user message ブロック順は、tmux 経路で `[append, context reminder 2 件, コマンド行, 起床テキスト]`、peer 経路で `[append, コマンド行, 封筒]` だった (コマンド行は試験用 `/probe`)

### M20: 待機中 teammate・終了済み subagent を起床させ、`turn.start` で append する挙動

mod コマンド内で対象 `agentId` へ事前 `$.session.append` を試行 (拒否確認) した後、`$.session.send({ to: { agentId }, text: "ccmsg:wakeup から:\n<起床文>" })` で起床させ、対象 agent の新ターン `turn.start` (`next(e)` 前に append を await) または初回 `turn.step` (`next(e)` 前に append を await) で追記した。teammate は in-process (agent teams 有効化)。下表は暫定テキストでの結果 (`.` での再計測は次節)。

| 対象 | 追記タイミング | 起床前の append | 起床ターン初回リクエストへの append 搭載 | 配置順 |
|---|---|---|---|---|
| 終了済み subagent (`completed`) | `turn.start` | `refused: no running loop is <agentId>` (3/3) | 搭載 (3/3) | append が先、続いて `The coordinator sent a message while you were working: … Address this before completing your current task.` 枠の起床文 |
| 終了済み subagent | 初回 `turn.step` | 拒否 (2/2) | 非搭載 (2/2)、append 自体は成功返却 | 起床文のみ |
| 待機中 teammate (`idle`) | `turn.start` | 拒否 (3/3) | 搭載 (3/3) | append が先、続いて `<teammate-message teammate_id="team-lead" summary="ccmsg:wakeup から:">` の起床文 |
| 待機中 teammate | 初回 `turn.step` | 拒否 (2/2) | 非搭載 (2/2)、append 自体は成功返却 | 起床文のみ |

- **`turn.start` で append すれば起床ターンの初回リクエストに搭載される**。配置順は append が起床文より先であり、DR-0066 K14・K15 の想定 (「後に来る」) とは逆だった
- `turn.step` で追記した行は消失せず、同一 agent の次リクエストへ繰り越された。上記 2 回の後に同 agent を再起床 (`turn.start` で別マーカーを追記) したところ、初回リクエストに「新マーカー → 前回 `turn.step` マーカー → 2 回目起床文」の順で搭載された (subagent / teammate 各 1 回)。起床ターンが 1 リクエストで完結する場合はそのターンでは読まれない
- 型定義記載 (`turn.start`: 「An agent's first request waits for these hooks, 3 seconds at most」、`$.session.append` の `agentId`: 「A run counts from its `turn.start`, where an awaited `user` row rides its first request」) と観測は一致する (3 秒超 hook の挙動は未試行)
- `turn.start` 回数には上記再起床分 (subagent / teammate 各 1 回) を含む
- teammate の `turn.step` 1 回分は手順誤り (agent ID 取得前に起床) のため除外した

### 起床テキスト `.` での再計測 (M19・M20)

起床文を `.` へ変更 (M20 の `$.session.send` 本文は `ccmsg:wakeup から:\n.`) し、同条件で再計測した。結果は暫定テキスト時と完全に一致した。

| ケース | 回数 | 起床ターン初回リクエストへの append 搭載 | 配置順 (同一 user message 内) |
|---|---|---|---|
| M19・tmux 入力 | 2 | 搭載 (2/2) | append が先、`.` のみの block が後 |
| M19・`$.prompt.submit` | 2 | 搭載 (2/2) | append が先、`The permprobe plugin sent a message:\n.\n…` が後 |
| M19・peer 注入 | 2 | 搭載 (2/2) | append が先、`<cross-session-message from="ccmsg:wakeup">\n.\n</cross-session-message>` 封筒が後 |
| M20・終了済み subagent・`turn.start` | 2 | 搭載 (2/2) | append が先、`The coordinator sent a message while you were working:\nccmsg:wakeup から:\n.\n\nAddress this …` が後 |
| M20・終了済み subagent・初回 `turn.step` | 2 | 非搭載 (2/2) | 起床文のみ |
| M20・待機中 teammate・`turn.start` | 2 | 搭載 (2/2) | append が先、`<teammate-message teammate_id="team-lead" summary="ccmsg:wakeup から:">\nccmsg:wakeup から:\n.\n</teammate-message>` が後 |
| M20・待機中 teammate・初回 `turn.step` | 2 | 非搭載 (2/2) | 起床文のみ |

- 起床前の `agentId` 付き append は全回 `refused: no running loop is <agentId>` で拒否された
- `turn.step` 追記行は次起床ターン初回リクエストに、`turn.start` 追記行の次・起床文の前に搭載された (subagent / teammate 各 1/1)
- M19 で append〜起床間のリクエストは 0 件 (tmux・peer 各 2 回)
- teammate の `turn.step` 1 回分は上記同様の手順誤りのため除外した

### append 本文のラップ形式 (DR-0066 C10・§7 との差異)

DR-0066 C10・§7 では「append 本文は user の text block に枠なしで入る」としていた (根拠の [2026-11-10-session-append-vs-send](./2026-11-10-session-append-vs-send.md) は Claude Code 2.1.322 での観測)。2.1.332 で観測された形式は以下のとおり:

| 条件 | モデル名 | 搭載形式 | 回数 |
|---|---|---|---|
| 本体ツール実行中 (M14) | `claude-haiku-5-5` | `tool_result` user message 直後の `role: "system"` message。`<total_tokens>…</total_tokens>` の後に `Note from the permprobe plugin, not from the user:` 行 + 本文 | 1 MiB までの 6 種 × 2 回、4 MiB・8 MiB 各 2 回 |
| 稼働中 subagent のツール実行中 (`agentId` 付き) | `claude-haiku-5-5` | 同左 (`role: "system"` message、`Note from …` 行付き) | 2 回 |
| 本体ツール実行中 | `claude-sonnet-4-5` | 独立 message にならず `tool_result` の `content` 内に `<system-reminder>\nNote from the permprobe plugin, not from the user:\n<本文>` として畳み込み | 2 回 |
| 停止中本体へ追記し次ターンで受信 (M19) | `claude-haiku-5-5` | 当該ターン user message の text block。`<system-reminder>\nNote from the permprobe plugin, not from the user:\n<本文>\n</system-reminder>` | 6 回 |
| 起床した subagent / teammate の `turn.start` 追記 (M20) | `claude-haiku-5-5` | 同左 (user message の text block、`<system-reminder>` + `Note from …` 行付き) | 6 回 |

- 全条件で `Note from the <plugin> plugin, not from the user:` 行が付与された。2.1.322 では同条件で枠なしだったためバージョン差による変更とみられる
- ツール実行中 append が `role: "system"` になるか `tool_result` 内へ畳み込まれるかはモデル名で分岐する。2.1.332 型定義 (`SessionAppendArgs.message`) の「tool result 直後では対応モデルなら system message、非対応モデルなら result へ畳み込み、それ以外は user turn 内へ囲って配置」という記述と一致する
- 本文先頭マーカー (`agyid:PROBE から:`) はいずれの形式でも保持された
- 実 API (first-party) 送信時も同一形式かは未確認 (モック API 向けリクエストのみ観測)

## コード・型定義からの確認事項

- 2.1.332 型定義 (`.claude-plugin/types`) の `tool.run`: 「呼び出し許可後の実行直前に発火 (`tool.call`・`PreToolUse`・`tool.check` および ask 判定後。拒否時は非発火)」「`{ result, context? }` でツール応答を代替」「`e` は許可済み呼び出しであり書き換え不可」
- 同型定義の `$.tool.register`: 「`{ tool: "mcp__<plugin>__<name>" }` hook で応答する (許可後の `tool.run`、または permission 判定前の `tool.call`)」
- `tool.judge`: auto mode が classifier へ問い合わせる直前に発火。`next(e)` はサーバ判定またはローカル classifier 判定を返す
- auto mode 判定のモック実装: 2.1.332 は auto mode リクエスト body に `safeguards: [{ type: "dangerous_tool_use", classifier_context: {…} }]` を付け、応答 `message_delta` の `delta.safeguard_results` (`[{ type: "dangerous_tool_use", status: { type: "available", tool_uses: { <tool_use_id>: { type: "evaluated", outcome: "flagged" | "not_flagged", explanation? } } } }]`) で判定を受け取る。このスキーマは Claude Code 実行ファイル内文字列から抽出したもので、実サーバ応答での確認は未実施

## 未確認事項

- teammate からのツール呼び出し (M10 は subagent のみ実施)
- M19・M20 の auto mode における配置順、および実 ccmsg daemon が生成する封筒・`agent.send` での配置順 (本検証では試験用スクリプトで同形式を再現)
- M20 の `turn.start` hook が 3 秒を超過した場合の挙動
- 実サーバ側 classifier による判定 (本検証はモック判定のみ)
- 8 MiB 超の append、マルチバイト文字 (日本語等) の append、subagent (`agentId` 付き) への大サイズ append
- 実モデルのコンテキスト上限・API リクエストサイズ上限に達する append 時の挙動
- auto mode で subagent が報告を返す際、ローカル classifier (`security monitor`) 向けリクエストが発生するケースがあった (モック応答との不整合でリトライした回)。判定対象の詳細は未調査

## 実用的な示唆

- **M10**: permission 判定を通しつつ mod で自前応答するには、`$.tool.register` でツールを登録し `tool.call` ではなく `tool.run` hook で応答する (`f4`)。DR-0039 Alternatives 表の「permission を通しつつ自前応答する手段なし」は 2.1.332 では解消している
- `f4` では allow ルール未設定時に `default` mode で毎回ダイアログが出るが、`mcp__<plugin>__<name>` の完全一致 allow ルールを入れれば `default` / `auto` 双方で判定をバイパスできる (DR-0066 K12 の前提成立)
- **M19・M20**: 停止中本体は append 後にどの経路で起床させても初回リクエストへ append が搭載される。待機中 teammate・終了済み subagent は起床後の `turn.start` で append すれば初回リクエストへ搭載される (`turn.step` では間に合わない)。いずれも配置順は append が起床文より先
- **M14**: モック API 向けリクエストでは 8 MiB まで欠損なく append 可能。DR-0066 Q7 の退避サイズ上限を決める制約は append API 側ではなく、モデルコンテキストへの積載許容量側にある (append 行は以降の全リクエストへ残り続ける点に留意)

## 検証の詳細

- 試験用プラグインの hook 構成: `session.start` (ツール登録)、`tool.check` / `tool.judge` (`next(e)` 結果を記録して返却)、`classic.PreToolUse` / `classic.PermissionRequest` (記録して `next`)、パターン別 `tool.call` / `tool.run`、M14 用ツール `ap` (`tool.call` 内で n bytes を `$.session.append` 後に `next` なしで応答)
- ダイアログ出現判定: 10 秒以内にモック API へ次リクエストが来ず TUI に `Do you want to proceed?` が表示されることで検出し、Enter (Yes) または `3` (No) で応答した
- モック API は Claude Code 2.1.332 のリクエスト形式に合わせ以下を実装した: `messages` 内の `role: "system"` message を指示読み取り対象外にする、呼び出しごとに `tool_use` ID を一意にする (重複すると Claude Code が `tool_result` を `[Tool use interrupted]` へ修正するため)、auto mode の subagent には `SubagentHandback` を呼ばせる (呼ばないと報告催促リクエストが繰り返されるため)
