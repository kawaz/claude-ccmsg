# DR-0049: 翻訳比較タブに `ja(plamo)` を追加し、ブラウザから PLaMo 翻訳サーバへ段落を直接並列送信する

- Status: Accepted (2026-11-06、kawaz 裁定) — ✅ 実装済み (daemon の config `translate_plamo_url` と hello の `translate_plamo_url`、webui の `plamo-translate.ts` と翻訳タブ)
- Date: 2026-11-06

## Context

thinking / assistant 応答の翻訳比較タブ ([DR-0023](./DR-0023-daemon-local-translation.md)) では、`ja(host)` (macOS Translation.framework を daemon helper 経由で実行) と `ja(browser)` (Chrome Translator API) のうち利用可能な経路のみを並べている。しかし `host` は helper が直列実行であり 1 段落 1.4〜9 秒かかるため、長い thinking では待ちが積み上がる。

ローカルの PLaMo 翻訳サーバ (PLaMo 3 Translate 0.8B を `llama-server` で動かす `translate-server`、初回アクセス時に `caddy-app-proxy` が起動) を実 transcript の英文 15 段落で評価した ([findings 2026-11-06-plamo-translate-eval](../findings/2026-11-06-plamo-translate-eval.md))。速度は全項目で `host` の約 10 倍 (1 段落 0.1〜1.1 秒、15 段落 4 並列で約 2.5 秒)、誤訳のある段落は 15 中 6 件 (`host` は 9 件) だった。一方、個別段落では `host` が優れるケースもあるため、15 サンプルの段階で `host` を廃止せず比較可能にする。

## Decision

```mermaid
flowchart LR
  D["daemon (config: translate_plamo_url)"] -->|"user hello"| W["webui (ブラウザ)"]
  W -->|"1. GET /health (5s / 1回リトライ)"| P["PLaMo 翻訳サーバ (caddy CORS)"]
  W -->|"2. 空行で段落分割 → 最大4並列 POST /v1/chat/completions"| P
  P -->|"finish_reason: length"| S["文末/改行で2分割し再送"]
  S --> P
  P -->|"200 訳文"| C["メモリキャッシュ (512件) + 逐次表示"]
```

### 1. 目的

高速で読みやすい翻訳経路を既存経路と並べて比較タブに追加し、実運用で品質を比較できるようにする。増やしたくないのは、daemon 中継用の op・キュー・タイムアウト設計と、利用不可環境で出る不要なタブである。

### 2. 経路: ブラウザが翻訳サーバへ直接 fetch する

- webui が翻訳サーバの OpenAI 互換 API (`<url>/v1/chat/completions`) へ直接 POST する。daemon は fetch も中継も行わない
- CORS ヘッダ (GET / POST / OPTIONS、`Content-Type`) は翻訳サーバ前段 (caddy) が ccmsg の origin に対して返す。設定は翻訳サーバ側の責務とし ccmsg には持たない
- daemon 非経由のため、`host` helper の直列キューに縛られず段落単位の並列送信ができる

### 3. エンドポイントの伝達: daemon config と `hello`

- daemon config のトップレベルキー `translate_plamo_url` (http / https URL、既存 `*_url` キーと同一検証) にベース URL を設定する (例: `translate_plamo_url: "https://translate.kawaz-mbp.kawaz.jp"`)
- daemon は user role の `hello` 応答にのみ `translate_plamo_url` をそのまま返す (`terminal_gateway_url` と同方針)。`llm_*_available` と異なり URL 自体を渡すのはブラウザが直接 fetch するためである
- 未設定時は `hello` にフィールドを含めず、webui はタブを表示しない

### 4. 可用性判定

- webui は `hello` で URL を受け取ると `GET <url>/health` (タイムアウト 5 秒) を送信し、200 なら利用可能とみなす。失敗時は 1 秒後に 1 回だけ再試行する (cold start の 302 や起動待ちを 1 回で見限らないため)
- 確認処理は handshake をブロックせず並行実行する。接続ごとに一度「利用不可」へ戻してから再確認する (再接続先 daemon が未設定ならタブを消す)
- 利用不可の場合はタブを出さない (`ja(browser)` と同方針)

### 5. 翻訳単位とリクエスト仕様

- テキストを空行 (`\n\n`) で段落分割し、1 段落 = 1 リクエストとする。空段落以外は日本語段落も含めて一律送信する。PLaMo は日本語段落をほぼ壊さないため (評価 §1、reference の `local-translate`)、`browser` / `host` のような日本語判定スキップ前処理は置かない (kawaz 裁定)
- 同時送信上限は 4 本 (`llama-server` の slot 数)。超過分は webui 内で待機し、完了した段落から逐次表示する
- リクエスト body: `{"model":"plamo-3-translate","messages":[{"role":"user","content":<段落>}],"chat_template_kwargs":{"target_lang":"ja","form":"plain","glossary":[...],"context":"..."},"temperature":0,"max_tokens":<段落長に応じて>}`
- `glossary` (英語のまま維持する技術語: `Bash`、`jj`、`commit`、`push`、`daemon`、`session`、`transcript`、`hook`、`tool`、`worker`、`subagent` 等、`source` = `target`) と `context` (「Claude Code (AI coding agent) のセッションの thinking / 応答。技術文書。」) は `plamo-translate.ts` の固定定数として既定付与する (評価 §1.4 で識別子保持と係り受けが改善)
- `form` は `plain` 固定とし、文体切替 UI は持たない
- `max_tokens` は `段落の字数 / 2 + 128` (下限 256、上限 4,096)。1 slot の入出力上限 4,096 tokens に収めつつ訳文長に余裕を持たせる

### 6. エラーと途中切れ (`length`) への対処

- HTTP エラー・ネットワークエラー・レスポンススキーマ不一致・cold start の 302 は、1 秒待って同一 POST を 1 回だけ再送する。302 は `redirect: "manual"` で失敗として捕捉する (自動追従すると fetch が POST を GET へ変えて 404 になるため、評価 §3)。待機中は並列枠を解放する
- 再送後も失敗した段落は原文に「翻訳できなかった」印を添えて表示する
- `finish_reason: "length"` (HTTP 200 のまま slot 上限で打ち切り) の場合は、文末または改行の中央付近で 2 分割して再送し、2 つの訳を結合する (分割箇所が改行なら改行を復元し、空白なら詰める)。分割後も切れた・分割位置が無い・片方が失敗した場合は、切れた訳文に「途中で切れた」印を付けて表示する
- 1 リクエストのタイムアウトは 60 秒とし、ハングによる並列枠占有を防ぐ

### 7. キャッシュ

- `temperature: 0` で決定的なため、キー `(model, form, glossary と context のハッシュ, 段落原文)` で端末メモリにキャッシュする。他経路と同じ上限 512 件 (古い書込から破棄) とし、永続化はしない (再翻訳は 1 段落 0.1〜1 秒)
- 同一段落への並行リクエストは 1 リクエストへ合流する
- 失敗段落はキャッシュしない (サーバ復旧後に再試行可能にする)。`length` で切れた訳は決定的なためキャッシュする
- 翻訳結果は他経路と同じく TL 検索用の訳文レジストリへ段落単位で登録する

### 8. UI

- **対象バブル**: thinking / assistant 応答 / user プロンプト (別セッションからのメッセージ含む) / 許可依頼 / エージェント間メッセージ (`<cross-session-message>` / `<teammate-message>` / `<agent-message>` の relay、SendMessage、spawn プロンプト)。すべて同一のタブ構成と自動判定規則を使う
  - 許可依頼の翻訳対象は止められた行動・intent・コマンド説明のみ (コマンド本文・添付パス・「まとめて許可」のルール文は原文維持)
  - エージェント間メッセージの翻訳対象は本文のみ (ヘッダの名前・summary・channel ラベルと idle 通知行は原文維持)
  - 既定タブ判定には翻訳対象部分をすべて連結したテキストを渡す
- **足元ツールバー (`BubbleFooter`)**: 全吹き出し (応答・user・許可依頼・エージェント間メッセージ・ccmsg・thinking) で共通部品を使う。並びは左から `時刻 → 翻訳タブ → 付随ボタン` (応答・user・`comment_reply` 返信・btw 応答の md / source、応答の ☰)。右寄せの user 吹き出しのみ時刻を右端に置く
  - jsonl トグルは足元に置かず、全項目で右上に「jsonl ⭐」の組として配置する。右詰め user プロンプトのみ吹き出し右上の外側 (下端 = 本文枠上端、右端 = 本文枠右端) に置く (kawaz 2026-11-20、[DR-0058](./DR-0058-timeline-bookmarks.md) §3)
  - タブとボタンは hover ツールバー (`tl-msg-toolbar`) に入れ、通常時は `opacity` のみで隠す (領域を確保したままなので hover / focus で高さや時刻位置が動かない)。時刻は常時表示。タッチ端末 (`@media (hover: none)`) では常に薄く (`opacity: 0.45`) 表示する
  - ツールバーは折り返さない 1 行とし、時刻横に収まらない場合は足元行を折り返して時刻下に 1 行で置き、さらに幅を超える分は横スクロール (スクロールバー非表示) にする。TL 幅 30rem 未満 (スマホ) では組間・タブ左右余白を詰めて (☰ は除く) 横スクロールなしで収まるようにする。幅 390px でエージェント一覧を展開し TL が下限 17rem ([DR-0025](./DR-0025-workflow-drilldown.md) §6) まで狭まった場合も 1 行のまま横スクロールで端まで届く (kawaz 2026-11-23)
  - `ja(*)` 選択中は選択色を青ではなく琥珀 (警告系トークン) とし、訳文表示中であることをタブ色で示す (本文側には印を付けない)
  - thinking は fold 本文枠の直下に独立した足元行を持つ (時刻は summary 行が持つため省略し、fold 閉鎖中は summary に翻訳状態を出さない)
- **合体ボタン化**: 翻訳タブは隙間なく 1 枠に連結した合体ボタン (`.joined-buttons`、3 分割送信ボタン [DR-0062](./DR-0062-comments.md) §3 と共通規則) にする。外側角のみ丸め、区切りは縦線 1 本、左右余白は md / source と同じく詰める ([DR-0010](./DR-0010-timeline-markdown-rendering.md) §15)。md / source タブと隣り合う場合は別操作のため隙間を空けて分離する (kawaz 2026-11-25: 「2 つのボタンじゃなく合体ボタンにすべき」「翻訳ボタンもそうすべき」)
- **タブ順**: `original / ja(plamo) / ja(browser) / ja(host)`。高速・高品質な経路を先頭に、将来の廃止候補である `host` を末尾に置く
- **既定タブの自動選択** (thinking は fold 展開時、応答・許可依頼・エージェント間メッセージは描画時に判定): `ja(plamo)` が利用可能かつ英語段落が 1 つ以上あれば `ja(plamo)`、それ以外は `original`。user プロンプトはユーザ自身の文章のため既定は常に `original` とし手動切替のみ行う。`host` / `browser` は比較用であり既定にはしない
  - **英語段落の判定**: 本文 (中身の text segment 連結) から fenced code block (未閉鎖は末尾まで)、インラインコード、添付リンク (`[FILE<N>:<名前>](<添付の置き場のパス>)`)、`/` を 2 つ以上含む非空白トークン (パス)、`://` を含む非空白トークン (URL) を除外し、空行で段落分割する。「日本語文字 (ひらがな・カタカナ・漢字) + 英数字」が 20 文字以上あり、そのうち日本語文字比率が 2 割未満の段落を英語段落とする (記号・空白は分母に含めない)
  - **根拠**: PLaMo は日本語段落をほぼ壊さないため `ja(plamo)` へ倒すコストが低く、逆に英文段落が 1 つでも未訳だと読みづらい (kawaz 裁定)。20 文字下限は「OK」「Done.」等の短文だけで全体が訳タブに倒れるのを防ぐためである
  - 自動選択は可視範囲付近に来た時に 1 回だけ行う。ユーザが手動でタブを選んだ後は、`ja(plamo)` の `/health` が遅れて通っても自動で切り替えない
- **訳文の字間調整**: 訳タブ表示中のみ訳文要素 (`tl-translated`) に `text-autospace: normal` を適用し、英数字と和文の間を空ける (原文には当てない)。未対応ブラウザはそのまま許容し JS での空白挿入は行わない ([findings 2026-11-06-translation-text-autospace](../findings/2026-11-06-translation-text-autospace.md))
- 再接続で選択中経路が利用不可になった場合は `original` へ戻す (全経路共通)

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| daemon の op `translate` を拡張して daemon 経由で中継する (評価 §4 案) | 端末間キャッシュや tailnet 非直結端末対応の利点はあるが、daemon 側の op・キュー・タイムアウト設計が増える。ブラウザ直結を優先した (kawaz 裁定)。非到達端末では §4 判定によりタブが非表示になるのみ |
| `host` を PLaMo に置換する | 経路間の比較ができなくなる。廃止判断は実運用での比較後に行う |
| 翻訳サーバ URL を webui の `localStorage` に設定する | 端末ごとの手動設定が必要になり、daemon config の他エンドポイント設定と一元管理できない |

## Consequences

- 翻訳サーバ・tailnet・caddy CORS が無い環境ではタブが表示されないだけで他に影響しない
- caddy CORS は本番 ccmsg origin のみ許可するため、隔離 daemon (loopback 別ポート) の検証では origin 付与の中継を挟む必要がある
- `glossary` の効果は全件に保証されない (評価 §1.4 で一部悪化例あり)。実運用で調整する

## 関連

- [DR-0023](./DR-0023-daemon-local-translation.md) — 翻訳比較タブと host 経路
- [findings 2026-11-06-plamo-translate-eval](../findings/2026-11-06-plamo-translate-eval.md) — 速度・品質・302・4,096 tokens の評価
