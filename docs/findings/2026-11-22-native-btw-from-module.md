# Claude Code 組み込み `/btw` の module 利用可否と `$.model.fork` との比較 (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330 (対話、`--model haiku`)、ccmsg-v1 を読み込んだ個人面 config dir
- 動機: btw の fork (`claude -p --resume <sid> --fork-session ...`、DR-0060 / DR-0064) は transcript から再構築した会話が本体送信分と途中で食い違い、長いセッションで prompt cache が外れる ([findings 2026-11-22-btw-fork-cache-miss-opus-session](./2026-11-22-btw-fork-cache-miss-opus-session.md))。組み込み `/btw` を module から実行して回答を回収できれば fork が不要になるという案を検証した
- 方法:
  - リポジトリ外の一時ディレクトリ (`git init` 済み) を cwd に、使い捨てセッション (`--name "🤖ccmsg-verify-native-btw"`) を hyoui 端末で起動し、観測用 mod を `--plugin-dir` で読み込ませた。mod は `on('*')` で全イベントを JSONL に記録 (`command.run` / `classic.SubagentStop` / `http.fetch` / `ui.render` 等は `e` を含む) し、外部ファイルからの指示で `$.command.run` / `$.model.fork` / `$.prompt.submit` を呼び出して結果を同 JSONL に記録する
  - 初回 turn で合言葉を記憶させ、btw 回答が本体文脈を参照しているかを合言葉で確認した
  - usage は `--debug-file` の `Forked agent [<label>] finished: ... totalUsage: input=… output=… cacheRead=… cacheCreate=…` および `$.model.fork` 戻り値の `usage` から取得した。本体の usage は transcript の assistant 行から取得
  - `/btw` の内部実装は Claude Code バイナリ同梱 JS (`/btw` コマンド定義、side question 関数、`$.model.fork` 実装) を調査した
  - 公式ドキュメント: `code.claude.com/docs/en/interactive-mode` の「Side questions with /btw」

## 判明した事実

### 1. 組み込み `/btw` の挙動

| 項目 | 観測結果 | 根拠 |
|---|---|---|
| 種別 | `type: "local-jsx"`、`immediate: true` のコマンド。回答は端末のオーバーレイパネルに表示 | 実装 |
| 本体文脈の参照 | 参照する (合言葉を回答) | 実測 |
| transcript | 質問・回答ともに記録されない (`/btw` 行もなし) | 実測 (transcript を grep) |
| prompt cache | 本体直近リクエストのプレフィックスを全量読む。本体 1 turn 目 (read 13,176 + create 50,231) 後の `/btw` が read 63,407 / create 322 | 実測 (debug log) |
| 本体応答中の実行 | 可能。本体が長文を stream 中に composer から実行し、本体 turn と並行して回答 (read 71,745) | 実測。docs にも「Available while Claude is working ... except the reply Claude is still writing」 |
| ツール利用 | 不可 (全ツール deny、`maxTurns: 1`) | 実装、docs「No tool access」 |
| 連続質問 | 同一プロセス内の過去の btw 履歴 (最新 20 件) を毎回会話末尾に並べて送信。`x` で消去するかプロセス終了まで保持 | 実装、docs |
| resume 直後 | 回答可能。本体がまだ 1 回もリクエストしていなくても system prompt を再構築して送信し、キャッシュもほぼ全量読んだ (read 74,475 / create 2,622) | 実測 |
| キャンセル | 回答生成中の Esc で `side question settled: cancelled` | 実測 |

- 内部実装は `runForkedAgent` に本体の cache-safe パラメータ (system prompt・tools・会話履歴) を渡し、`skipTranscript: true` / `skipCacheWrite: true` / `querySource: "side_question"` で 1 回 completion を実行する仕組み。質問前に「これは side question であり本体は停止していない・ツールは使えない」旨の system-reminder が付与される
- パネル表示中はキー入力がパネルに奪われる (`c` コピー、`f` ツール付きバックグラウンド subagent へ fork、`x` btw 履歴消去、Space / Enter / Esc で閉じる)。composer へ入力するつもりの文字がパネルに吸われる (実測中、入力テキスト内のスペースでパネルが閉じた)

### 2. module から `/btw` を実行できるか

| API / 経路 | 結果 |
|---|---|
| `$.command.run({ command: "btw", args })` | 実行される。端末に「Prompt from the nbtw-probe plugin」と `/btw <質問>` 行が表示され、パネルに回答が出る。transcript には書かれない |
| 同上 (本体 turn 実行中) | **turn 終了まで待たされる** (debug `$.command.run (nbtw-probe): 52 chars queued`、パネル表示は turn 完了直後)。型定義にも「queued and run once the session is idle」 |
| `$.prompt.submit({ text: "/btw ..." })` | 拒否: `prompt.submit: submits a prompt to the model; a text beginning with / would run a command as the user; run one with $.command.run({ command }) (host check)` |
| composer 入力 + 端末 Enter (`$.prompt.fill` + hyoui Enter) | ユーザ打鍵と等価のため turn 中でも実行される (ユーザ打鍵で確認、fill 経由の一巡は未試行) |

### 3. module から回答を取得できるか

- `$.command.run` の戻り値には回答が含まれず、ユーザがパネルを閉じた時点で `{}` で resolve する (実測 17.9 秒、閉じるまで待機)。ユーザの composer `/btw` を hook した `command.run` の `next(e)` も同様にパネル終了時に `{ ref: 1 }` で resolve し、回答を含まない
- 回答本文が現れるイベントは **`classic.SubagentStop` の `last_assistant_message`** のみだった。フィールドは `agent_id` / `agent_type: ""` / `prompt_id` / `effort` / `agent_transcript_path` (実ファイルは作成されない) 等であり、**質問文も btw であることの識別子もない**。`$.model.fork` も同一形式 (`agent_type: ""`) の `classic.SubagentStop` を発火するため区別できない
- キャンセル時は `classic.SubagentStop` が発火せず、`command.run` は通常終了と同じ `{ ref: 1 }` で resolve する。完了とキャンセルの区別は `SubagentStop` の有無でしか判定できない
- API エラー時のイベントは未確認
- `ui.render` コンポーネントには btw パネルが現れない (`UserMessage` に `/btw <質問>` が現れるのみ)
- エンジンのリクエストは `http.fetch` op イベントを通過し、hook からリクエスト body を参照できる (レスポンス stream を hook から読めるかは未試行)

### 4. `$.model.fork` (同一基盤を module から呼ぶ API)

`$.model.fork({ prompt, effort? })` は `/btw` と同じ `runForkedAgent` を、本体メインスレッド直近リクエストのパラメータで呼び出す (`skipTranscript` / `skipCacheWrite`、全ツール deny、`maxTurns: 2`、`forkLabel: "plugin_model_fork"`)。戻り値は `{ isAnswered, text, usage, effort }` または `{ isAnswered: false, reason }`。

| 項目 | 観測結果 |
|---|---|
| 回答 | 本体文脈を踏まえる (合言葉を回答)。戻り値の `text` に全文が返る |
| 端末出力 | なし |
| transcript | 記録されない |
| prompt cache | 本体プレフィックスを全量読む。idle 時 read 63,729 / create 0、本体 turn 実行中 read 74,452 / create 0。本体側次リクエストのキャッシュも切れない (本体の read が伸び続けた) |
| 応答速度 | 0.8〜1.3 秒 (短文回答) |
| 本体 turn 実行中 | 即時実行される (本体 turn 完了を待たない)。本体が生成途中の応答は参照できない |
| 並列実行 | 2 件・3 件同時呼び出しでもすべて全キャッシュヒットで応答 |
| effort | haiku (per-turn effort 対応モデル) で `low` / `high` / 未指定の 3 件とも read 77,332 / create 4 |
| resume 直後 (本体リクエスト前) | `{ isAnswered: false, reason: "nothing-to-fork" }` |
| `/clear` 直後 | `nothing-to-fork` |
| モデル | 本体と同一モデルで実行 (変更不可) |
| キャンセル | 呼び出し側からの中断手段なし (signal 引数なし)。`aborted` になるのは fork を呼んだ hook 側 turn が中断されたとき (型定義) |
| ストリーミング表示 | なし (完了後に全文返却) |

- **turn 実行中の fork では、本体が現在応答しているユーザ発言の直後に質問が並ぶ**。前置きなしの質問 (「合言葉は?」) を投げたところ、回答の後に本体タスク (1 から順に数える) まで続行して 3,817 token 出力した (2 回の応答)。ccmsg の btw 前置き (`BTW_PROMPT_PREFIX`) を付けると質問のみに回答した (1 回の応答、8 token)。ただし「本体はいま何をしているか」に対しては「完了して待機中」と誤答し、turn 実行中であることは認識できなかった
- 組み込み `/btw` の前置きには「本体は止まっておらず独立に作業を続けている」旨が明記されている。ccmsg 側前置きにはこの文言がない

## 置き換えの可否

### 組み込み `/btw` を module から実行する案: 不採用

1. turn 実行中に質問できない (`$.command.run` は idle まで待機。turn 中に打てるのは composer 経由のみで、ユーザ入力経路を占有することになる)
2. 回答を確実に回収できない (`classic.SubagentStop` にしか現れず、質問との対応付けも btw 識別子もないため `$.model.fork` 等と混線する)
3. 端末操作を阻害する (パネルがキー入力を奪い、ユーザ入力がコピー・fork・履歴消去・終了に誤爆する。またユーザが閉じるまで `$.command.run` が resolve しない)
4. btw 同士の文脈が混ざる (同一プロセス内の過去 btw を毎回連結するため、DR-0062 §14「まとめて聞かない」方針と衝突し、端末でユーザが直接打った `/btw` とも混ざる)
5. ツールが使えない (`$.model.fork` と同様)

### `$.model.fork` へ置き換える案: 成立するがツール放棄の要否判断が必要

利点:

- キャッシュ外れが解消する (本体直近リクエストをそのまま流用するため、transcript 再構築時の `tool_use.input` 形式・`ToolSearch` block・モデル表記差が起きない)
- turn 実行中でも即座に回答でき、並列実行も問題ない
- 外部プロセス起動機構が不要になる (起動コマンドの print 起動、`sessions/<pid>.json` 行、SESSIONS の `Non-interactive`、fork 内の module / hook)
- 1 秒前後で応答が返る

欠点・新規要件:

- **ツールが使えない**。DR-0060 で挙がった「btw で一発指示して修正させる使い方」(kawaz 2026-11-22) ができなくなる。組み込み `/btw` も同制約で、公式 docs ではツールが必要な場合は background subagent への fork を推奨している
- 逐次ストリーミング表示 (DR-0060 §5) ができなくなり、完了後に全文が一括で届く
- キャンセル (`btw_cancel` / DR-0062 の `comment_btw_cancel`) ができない
- 本体が未リクエストの状態 (resume 直後・`/clear` 後) は `nothing-to-fork` で回答不能
- モデルは本体固定。effort は指定可能で、per-turn effort 対応モデルではキャッシュを維持する (非対応モデルでの挙動は型定義の remarks のとおり、本実測では未確認)
- daemon から module へ問い合わせて回答を受け取る経路を新設する必要がある (現行 btw は daemon が直接プロセス起動するため module を経由しない)
- 前置きに「本体は停止しておらず、turn 中であれば本体は引き続き回答生成中である」旨を追記する必要がある (turn 中 fork が本体作業を続行した問題への対策)
- module 非搭載セッションでは btw 不可 (fallback を作らない方針とは整合)

### DR-0062 段階 5 との関係

段階 5 は DR-0060 の「btw コマンド入出力契約と stream-json 解析」を維持したまま、記録・保存・配信をコメント構造へ統合する設計だった。`$.model.fork` へ移行する場合、据え置き予定だった箇所 (起動方式、逐次読み取り、`status: "canceled"`、`tool` 欄) が変わる一方、回答記録 (`author: "btw"`) や送信位置 (`sent.after_uuid`) の設計はそのまま流用できる。なお `$.model.fork` は本体直近リクエストを基準とするため、「少なくともここまで見て回答した」位置は daemon 問い合わせ時点の transcript 末尾ではなく、本体直近リクエストの会話末尾になる (turn 途中ならユーザ発言までで、本体の生成途中応答は含まない)。

## 未確認事項

- `$.prompt.fill` + 端末 Enter で `/btw` を実行する一巡 (ユーザの composer 打鍵のみ確認)
- 組み込み `/btw` が API エラーで終了した際のイベント
- `http.fetch` hook からレスポンス stream を読み取れるか (`$.model.fork` の逐次表示に応用可能か)
- per-turn effort 非対応モデル (本体がエイリアス表記で動くセッション) での `$.model.fork` の effort 指定とキャッシュ挙動
- 長い Opus セッション (`2026-11-22-btw-fork-cache-miss-opus-session` の S 相当) での `$.model.fork` のキャッシュ挙動 (本計測は haiku 短セッションのみ)
- docs 記載の「press `f` to fork ... into a background subagent」による fork が本体会話へ回答を戻すか (ツールが必要な btw の代替になりうるか)
