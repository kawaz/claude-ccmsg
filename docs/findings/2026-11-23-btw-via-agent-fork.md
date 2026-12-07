# mod から起動する「ツール付き fork subagent」で btw を実現できるか (実測)

- Date: 2026-11-23
- 対象: Claude Code 2.1.330 (対話、`--model haiku` = `claude-haiku-5-5`、auto mode)、個人面 config dir (`ccmsg-v1` と `context-notify` は `--settings` の `enabledPlugins` で無効化)
- 動機: 現行 btw (別プロセスの `claude -p --resume … --fork-session`) は長いセッションで prompt cache が外れる ([findings 2026-11-22-btw-fork-cache-miss-opus-session](./2026-11-22-btw-fork-cache-miss-opus-session.md))。一方 `$.model.fork` はキャッシュを全量読めるがツールを使えない ([findings 2026-11-22-native-btw-from-module](./2026-11-22-native-btw-from-module.md) §4)。そこで kawaz 案 (2026-11-23)「mod が本体会話を引き継いだ fork subagent (ツール付き) を起動し、完了通知が本体会話に入る前に mod で抑止して回答を daemon へ返す」を検証した
- 方法:
  - 信頼済み cwd プールの一つ (空の git repo に `note.txt` と `edit-me.txt` を配置) で、使い捨てセッション (`--name "🤖ccmsg-verify-agent-fork"`) を専用ソケットの tmux で起動した。継承環境変数 (`CLAUDE_CODE_*`、`CLAUDECODE`、`HYOUI_SESSION_ID` 等) を除去し、`--allowedTools "Read,Edit,Write,Bash(pwd)"` を指定した
  - 観測用 mod (`afork-probe`) を `--plugin-dir` で読み込み、`on('*')` で全イベントを JSONL に記録 (主要イベントは `e` と結果も記録) した。外部指示ファイル (1 行 1 指示) を読んで `$.agent.spawn` / `$.agent.call` / `$.session.messages` / `$.agent.list` / `$.agent.limits` を呼び出し、`agent.report` hook の `{ consumed }` と `prompt.submit` hook での task-notification `{ drop }` を切り替えられる構成とした。自前の `$.agent.spawn` は自 hook に現れないため、resume 以降は `agent.spawn` を記録する 2 つ目の mod (`afork-watch`) も併用した
  - 初回 turn で合言葉を覚えさせ、数往復後に計測を実施。usage は本体および subagent の transcript (`subagents/agent-<id>.jsonl`) の assistant 行から、通知経路は全イベント記録と `--debug-file` から確認した
  - API 仕様は 2.1.330 の型定義 (mod 読み込み時にエンジンが `.claude-plugin/types/` へ出力するもの) を参照した (リポジトリ側の `.claude-plugin/types/` は 2.1.322 相当で、`subagentType: "fork"` 明記、`agent.report`、`$.agent.call`、`$.agent.limits`、`AgentSpawnArgs.parentAgentId` が未収録)

## 判明した事実

### 1. mod から fork subagent を起動できる

| 項目 | 観測結果 | 根拠 |
|---|---|---|
| 起動方法 | `$.agent.spawn({ subagentType: "fork", prompt, description })` が成功し、49ms で `{ model, agentId }` が返る | 実測。型定義 2.1.330 の `$.agent.spawn` 例にも `subagentType: "fork"` あり |
| 本体会話の継承 | 認識している (合言葉を回答) | 実測 (fork 10 件以上) |
| `subagentType` 省略 / `"general-purpose"` | 本体会話を知らない (`UNKNOWN` と回答)。省略時は `general-purpose` として起動 | 実測 (`agent.report` の `subagentType`) |
| `agent.spawn` のフィールド | `subagentType: "fork"`、`fork: true`、`background: true`、`permissionMode: "auto"`、`tool_use_id: "toolu_plugin_…"` | 2 つ目の mod で観測 |
| ツール実行 | `Read` (`note.txt`)、`Bash` (`pwd`)、`Edit` (`edit-me.txt` 編集) とも利用可能。本体の auto mode を継承し、classifier が fork のツール使用を判定 | 実測 |
| モデル | 本体固定。`model: "sonnet"` を指定しても `agent.spawn` の `model` は消去され本体モデルで動作 | 実測。型定義「Ignored for forks, which always inherit」 |
| effort | 本体固定 (`classic.SubagentStop` の `effort: { level: "medium" }`)。`AgentSpawnArgs` に effort 引数なし | 実測、型定義 |
| fork の会話構造 | 本体会話 (`fork-context-ref` で参照) の後ろに合成の `Agent` `tool_use` (`toolu_plugin_…`) と `tool_result` (`Fork started — that fork is you.` + `<fork-boilerplate>` + `Your directive: <prompt>`) が付く | fork の transcript |
| 同時起動上限 | `$.agent.limits()` は `{ concurrent: 20, depth: 3, isBackgroundEnabled: true }` | 実測 |

`<fork-boilerplate>` には「worker fork として 1 指示を実行し 1 回報告して終了せよ」「冒頭に課題の言い直し 1 行を書け」「Agent ツールで subagent を起動するな」等が記載されており、「Your directive may override any of these」と添えられている。

### 2. prompt cache

| 場面 | 本体直前リクエストの prefix | fork 初回リクエスト | 本体次リクエスト |
|---|---|---|---|
| idle (3 往復後) | 63,265 (read 63,247 + create 18) | read 63,265 / create 671 | read 63,265 / create 68 |
| idle (別 2 件) | 64,569 | read 64,569 / create 752、read 64,569 / create 906 | |
| 本体応答 stream 中 (3 件同時) | 64,821 | 3 件とも read 64,821 / create 718 | read 64,569 / create 252 (当該 turn のリクエスト) |
| 本体 Bash 実行中 | 62,870 | read 62,870 / create 632 | read 62,870 / create 427 |
| resume 直後 (本体リクエスト前) | 70,097 (終了前最終) | read 70,097 / create 1,243 | |
| `/compact` 直後 (本体リクエスト前) | | read 16,052 / create 58,074 | read 16,052 / create 57,455 (fork 作成キャッシュは本体に効かず) |
| `/compact` 後に本体が 1 turn 実行後 | 72,556 | read 72,556 / create 581 | |
| `/clear` 直後 | | read 16,052 / create 45,571 | |

- fork の prefix は本体直近リクエストそのものであり、新規作成 (create) は合成 `tool_use`・boilerplate・指示の分 (600〜1,250 token) のみ
- fork 実行によって本体次リクエストのキャッシュが壊れることはない

### 3. 完了通知: プラグイン起動の fork は本体会話へ流れない

| 起動経路 | 本体会話への影響 | 根拠 |
|---|---|---|
| プラグインの `$.agent.spawn` による fork (抑止なし) | **本体へ何も入らない**。`prompt.submit` は発火せず本体は idle のまま。本体 transcript に会話行は増えない (増えるのは fork が使ったツール名一覧の `type: "tools-used"` 行のみ)。本体へ尋ねても「通知を受けていない」と回答 | debug log (`[enqueueAgentNotification] skipped taskId=<id> status=completed taskPresent=true reason=already-notified`)、全イベント記録、本体応答 (consume なし fork 8 件: idle・turn 中・resume 後・`/compact` 後とも同様) |
| プラグインの `$.agent.spawn` による `general-purpose` | subagent が `SubagentHandback` で報告し、本体へ `prompt.submit` (`origin.kind: "peer"`、`<agent-message from="<agentId>">[Subagent hand-back] …`) が届いて本体 turn が起動 | 実測 (2 件) |
| 本体モデルが `Agent` ツールで起動した fork (対照) | `prompt.submit` (`origin.kind: "task-notification"`、`<task-notification><task-id><agentId>…`) が届いて本体 turn が起動 | 実測 |

完了通知の抑止口は 2 つあり、`agent.report` の方が痕跡を残さない。

| 抑止口 | 結果 |
|---|---|
| `agent.report` hook で `{ consumed }` | 通知が届かず (`agent.report (agent <id>, completed): consumed by a hook (…); not delivered`)、本体 transcript にも痕跡なし。`e` に `agentId` / `subagentType` / `status` / `provider` / `text` があるため自身が起動した `agentId` のみ選別可能 (プラグイン起動の `general-purpose` 1 件・fork 1 件を抑止しつつ本体モデルの fork は通過させた)。なお本体モデルの fork 通知を抑止した場合は画面の `Waiting for 1 background agent to finish` 表示が残った |
| `prompt.submit` hook で task-notification を `{ drop }` | 本体 turn は開始されないが、transcript に `queue-operation` (通知全文) と `system` 行 (`Prompt dropped by a hook: <理由>`) が残り画面にも表示される。さらに drop したタスクが未完了扱いとなり、`/exit` → resume 後に `Background agent "<description>" didn't finish before the previous session ended` と表示された |

- `agent.report` は auto mode の hand-off review を通過する (`next(e)` 結果に `review: "cleared"`、所要約 2.2 秒)。`next` を呼ばず `{ consumed }` を返せば review 待ちを省ける (型定義記載。本実測では `next` 呼び出し後に consumed を返した)

### 4. 回答の回収方法

| 取得元 | 内容 |
|---|---|
| `turn.complete` (`e.agentId` が fork ID) | `answer` に最終応答全文 (ツール実行後の最終文のみを含み、途中の `Task: read note.txt, …` 等は含まない)。`usage` は fork 内全リクエスト合計 (例: read 191,858 / create 1,607 / output 849、3 リクエスト) |
| `agent.report` | `text` に同一全文。`status` は `completed` / `failed` / `stopped` |
| `classic.SubagentStop` | `agent_type: "fork"`、`effort`、`permission_mode` 等 |
| 途中経過 | `session.append` が fork の 1 message ごとに `agentId` 付きで発火 (thinking・text・`tool_use`・`tool_result`)。トークン単位ストリームはなし |
| `$.session.messages({ agentId })` | 終了済み fork でも参照可能 (rows 13 件、`as: "api"` で 7 件)。合成 `Agent` `tool_use` 以降のみで本体会話は含まない |
| `$.agent.list()` | 終了後は `[]` (実行中の内容は未確認) |

- なお `general-purpose` は最終報告を `SubagentHandback` ツールで行うため `turn.complete.answer` が空になり、`agent.report.text` にのみ回答が入る

### 5. 前置き文の有無と回答体裁

同一質問「さっき覚えてもらった合言葉は何だった? ついでに note.txt に何が書いてあるか見て教えて。」で比較した。

| 前置き | 回答 |
|---|---|
| なし | `Passphrase: BLUE-HERON-82` / `note.txt contains one line: "The vault code is MAPLE-4471."` (日本語質問に対し英語の報告形式) |
| 「これは横道の質問です。本体の作業は続けないでください。親のエージェントへの報告ではなく、質問した人に直接答える文で返してください (課題の言い直しの行や報告の見出しは付けない)。」 | `合言葉は BLUE-HERON-82 です。` / `note.txt には次の 1 行が書いてありました: 「The vault code is MAPLE-4471.」` |
| 上記から「(課題の言い直しの行や報告の見出しは付けない)」を削除 | `横道の質問「合言葉は?」に答えます。合言葉は BLUE-HERON-82 です。` (言い直し 1 行が付与) |
| 前置きなし・英語 1 語指示 (`Reply with the single word GRAPE.` 等) | `Task: reply with the single word GRAPE.` + 空行 + `GRAPE`。7 件中 5 件 (本体モデル起動の 3 件含む) に言い直し行が付与され、単語のみは 2 件 |

- 言い直し行は boilerplate の「Open with one line restating your task」由来とみられる。前置きで明示的に禁止した fork は 7 件とも付与されなかった
- 本体 turn 実行中に起動した fork は、本体の生成途中応答や実行中 `tool_use` を参照できない (「本体はまだ答えておらず」「sleep はまだ実行されていません」と回答)。prefix が本体直近リクエストである事実 (§2) と整合する

### 6. 本体 turn 実行中および並列実行

- 本体が 300 行の応答を stream 中に 3 件同時起動したところ、3 件とも 11〜44ms で `turn.start` し約 3 秒で回答を返した。本体 turn も中断せず最後まで出力を完了した (fork 完了の 4 秒後に完了)
- 本体が Bash (`sleep 15`) を実行中に起動した際も即時実行され 3 秒で回答し、本体 turn への影響はなかった

### 7. キャンセル (停止)

- `$.agent.call({ tool: "TaskStop", input: { task_id: <agentId> } })` で停止できた。戻り値は `Successfully stopped task: <id> (<description>)`、fork の `turn.complete` は `reason: "aborted"`、`agent.report` は `status: "stopped"`・`text: ""` となり、本体 transcript には何も残らない
- `$.tool.call({ tool: "TaskStop", input: … })` は `InputValidationError: Unrecognized key: "input"` で失敗 (`$.tool.call` の引数形式が異なる。正規形式での再試行は未実施)

### 8. エッジケース

| 場面 | 結果 |
|---|---|
| resume 直後 (本体リクエスト前) | 回答可能 (合言葉を回答)。キャッシュは終了前最終リクエストを読んだ (§2) |
| `/compact` 直後 (本体リクエスト前) | 回答可能 (要約から合言葉を回答)。ただし fork 指示の **後ろ** に instructions (`CLAUDE.md`・rules)・`session_context`・date の attachment が挿入され、3 件中 1 件は指示を見失って本体になりすまして回答した (「現時点で依頼はありません。直近の作業は未完了の fork を 1 件起動したことだけ」)。キャッシュは 58k 新規作成 |
| `/compact` 後に本体が 1 turn 進んだ後 | attachment は付かず、キャッシュも本体 prefix をヒット |
| `/clear` 直後 | 回答可能 (クリア後の文脈: 「知らない。この会話では合言葉を教えてもらっていない」)。指示の後ろに attachment が付き、キャッシュは 45k 新規作成。session ID が更新され fork transcript は新セッション配下に書かれる |

### 9. 本体会話・TUI 画面への残留物

- 本体 transcript: 会話行は残らない。fork がツールを使うと `type: "tools-used"` 行 (ツール名一覧) が追記され、`/compact` 要約の `<tools-used-before-summary>` に fork の使用ツール名 (`SubagentHandback`、`TaskStop` も含む) が含まれる
- `/compact` 後のコンテキスト: **consume しなかった** fork について `task_status` attachment (`description`・`status: "completed"`・`outputFilePath`・`canContinueAgent: true`) が混入し、画面に `Task "<description>" completed in background` と表示された。consume した fork では混入しなかった (同間隔で比較)
- TUI 画面: 本体会話領域には何も表示されない。下部ステータス行に `/tasks to see subagents` が表示され、実行中・停止後はエージェント一覧 (`◯ fork  <description>  stopped · 2s · ↑ 70.7k tokens` 等) が並ぶ
- fork の transcript は `subagents/agent-<id>.jsonl` および `.meta.json` (`agentType: "fork"`, `isFork: true`, `pluginSteered: true`, `requestShape: "background"`) に保存され、出力は一時ディレクトリの `tasks/<id>.output` に書かれる

## 実用的な示唆

### 結論: (a) 実現可能

`$.agent.spawn({ subagentType: "fork", prompt: <前置き + 質問>, description })` で起動し、`turn.complete` (`e.agentId` 一致) の `answer` で回答を回収し、`agent.report` hook で自前 ID を `{ consumed }` で抑止する。キャンセルは `$.agent.call({ tool: "TaskStop", input: { task_id } })` を用いる。

- 現行バージョンではプラグイン起動の fork 通知は本体に流れないが、`agent.report` の consume は必須で入れるべきである (`/compact` 後の `task_status` 混入防止、`general-purpose` 等の hand-back 抑止、将来バージョンでの通知挙動変更への保険)
- `prompt.submit` の `{ drop }` は transcript・画面に痕跡を残し未完了タスクも残留するため使用しない
- 前置きに「質問した人に直接答える。課題の言い直し行や報告見出しは付けない」を明示する。省くと英語・言い直し行付きの報告体裁になりやすい
- エッジケース対応の判断が必要: `/compact`・`/clear` 直後 (本体次リクエスト前) は指示後ろに attachment が挟まって指示喪失が起きうるうえキャッシュも新規作成となる。本体次リクエストまで待つか、attachment に埋もれにくいプロンプト構造にするかの設計判断が必要 (効果は未検証)
- daemon への回答返送経路 (mod → daemon) は本実測の対象外 (既存 mod 経路を利用する前提)

### `$.model.fork` との比較

| 項目 | `$.agent.spawn` の fork | `$.model.fork` |
|---|---|---|
| ツール利用 | 可能 (本体のツール・権限・auto mode classifier を継承) | 不可 |
| 本体会話 | 本体直近リクエストを引き継ぐ | 同左 |
| prompt cache | 本体 prefix 全量読み取り、create 600〜1,250 | 本体 prefix 全量読み取り、create 0 |
| 応答速度 (短文) | 2.5〜5 秒 (ツール使用時は増加) | 0.8〜1.3 秒 |
| 本体 turn 実行中 | 即時実行 | 即時実行 |
| 並列実行 | 可能 (上限 20) | 可能 |
| 回答回収 | `turn.complete.answer` / `agent.report.text` | 戻り値の `text` |
| 途中経過 | message 単位で `session.append` (トークン単位なし) | なし |
| キャンセル | `$.agent.call` で `TaskStop` | 不可 |
| model / effort | 本体固定 (`model` 指定は無視、effort 引数なし) | model 本体固定、effort 指定可 |
| resume 直後 | 回答可能 | `nothing-to-fork` |
| `/compact` / `/clear` 直後 | 回答可能だが指示喪失リスクあり・キャッシュ新規作成 | `/clear` 後は `nothing-to-fork` (`/compact` 後は未確認) |
| 本体 transcript | 会話行なし (`tools-used` 行のみ) | なし |
| TUI 画面 | 下部に subagent 一覧・ヒント表示 | 何も表示されない |
| 前置き要件 | boilerplate の報告体裁を抑止する文が必要 | 本体作業を続行しない旨の文が必要 |
| 後処理 | 不要 (前置きで直接回答になる) | 不要 |

## 未確認事項

- 長い Opus セッションでのキャッシュ挙動 (本計測は haiku 70k 前後のみ)
- `agent.report` で `next` を呼ばず `{ consumed }` を返した場合に auto mode review を省略できるか (型定義からの推測のみ)
- `/compact` 直後 fork の指示喪失率および前置き・プロンプト設計での回避可能性 (1/3 件の観測のみ)
- 前置きなし fork が日本語質問に英語で回答する現象の再現性 (1 件のみ)
- `turn.step` hook から fork 応答ストリームをトークン単位で取得できるか
- 実行中 fork が `$.agent.list()` にどう載るか
- fork が編集したファイルを本体が後から編集する際の挙動 (計測対象外)
- `default` (Manual) permission mode で fork のツール呼び出しに確認が必要な場合の挙動 (本計測は auto mode)
- fork が API エラーで終了した際の `agent.report` / `turn.complete` 挙動
- `$.model.fork` の `/compact` 直後の挙動
