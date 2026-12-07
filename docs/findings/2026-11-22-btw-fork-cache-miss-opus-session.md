# 長い Opus セッションで btw fork の prompt cache が外れた原因 (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330、ccmsg 0.323.0 (DR-0064 適用後。btw の fork はユーザの起動コマンドによる print 起動)、llm-gateway (`unstable`、ns `personal`)
- 動機: v0.323.0 適用後、Opus 5.5 セッション S (1M context、起動引数 `--model opus --effort high`、途中で webui の継続上書きにより effort を `medium` に固定) で btw を 3 回実行した。3 回とも fork が system と tools 分 (15,396) しかキャッシュを読めず、会話分 (51〜53 万) を書き直した。effort・起動引数・model 表記のうち何が原因かを切り分けた
- 方法:
  - S の transcript (`api-request` / `api-request-blob` / `api-request-shape` および assistant 行の `usage`)、`daemon.log`、llm-gateway のログおよび thinking 出所記録を読み取った (S への送信は一切なし)
  - **fork のリクエストを upstream に送信せずローカル記録した**: `--settings` で `env.ANTHROPIC_BASE_URL` を `127.0.0.1` の記録用サーバへ向け、リクエスト本文と beta ヘッダのみを保存して 400 を返した (user settings の `env` が base URL を決定するため、プロセス環境変数では変更できない)。`--no-session-persistence` により transcript は作成しない。記録本文は照合後に削除した
  - `api-request-blob` 行は、本体が送信した message のうち transcript の行から再構築した形と異なるもの (in-memory 固有の形) の実データである。fork リクエストの message と blob を 1 件ずつ照合した (`cache_control` を除外し、文字列 `content` は text block 1 件として扱った)
  - 使い捨てセッション (リポジトリ外の一時ディレクトリを cwd、`--name "🤖ccmsg-verify-btw-cache"`、haiku) で、effort と model 表記の影響をローカル記録と実送信の双方で計測した
  - 以下の「total」は `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` を指す

## 判明した事実

### 1. 原因: fork が transcript から再構築した履歴が本体送信分と途中で食い違う

S の fork (btw と同一引数、kawaz の起動コマンド経由) のリクエストは 803 message だった。本体の blob 251 件のうち 246 件は fork の message と完全一致し、差異があったのは以下の 5 件のみ。

| fork の message 位置 | 差異内容 | 本体 | fork |
|---|---|---|---|
| 1 (`SessionStart` hook の system message) | `output_config` の有無 | なし | `{"effort":"medium"}` (fork の per-turn effort マーカー、§3) |
| **173** (assistant、ccmsg の `permit` tool の `tool_use`) | `tool_use.input` の形式 | モデル出力のまま (配列フィールドが **JSON 文字列**) | 配列へ正規化済みの形式 |
| 297 (同上、2 回目の `permit`) | 同上 | 同上 | 同上 |
| 583 (user、turn 中に届いたユーザ入力) | text block の数と末尾 | 3 block | 4 block。fork 固有の差異ではない: 本体自身も後のリクエストでこの message を 4 block に差し替えて再送しており、本体の最新リクエストとは一致する (llm-gateway の `dump diff --kept` で確認。比較対象の本体行が差し替え前の古いものだった) |
| 785 (user、`ToolSearch` 結果) | block の数 | 1 block | 2 block (`Tool loaded.` の text が追加される) |

- transcript の assistant 行は、正規化後の `tool_use.input` を本体欄に保持し、モデル出力そのままの形式を別欄 `wireToolInputs` に保持している。本体セッションは後者を送り続けるのに対し、fork (`--resume`) は前者から履歴を組み立てていた。173 番目の `tool_use` は、モデルがツールスキーマを読み込まずに `permit` を呼び出し、配列フィールドを文字列で渡した回である (直前の thinking に「ToolSearch で schema を読むか迷う」と記録あり)
- **実質的な最初の不一致は 173 番目** (1 番目のマーカーの扱いは §3)。fork のキャッシュブレークポイントは末尾付近にしかなく、173 番目は末尾から 600 件以上手前のため、lookback (20 block) では本体が書いたキャッシュエントリに到達できず、read は system の区切りまで (15,396) に留まった
- この不一致は effort に依存しない。kawaz の 3 回の btw (12:51 `medium`、12:59 `medium`、13:00 `high`) はすべて read 15,396 であり、この説明と整合する (`high` の回は、本体が 12:48 以前に書いた `high` キャッシュが 1h TTL で残存していたはずの時刻だった)

### 2. 起動引数は影響していない

S の fork を引数の組み合わせを変えて記録した。基本形はいずれも `-p --resume S --fork-session --no-session-persistence --output-format stream-json --verbose --include-partial-messages --permission-prompts none --model claude-opus-5-5[1m] --effort medium`。

| # | 追加引数 | `system` | `tools` | `beta` | `messages` (fork 自身が末尾に追加する 1 件を除く 802 件) | その他 |
|---|---|---|---|---|---|---|
| 1 | なし | 基準 | 基準 | 基準 | 基準 | |
| 2 | `--session-id <新>` | 一致 | 一致 | 一致 | 一致 (末尾 1 件も一致) | |
| 3 | `--allow-dangerously-skip-permissions --permission-mode auto` | 一致 | 一致 | 一致 | 一致 (末尾 1 件も一致) | |
| 4 | `--add-dir <本体の一時ディレクトリ>` | 一致 | 一致 | 一致 | 一致 | 末尾 1 件から「Additional working directories removed」が消える。top-level の `safeguards` (サーバ側 classifier の文脈) が異なる |
| 5 | kawaz の起動コマンド (print 入力) | 一致 | 一致 | 一致 | 一致 | 4 と同一 |

- 作業ディレクトリ一覧は会話の 2 番目の message (`SessionStart` hook の system message) 内の環境セクションに記載されており、fork でも本体と完全一致し、重複や順序差はない。`--add-dir` の有無が影響するのは fork が末尾に追加する 1 件のみ
- `--permission-mode auto` は user settings の既定値でもあり、#1 の `safeguards` にも `permission_mode: auto` が入っていた
- `tools` と `system` は S の最新 `api-request-shape` (13:13、`TaskStop` 追加後) と一致した

### 3. model 表記と effort の伝播方式

kawaz 環境では `ANTHROPIC_DEFAULT_OPUS_MODEL=opus[1m]` (sonnet / fable も `[1m]`) が設定されており、`--model opus` は Claude Code にとって **未認識モデル (`opus[1m]`)** 扱いになる。

| `--model` | リクエストの `model` | `per-turn-control-2026-07-01` | `context-1m-2025-08-07` | `max_tokens` | `unrecognized_model` | fork 履歴の thinking |
|---|---|---|---|---|---|---|
| `claude-opus-5-5[1m]` (btw 指定) | `claude-opus-5-5` | あり | なし | 128000 | 出ない | 残る |
| `opus` / `opus[1m]` (本体と同一) | `opus` | なし | あり | 32000 | 出る | **すべて脱落** |
| `claude-haiku-5-5` | `claude-haiku-5-5` | あり | なし | 128000 | 出ない | 残る |

- S の `api-request` 行も `model: "opus"`、per-turn-control なし、`max_tokens: 32000` で、transcript の `perTurnEffort` は全件 `null` だった
- per-turn-control が有効な fork は、履歴先頭の `role: "system"` message に `output_config: {effort}` マーカーを付与する (値は transcript の `perTurnEffort` があればそれ、`null` なら fork 自身の effort)。effort を変更する場合は末尾に effort のみの system message を追加する
- 本体と同じ短縮表記 (`opus`) で fork すると履歴の thinking がすべて脱落する (記録上 0 件)。前回検証の A-a (`sonnet[1m]` でのキャッシュ外れ) と同型であり、DR-0060 §2 が正式モデル ID を渡す根拠になっている

### 4. effort 変更とキャッシュ (「同一モデルなら effort が違っても当たるか」)

| パターン | 観測条件 | 結果 |
|---|---|---|
| per-turn なし (S 本体、opus) | 12:48:34、継続上書きで top-level effort を `high` → `medium` | **read 15,396 / create 541,931** (会話分を全書き直し) |
| per-turn あり (使い捨て、haiku) | 本体 `high` の履歴を `--effort medium` で fork (先頭マーカーは `high` のまま、末尾に `medium` マーカー) | 全ヒット (83,888 / 0) |
| per-turn あり (使い捨て、haiku) | 先頭マーカーの値を `medium` に変更した fork | read 55,997 / create 27,891 (会話分が外れた) |
| per-turn 有無の混在 (前回 A-m、sonnet) | 本体 `sonnet[1m]` (per-turn なし、`low`)、fork `claude-sonnet-5-5` (per-turn あり、先頭マーカー `low`) | ほぼ全ヒット (84,958 / 84,960) |

- **「effort が違ってもキャッシュが効く」のは、per-turn effort が有効な場合 (Claude Code が認識する正式モデル ID で実行している場合) に限られる**。この場合、effort 変更は末尾のマーカーとして表現されるため前方一致が維持される。未認識エイリアスで動くセッション (S) では top-level effort で送るため、変更すると会話分キャッシュが外れる
- 先頭マーカー値と本体 top-level effort が一致していれば、per-turn の有無が異なってもキャッシュがヒットした (sonnet で 1 例)。S の fork の 1 番目マーカー (`medium`) は本体 effort (`medium`) と一致しているため、外れの原因は §1 の 173 番目と判断できる (Opus での単独確認は未実施)

### 5. 一次資料

- prompt caching (`platform.claude.com/docs/en/build-with-claude/prompt-caching`、「What invalidates the cache」表の **Effort setting**): 「Changing the `output_config.effort` value can invalidate message blocks, and on some models tool and system caches too … Setting effort explicitly to the model's default is equivalent to omitting it and does not invalidate. On models that support per-message effort, an effort change carried in a `role: "system"` message inside `messages` leaves the cached prefix intact.」
- 同表の **Thinking parameters**: 「The thinking configuration (mode, and `budget_tokens` in extended mode) is rendered into the prompt, so changing it always invalidates message blocks; tool and system caches are also invalidated on models that render the configuration ahead of them.」
- thinking (`…/build-with-claude/thinking`、「Thinking and prompt caching」): 「The thinking configuration and the resolved `effort` level are rendered into the prompt itself, so changing any of them changes the prompt. … Changing the effort value can invalidate message-level breakpoints on any model. On Claude Opus 5, Claude Sonnet 5, Claude Fable 5, Claude Mythos 5, and earlier models that support effort, changing the effort value can invalidate tool and system-prompt breakpoints too. Treat any thinking or top-level effort change as invalidating the whole cache. On models that support per-message effort, an effort change carried in a `role: "system"` message inside `messages` leaves the cached prefix intact.」
- prompt caching の「Cache storage and sharing」: 「Cache hits require 100 percent identical prompt segments, including all text and images up to and including the block marked with cache control.」。lookback は 20 block (同文書「How automatic prefix checking works」)
- preserved thinking の prefix check (`…/preserved-thinking/prefix-checks`): 「Changing, inserting, moving, or deleting an earlier message counts, whatever its role.」「The prefix check looks only at content, not at sessions, IDs, or users. The same content in a new request or a fork passes it.」。比較対象は `system` / `tools` / `messages` であり、`model` / `effort` / `metadata` 等のパラメータは含まれない

### 6. 影響していなかった要素

- gateway:
  - S と fork は同一経路 (`claude-zunsystem`)・同一解決後モデル (`claude-opus-5-5`) へ送信された
  - thinking の跨ぎ変換 (llm-gateway DR-0035) は双方とも非該当
  - キャッシュ TTL 書き換え (llm-gateway DR-0024) は本体 (`main`) が `ttl: "1h"`、fork (`claude -p`) が TTL 指定なし。TTL なしリクエストも 1h エントリを読み取れる (前回 B-d が同条件で全ヒット)
  - `thinking.display` は gateway が `summarized` に統一
- effort の取得元: daemon が btw に渡した `medium` は S の継続上書き値 (`spelledRunsAs` が継続上書き → セッション自身 → transcript の優先順で取得)。DR-0060 §2 の仕様どおり

## 未解明事項

- **fork の total が本体直前より約 3 万トークン少ない理由**: 173 番目以降に thinking が 157 件存在する (それ以前は 60 件)。173 番目の不一致で prefix check に外れた thinking を API がカウントしていないと仮定すれば整合するが、未検証。一次資料では Opus 5.5 の不一致時の挙動は「400 エラーかそのまま読ませる」であり、ドロップするのは `drop_block` 指定時のみとされる。外れた thinking がモデルに届いたかどうかも不明
- 1 番目マーカー (`output_config`) が Opus でもキャッシュに影響しないか (確認できたのは sonnet の A-m 1 例のみ)
- `--resume` が `wireToolInputs` を参照しないのが仕様か不具合か、また 785 番目の差異の由来
- 使い捨て Opus / Sonnet セッションでの実送信計測は未実施 (どの cwd でもユーザ instruction 群で 1 リクエスト 6〜8 万トークンになり、許容予算 2 万トークン程度に収まらなかったため、代替として S 自身の fork をローカル記録して直接比較した)

## 実用的な示唆

- btw の fork は `--resume` による transcript からの履歴再構築に依存している。本体の送信内容と食い違う message が 1 件でも混じると、それ以降でキャッシュが読めない。食い違いが生じやすいのは、スキーマ未ロードのまま呼んだ MCP ツール、turn 中の割り込み入力、`ToolSearch` 結果であり、長いセッションほどキャッシュが外れやすくなる
- effort・model 表記・起動引数を調整してもこのキャッシュ外れは解消しない。model は正式 ID を渡す設計が正しい (本体と同じエイリアスを渡すと thinking がすべて脱落する)
- 未認識エイリアス (`opus[1m]`) で稼働中のセッションでは、webui から effort の継続上書きを行うたびに本体自身が会話キャッシュ全体を書き直す (本事例では 541,931 token を 1h キャッシュで再作成)
