# 対話セッションからの btw fork キャッシュと turn 中連続送信プロンプトの到達挙動 (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330、ccmsg daemon 0.310.0 (計測途中で 0.311.0 へ更新。btw 2 件は `btw_end:` ログのトークン数から取得)
- 動機: [DR-0062](../decisions/DR-0062-comments.md) (提案) の「受理の前に測ること」項目 1・2 の検証。(1) btw の fork ([DR-0060](../decisions/DR-0060-btw-mode.md)) が対話セッションの prompt cache を読めるか (ccmsg のツールは対話セッションのみ登録され `-p` fork には存在しない)、(2) turn 実行中にユーザ入力 (op `user_prompt`、[DR-0035](../decisions/DR-0035-user-input-via-composer-fill.md)) を連続送信した場合に transcript 上で連結されるか。あわせて、送信テキストが transcript に記録される際の正規化ルール (FAB の未確認表示を transcript 照合で消去する際の照合根拠) を確認した
- 方法: ccmsg の launch で使い捨て対話セッション 2 本を起動した (cwd は本リポジトリの jj workspace。中身は `main` と同一で、起動コマンドの信頼パス制約のためリポジトリ内に配置)。セッション A は `sonnet` / effort `low`、セッション B は `haiku` / effort `low`。双方とも ccmsg プラグイン読み込み済み・ccmsg ツールは deferred。ユーザ入力は user role で daemon `/ws` に接続する小スクリプトから `user_prompt` op を送信した (webui FAB と同経路)。transcript 行は `tail -F` に受信時刻を付与して記録した。btw fork は同梱の組み込み btw コマンド (`default-btw-command.sh`) に daemon と同形式の入力 (`BtwCommandInputSchema`、prompt は `btwPrompt`) を渡して実行し、標準出力 stream-json の `result.usage` を読み取った (daemon 0.310.0 が usage を出力しなかったため)。あわせて daemon の `btw_ask` op も A・B 各 1 回実行し、同一数値となることを確認した。リクエスト内容の比較には Claude Code が出力する `api-request` / `api-request-shape` / `api-request-blob` 行を用い、`--no-session-persistence` のみを外した診断用 fork も実行した
- 以下の「total」は `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`、「read」は `cache_read_input_tokens`、「create」は `cache_creation_input_tokens`

## 判明した事実

### 1. btw fork の prompt cache

#### 計測結果

| # | 元 | 状態 | fork に渡した model | fork 直前の元リクエスト total | fork の read / create |
|---|---|---|---|---|---|
| A-a | A | ccmsg ツール未ロード、履歴に thinking 1 件 | `sonnet[1m]` | 84,547 | 15,396 / 69,815 |
| A-a2 | A | A-a の直後にもう 1 件 | `sonnet[1m]` | 84,547 | 84,488 / 725 |
| A-b | A | `ToolSearch` で ccmsg の `say` / `send` を読み込み後 | `sonnet[1m]` | 84,960 | 84,488 / 1,230 |
| A-m | A | A-b と同一 | `claude-sonnet-5-5[1m]` | 84,960 | 84,958 / 897 |
| A-d | A (daemon `btw_ask`) | A-b と同一 | `sonnet[1m]` (daemon が渡した値) | 84,960 | 15,396 / 70,322 |
| B-a | B | ccmsg ツール未ロード、thinking なし | `claude-haiku-5-5` | 66,523 | 66,519 / 715 |
| B-b | B | `ToolSearch` で ccmsg の `say` / `send` を読み込み後 | `claude-haiku-5-5` | 66,979 | 66,975 / 819 |
| B-c | B | thinking 付き turn の後にもう 1 turn | `claude-haiku-5-5` | 67,896 | 67,892 / 819 |
| B-e | B | thinking + `tool_use` 応答の stream 中にユーザ入力がキュー入りし、turn 途中で取り込まれた後 | `claude-haiku-5-5` | 68,410 | 68,406 / 1,074 |
| B-d | B (daemon `btw_ask`) | B-e と同一 (元セッション最終リクエストの約 7 分後) | `claude-haiku-5-5` (daemon が渡した値) | 68,410 | 68,406 / 1,074 |

- **B ではすべての状態で fork が元セッションのキャッシュをほぼ全量読み取った** (read が元 total より 4 少ないのみ)。ccmsg ツールのロード前後、thinking 付き turn 後、turn 途中でのユーザ入力取り込み後いずれも同様
- **A で `sonnet[1m]` を渡した fork は 15,396 のみ読み、約 7 万トークンを書き直した** (A-a、A-d)。コストは 1 回約 0.44 USD (sonnet、5 分キャッシュ作成)。daemon の `btw_ask` も `sonnet[1m]` を渡しており (`daemon.log` の `btw_ask:` 行)、同数値となった
- **同じ A・同じ状態で `claude-sonnet-5-5[1m]` を渡すとほぼ全量読み取った** (A-m: 84,958 / 元 84,960)
- A-a2・A-b の 84,488 は元セッションではなく直前 fork (A-a) が作成した 5 分キャッシュのヒットである (2 回目以降は fork 同士で当たる)。元セッションのキャッシュは 1 時間 TTL のため、B-d は元セッション最終リクエストから約 7 分後 (fork 同士の 5 分キャッシュ失効後) でも全量ヒットした

#### tools 列の差異 (ccmsg ツールが fork に無い点) はキャッシュを切らない

- fork の `system` + `tools` 形状 (`api-request-shape` の `shapeHash`) は、いずれの fork でもその時点の元セッションと一致した
  - 未ロード時: 元・fork とも `tools` は組み込みツール + `DeferredToolPlaceholder` + 常時 MCP ツール。ccmsg ツール名は deferred 一覧の添付 (`attachment.type: "deferred_tools_delta"`) として会話内に含まれており、fork も同一文面を送信する
  - `ToolSearch` 読み込み後: 元の `tools` に `mcp__ccmsg-v1__say` / `send` が追加されて形状が変わると、fork の形状も同様に追従した。fork の `init` ツール一覧 (`system` / `init` の `tools`) には ccmsg ツールが無いにもかかわらず、リクエスト形状にはロード済み ccmsg ツールが含まれていた
  - 読み込み直後の元セッション側リクエストも 84,625 を読み取っており (total 84,960)、元セッション自身のキャッシュも切れていなかった
- fork は会話末尾 (新規質問の後) に system message 1 件を追加する: 「`# Environment update` / Additional working directories removed: (セッション一時ディレクトリ)」および「The following deferred tools are no longer available. Do not search for them — ToolSearch will return no match: mcp__ccmsg-v1__launch, …」。末尾追加のため先行プレフィックスの一致を壊さない
- 対話セッションは起動コマンドの `--add-dir` (セッション一時ディレクトリ) を持つが btw コマンドは持たない。この差も末尾 1 件に現れるのみで、会話先頭の環境セクション (`Additional working directories` 一覧を含む) は原文のまま送信された

#### `sonnet[1m]` の fork でキャッシュが切れた箇所

- `sonnet[1m]` の fork では毎回 stderr に `[claude-code:unrecognized_model] {"model":"sonnet[1m]","query_source":"sdk"}` が出力された (`claude-sonnet-5-5[1m]` と `claude-haiku-5-5` では出ない)。元の対話セッションは同じ表記 (`requestedModel: "sonnet[1m]"`) で動いているがこのログは出ない
- `api-request` 行から再構築した message 列 (元 47 件、fork 50 件) を比較すると、差異は 17 番目の 1 箇所のみだった。該当箇所は履歴内で唯一 thinking を持つ応答 (`thinking` + `tool_use`) であり、fork 側では thinking が落ちて `tool_use` のみになっていた。`claude-sonnet-5-5[1m]` の fork では 17 番目も元と一致した
- 不一致位置が末尾から約 30 件前だったため、fork のキャッシュブレークポイント (末尾付近) から手前の元ブレークポイントへ到達できず、read が `system` 区切り (15,396) に留まったと解釈できる (ブレークポイント位置は `api-request` の `cacheControl` で確認。15,396 が `tools + system` 分に一致することの直接検証は未実施)
- B (`claude-haiku-5-5`) には thinking 付き応答が 4 件あったが、すべて fork 側でも元と一致した

### 2. turn 中に連続送信したプロンプトの扱い

どの状態でも、連続送信した 2 件 (双方とも `user_prompt` 結果は `accepted`) は transcript 上で **連結されず 1 件 1 行** となった。違いは行種別と書き込みタイミングにある。

| 送信タイミング | Enter 直後 (module が Enter 送信直後) | 到達時 | ユーザ行の形式 | 行の `timestamp` | モデルへの渡り方 |
|---|---|---|---|---|---|
| 待機中 | (キューに入らない) | 即時 | `type: "user"`、`promptSource: "typed"`、`origin.kind: "human"`、`message.content` は文字列 | Enter 時刻 | 新しい turn の user message |
| ツール実行中 | `type: "queue-operation"`、`operation: "enqueue"`、`content` に本文 (1 件ずつ) | ツール結果の直後、同一 turn 内 | `type: "attachment"`、`attachment.type: "queued_command"`、`attachment.prompt` に本文、`origin.kind: "human"`、`commandMode: "prompt"`。続けて `queue-operation` の `remove` (`reason: "absorbed_mid_turn"`)。`type: "user"` 行は出ない | `enqueue` 時刻 (書き出しはツール結果後) | `tool_result` と同一 user message 内の個別 text block (`The user sent a new message while you were working:\n<本文>\n\nThis is how Claude Code surfaces …`) |
| 応答テキスト stream 中 | 同上 (`enqueue`) | turn 終了 (`turn_duration` 後) に `dequeue` が 2 件 | `type: "user"`、`promptSource: "queued"`、`origin.kind: "human"` が 1 件ずつ新しい単一 turn に入る | `dequeue` 時刻 (Enter 時刻ではない) | 単一 user message 内の 2 個の text block (先行 block 末尾に `\n` 付与) |

- 観測回数: ツール実行中 3 回 (2 件、3 件、3 件)、応答テキスト stream 中 3 回 (2 件、2 件、3 件)。このほか、ツール呼び出し応答 (`thinking` + `tool_use`) の stream 中送信が 2 回 (A で 2 件、B で 1 件) あり、いずれもツール実行中と同じ `queued_command` 形式になった (応答が `tool_use` で終わり、ツール結果後に取り込まれるため)
- いずれのケースでもモデルは 1 回の応答で両方へ返答した (「了解A\n\n了解B」)。transcript 上は別行でも、モデルには同一 turn・同一 user message 内に並んで渡る
- `@<パス>` を含むプロンプトは stream 中キューで前の 2 件とまとめられず、次 turn へ単独で入った (3 件送信で 2 件 turn + 1 件 turn)。該当行には `attachment.type: "already_read_file"` が付与された
- `queue-operation` 行は `uuid` / `parentUuid` を持たない ([2026-10-09-transcript-line-readers](./2026-10-09-transcript-line-readers.md) と一致)

### 3. 送信テキストの正規化 (書き換え)

送信テキストと transcript 記録値 (待機中は `message.content`、ツール実行中は `attachment.prompt`、stream 中は `message.content`。いずれも文字列) の比較:

| 送信テキスト | 待機中 | turn 中 (ツール実行中・stream 中とも) |
|---|---|---|
| 先頭に空白 3 個 | そのまま残る | 削除される |
| 末尾に空白 2 個と改行 2 個 | 削除される | 削除される |
| 複数行 (空行・行頭空白・タブ含む) | そのまま | そのまま (2 行目以降の行頭空白も保持) |
| 約 2,900 字・61 行 | 折り畳まれず全文一致 (`[Pasted text …]` にならない) | 同上 |
| `[FILE1:x.txt](/tmp/…)` | そのまま | そのまま |
| `@/tmp/…` | 本文はそのまま。別途 `attachment.type: "file"` 行が付き、ファイル内容がモデルへ渡る | 本文はそのまま。ツール実行中は添付行なし、stream 中は `already_read_file` 行が付与 |

- 待機中は末尾のみ削除 (`trimEnd`)、turn 中は両端削除 (`trim`) となる。中間の改行・空行・タブ・行頭空白は変更されない
- `queue-operation` の `enqueue` における `content` も両端削除後の文字列である
- **先頭に空白を含むテキストを turn 中に送信すると、`user_prompt` の結果が `unconfirmed` (約 3 秒タイムアウト) になった** (3 回中 3 回。テキスト自体は到達しており、待機中の同送信は `accepted`)。module 側の `samePrompt` (`hooks/prompt-send.ts`) が送信テキストを「完全一致または `trimEnd` 一致」でのみ照合しているため、turn 中の両端 `trim` 済みテキストと一致しないことが原因とみられる (module 側ログは未確認)
- 末尾空白のみの文、複数行文、長文、リンクを含む文は turn 中でも `accepted` だった

## 未解明事項

- `sonnet[1m]` を `-p` に渡すと履歴の thinking が脱落する内部理由。確認できたのは「`unrecognized_model` が出る表記で thinking が落ち、出ない表記では落ちない」という相関 (sonnet 1 セッション、haiku 1 セッション)。`opus[1m]` / `fable[1m]` など他の `[1m]` エイリアスでも同様かは未計測 (`unrecognized_model` は会話 resume を伴う実リクエスト時でないと出力されない)
- 表記を正式 ID に変えた際に 1M context window が維持されるか (`claude-sonnet-5-5[1m]` fork の `modelUsage.contextWindow` は未確認)
- `api-request-blob` の `hash` はテキスト以外の情報も含むとみられる。A-m fork の 1 番目 message は元と文面が完全一致しながら hash が異なったが、キャッシュは全ヒットした。したがって hash 一致はリクエスト文面一致の確実な代替指標にはならない (上記 17 番目の判定は hash に加え fork blob の内容 (`tool_use` 1 件) と read 値から判断した)
- `queued_command` 行がツール実行中キューでのみ発生するのか、他の割り込み (subagent 実行中、permission 確認中) でどう振る舞うか
- B-d で daemon が fork に渡した effort が `xhigh` になっていた (B は effort `low` で起動し、ユーザ入力 3 件に単発 effort `high` / `max` を付与していた)。daemon がどこから `xhigh` を読んだかは未調査
