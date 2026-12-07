# DR-0033: webui カラーシステム (少数の入力から全色を導出する 3 層構造 + テーマエディタ)

Status: Proposed
Date: 2026-09-08
Sponsor: kawaz「色のハードコードが嫌い。テーマカラーと数個の色を選んだらあとは全色が自動算出されて欲しい」「決めることは少なくしたい。選べる部分はカラーピッカーで調整し、テーマをガラッと入れ替えて見比べたい。動いている画面を見たまま触れるフローティングなツール」
関連: DR-0031 (トークンとカタログ。本 DR は §3 の色トークンを置換する)、`docs/design/design-tokens.md` (規約の正本、本 DR の Accepted で色の節を書き換える)、`docs/findings/2026-09-08-webui-color-inventory.md` (現状の棚卸し)、`docs/research/2026-09-08-color-theme-derivation.md` (手法調査)

## 1. 背景

棚卸し (`docs/findings/2026-09-08-webui-color-inventory.md`) で判明した現状の問題点は以下のとおり。

- `app.css` に hex 80 種が存在し、うちトークン定義ブロック外の生値が 15 種、`rgba()` の影 / overlay 9 箇所がトークン未定義
- `--muted` / `--ok` / `--err` / `--fg-error` は未定義で、`var(--ok, #4a8)` の fallback がテーマ非依存で常に効いている (8 箇所)。逆に定義済みトークンへの死んだ fallback が 12 箇所あり両者を判別できない
- 「成功」の役割トークンが無いため緑が 4 系統、琥珀が 5 系統、赤が 4 系統に分裂
- member 色の oklch 定数 (`0.96 0.03` 等) が 24 箇所にベタ書きされ、`.say` の色相 80 が 7 箇所に無名で散在
- avatar は `hsl()`、吹き出しは `oklch()` と同一 seed 由来で色空間が割れている
- markdown 装飾 (11 トークン) のみ `--md-surface` からの距離で導出済みであり、「入力から算出」の先行例となっている

根本原因は生値の多さではなく**役割 (semantic) の語彙表が無いこと**にある。語彙が無いためコンポーネントごとに値を発明し、テーマ側も追従できない。

## 2. 決定

### 2.1 3 層構造

```mermaid
flowchart TD
  L0["層 0: 入力 (theme input 8 個: brand h / neutral tint / 状態色 h x4 / 固定スロット h x2 / light-dark)"]
  L1["層 1: 段 (scale: --hue-1 ... --hue-12, 8 色相)"]
  L2["層 2: 意味名 (semantic: --bg / --surface / --border / --fg / --accent / --fg-error 等)"]
  Comp["コンポーネント CSS (意味名のみ参照、層 1 の直接参照を禁止)"]
  L0 -->|"段表 (§4) x ガマット制約で機械展開 (CSS 相対色構文)"| L1
  L1 -->|"役割ごとに段番号を固定 (§4 の表)"| L2
  L2 --> Comp
```

- 層 1 は 1 色相あたり 12 段 (`gray | brand | success | warn | error | info | self | user`) とし、**段番号と役割の対応を全色相で共通化**する (Radix Colors の設計)。`--gray-9` と `--error-9` が同じ役割 (solid 背景) なので、段番号を変えずに色相だけ差し替えられる
- 層 2 の意味名は §5 の語彙で閉じる。新規意味名は本 DR (または `design-tokens.md`) の語彙表に追加してから使用する
- 「色を決める」作業は層 0 の入力選択のみに限定する。段表 (L / C 設計値) はテーマエディタから触らせず、コントラスト保証を構造内に閉じ込める

### 2.2 算出は CSS ネイティブ (相対色構文) で行う

層 0 → 層 1 の展開は `app.css` 内の CSS 相対色構文で記述する。

```css
--brand-3: oklch(from var(--brand) var(--l-3) calc(c * var(--c-3)) h);
```

- JS が `:root` の入力変数 (`--brand` 等) を書き換えるだけで全段が再計算されるため、テーマエディタ (§7) の実装が極めて単純になる
- 相対色構文は既に運用実績がある (`--md-code-*` が `oklch(from var(--md-surface) …)` を使用し、主環境の iPad Safari / PC Chrome で正常表示。`@property` も Safari 16.4+ 前提でフォールバックなし)
- research ではビルド時生成 (Bun + culori) を第一候補としていたが、テーマエディタ (§7) の実行時編集要件を満たせないため不採用とした。残る「CSS 相対色」対「ブラウザ内 JS generator」では、`app.css` が値の列挙にならず「CSS を読めばテーマ構造が分かる」性質を保てる CSS 相対色を採用する (L / C 探索が本当に必要になるまで JS 生成は採らない)
- **ガマット**: CSS Color 4 の `oklch → sRGB` 変換は L と h を保って C を下げる方式であり research の推奨と一致する。§4.3 の C 係数表は最初から範囲内に収める設計とし、実測で濁る色相が出れば個別上限係数を下げる
- **コントラスト検査**: OKLCH の L 差は近似であり WCAG 2 保証そのものではない (最終 sRGB の相対輝度で決まる)。カタログ / テーマエディタ上で `getComputedStyle` から解決済み最終色を読み、意味名 bg / fg 対 (§5 の表) の WCAG 2 比を表示して閾値未満を警告する。Playwright visual 検証にも同じ検査を組み込む

### 2.3 light / dark

段表は light 用と dark 用の 2 組を持ち、段番号と役割の対応は同一とする。切替は `@media (prefers-color-scheme: dark)` を維持しつつ、テーマエディタやカタログでの比較用に `:root[data-theme="light|dark"]` を優先させる。

## 3. 層 0: 入力

| 入力 | 型 | 既定 | 備考 |
|---|---|---|---|
| `--brand` | oklch 色 | 現 `--accent` (`#2563eb`) 相当 | accent / focus / link / 選択の色相元 |
| `--neutral-tint` | 0〜0.03 | 0.01 | gray 段に brand の h を薄く乗せる C |
| `--hue-success` / `--hue-warn` / `--hue-error` / `--hue-info` | h (deg) | 145 / 80 / 27 / 250 | 慣習値。`info` は `brand` と独立 (brand を青に固定しない、kawaz) |
| `--hue-self` / `--hue-user` | h | 紫 (現 assistant-bubble 系) / 緑 (現 user-bubble 系) | 固定スロット (§6)。`user` は `success` と同 h・別段でよい (kawaz) |
| light / dark | 切替 | OS 設定 | §2.3 |

入力は計 8 個。テーマ (プリセット) はこの 8 個の組を JSON で表現する。

## 4. 層 1: 段表

### 4.1 段番号と役割 (全色相共通)

| 段 | 役割 | 典型用途 |
|---|---|---|
| 1 | アプリ背景 | ページの地 |
| 2 | 控えめな背景 | サイドバー、カード地、thinking の地 |
| 3 | 部品の背景 | 入力欄、通常の吹き出し |
| 4 | 部品の背景 (hover) | |
| 5 | 部品の背景 (active / selected) | |
| 6 | 控えめな境界 | 区切り線 |
| 7 | 部品の境界 | 入力欄の枠、吹き出しの枠 |
| 8 | 部品の境界 (hover / focus) | |
| 9 | solid 背景 | 塗りボタン、バッジ、say / エラーの吹き出し (§6.2)、`--cache-ring` |
| 10 | solid 背景 (hover) | |
| 11 | 控えめな文字 | 補助テキスト、状態表示の文字 (段 1〜5 の上に配置) |
| 12 | 強い文字 | 本文、見出し |

### 4.2 L の設計値 (暫定、実装時に現行トークンを基準に実測調整)

| 段 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| light | .995 | .98 | .955 | .93 | .90 | .86 | .80 | .72 | .60 | .55 | .48 | .22 |
| dark | .18 | .21 | .25 | .29 | .33 | .38 | .45 | .55 | .62 | .67 | .78 | .95 |

- 段 1〜5 は背景同士のため差を小さくし、5→6 と 8→9 で段差を付ける。段 11 / 12 は段 1〜5 上で文字コントラストを満たす L に配置する (目安: 12 と 1〜3 の L 差 ≥ 0.7、11 と 1〜3 の差 ≥ 0.45。合否は §2.2 の最終色検査で確認)
- 現行の light (`--bg` `#fff` / `--fg` `#1a1d23` / `--fg-muted` `#6b7280`) および dark (`#16181d` / `#e5e7eb` / `#9aa1ac`) が段 1 / 12 / 11 に対応するよう実装時に微調整する

### 4.3 C の係数 (入力の C に掛ける)

段 9 を頂点にした山型。gray は `--neutral-tint` を全段に一定で掛ける。

| 段 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 係数 | .05 | .1 | .2 | .3 | .4 | .5 | .65 | .8 | 1 | 1 | .8 | .5 |

dark では全段に ×0.85 を掛ける (鮮やかすぎると浮くため)。黄〜琥珀 (`h` 70〜100) は暗い段で sRGB 外に出やすいため、実測で濁る場合は色相ごとの上限係数を `design-tokens.md` に記録して引き下げる。

## 5. 層 2: 意味名の語彙

命名規則は `<役割>[-<状態>]` (状態は `hover | active | selected | disabled` の 4 種に限定)、色相付きは `<役割>-<色相名>` とする。

| 意味名 | 段 | 現行トークンとの対応 |
|---|---|---|
| `--bg` / `--bg-alt` | gray-1 / gray-2 | 同名 |
| `--surface` / `--surface-hover` / `--surface-active` | gray-3 / 4 / 5 | 新設 (入力欄・行の hover) |
| `--border` / `--border-strong` / `--border-focus` | gray-6 / 7 / 8 | `--border` |
| `--fg` / `--fg-muted` / `--fg-strong` | gray-12 / 11 / (12 をさらに L 側へ寄せた式) | 同名 |
| `--accent` / `--accent-hover` / `--accent-fg` | brand-9 / 10 / (9 上の文字 = white または gray-1) | 同名 |
| `--accent-surface` / `--accent-border` / `--accent-fg-muted` | brand-3 / 7 / 11 | 新設 (選択行・リンク) |
| `--<status>` / `--<status>-surface` / `--<status>-border` / `--fg-<status>` | `<status>`-9 / 3 / 7 / 11 | `status` = `success / warn / error / info`。`--danger` → `--error`、`--warn` は同名。未定義の `--ok` / `--err` / `--fg-error` を解消 |
| `--overlay` / `--shadow` | gray-12 の alpha (`oklch(from var(--gray-12) l c h / 25%)` 等) | 新設 (`rgba(0,0,0,…)` 9 箇所を吸収) |
| `--md-surface` 系 | 変更なし (面からの距離で導出、`design-tokens.md` 既存節) | `--md-code-hue` を `--hue-warn` 近傍の別名にするかは実装時判断 |

吹き出し色は §6 の関数で生成するため、`--user-bubble-bg` / `--peer-bubble-bg` / `--assistant-bubble-*` / `--agent-comm-*` は §6 の出力へ置換し、参照ゼロの `--user-bg` は削除する。

## 6. member 色 (吹き出し・avatar)

### 6.1 identity = h、それ以外は共通の段表

member 色は「`h` を段表に通す関数」として定義し、avatar・吹き出し・左ボーダーは同じ `h` から段番号を変えて取得する (avatar の `hsl()` 直書きを置換)。

```css
.bubble { --h: var(--member-hue);
  background: oklch(var(--l-3) calc(var(--c-member) * .2) var(--h));
  border-color: oklch(var(--l-7) calc(var(--c-member) * .65) var(--h)); }
```

`--c-member` は識別性確保のため brand より高めに固定する。

### 6.2 固定スロットと増分割当 (webui 全体で 1 つ)

- 自分 (選択中セッションの main) = `--hue-self`、ユーザ = `--hue-user` の固定 2 スロットを設ける
- 他セッション / サブエージェントは、**除外帯** (状態色 4 h と固定 2 h の各 ±15°) の外から**増分割当**する: 初出時に最大の空き区間中央へ割り当て、以後そのメンバーの `h` を固定する (参加者増加で既存色が動かない)。`cwd` を seed にした `h` を希望値とし、既存と近すぎれば空き区間へ寄せる (世代交代したセッションが同系色になる)
- 割当テーブルは room ごとではなく webui 全体で 1 つとする (選択セッションで相手色が変わると疲れるため、kawaz)。割当ロジックは webui store の責務とし、本 DR は色関数のみを規定する
- `kind` (main / サブエージェント / thinking) の区別は現行スタイル (左ボーダー、破線) を温存し色軸へ混ぜない

### 6.3 emphasis = 段

同じ `h` のまま強弱を表現する軸とする。通常の吹き出しは段 3 + 文字 12、thinking は段 2、`say` とエラーメッセージは段 9 (solid) + その上の文字とする (`.say` が沈んで見える現状は色相ではなく薄い段相当に置かれていることが原因)。

## 7. テーマエディタ

- webui 内のフローティングパネルで層 0 の入力 8 個をカラーピッカー / スライダで編集し、`:root` の入力変数を書き換える (再計算は CSS 側)。DR-0031 のカタログと同様 daemon には依存しない
- 組み込みテーマ: 入力 8 個の組を名前付き JSON でリポに同梱して切替比較できるようにする (最初は現行配色再現の 1 種から開始)。ユーザ独自の名前付き保存は設けない (kawaz。必要時は同一のロード順・差分規則のまま拡張可能)
- **保存の階層 (kawaz 裁定)** (テーマファイル = 層 0 入力の組 JSON):

```mermaid
flowchart LR
  LS["localStorage (編集中・即時保存)"] -->|"無ければ親へ"| Dev["daemon: デバイス固有 (device:端末名)"]
  Dev -->|"無ければ親へ"| UDef["daemon: ユーザデフォルト (default)"]
  UDef -->|"無ければ親へ"| Builtin["webui バンドル: 組み込みデフォルト"]
```

| 置き場 | 内容 | 書き手 |
|---|---|---|
| `localStorage` | 現在適用中のテーマ (エディタ操作で即時保存) | エディタ |
| webui バンドル (組み込みテーマ) | リポ同梱の複数プリセット (読み取り専用) | リポ |
| daemon: ユーザテーマ dir | **ユーザデフォルト** (1 ファイル) + **デバイス固有** (デバイスごと 1 ファイル) | 保存ボタン |

- **ロード順**: 常に `localStorage` → デバイス固有 → ユーザデフォルト → 組み込みデフォルト。各層は任意であり、無ければ親をそのまま参照する (暗黙コピーしない)
- **差分表示と操作**:
  - エディタは適用中の値と**1 つ親の層**との差分を入力ごとに横へ表示し、意図しない差分は親へのリセットで戻せる (kawaz)
  - 操作: 「デバイスに保存」(デバイス固有へ) / 「ユーザデフォルトに保存」(デバイス固有とユーザデフォルト両方へ) / 「テーマ選択」(組み込みテーマを `localStorage` に適用、永続保存はしない) / 「リセット」(3 段階: `localStorage` 削除 / デバイス固有削除 / ユーザデフォルト削除 → 各削除後にロード順で再ロード)
  - 典型フロー: ある端末で調整 → ユーザデフォルトに保存 → 他端末で「デバイス固有を消す」リセット → ユーザデフォルトが反映
- **デバイス同定**: `localStorage` の自動生成 device id ではなく、ユーザが指定する端末名 (例: `"ipad"`) を使う (`localStorage` リセットで id が消えてデバイス固有ファイルが孤児化するのを防ぐ)。端末名未設定の端末はユーザデフォルトから始まる
- **mesh ミラーと永続化**: 複数 instance (DR-0032 の mesh) 間ではユーザテーマ dir 全体をファイル単位 LWW (`updated_at`) でミラーする (kawaz。ミラー実装は v2、本 DR では `updated_at` 形式のみ規定)。daemon 側永続化にはテーマ専用 op ではなく汎用 `kv` op (protocol v2 control 面) を使う

### 7.1 `kv` op 案 (protocol v2 op 表の書式)

| v1 | v2 | plane | roles | hello | cap | loc | scope | errors |
|---|---|---|---|---|---|---|---|---|
| 新設 | `kv_read` | control | user | 要 | — | C | — | `not_found` |
| 新設 | `kv_write` | control | user | 要 | — | C | — | — |
| 新設 | `kv_delete` | control | user | 要 | — | C | — | — |

- payload: `kv_read {ns, key}` → `{value, updated_at}`、`kv_write {ns, key, value, updated_at?}`、`kv_delete {ns, key}` (`ns`: 文字列、`value`: JSON、`updated_at`: ms 整数、省略時は daemon 現在時刻)
- 制約: `ns` は topic 名に入るため識別子限定 (`^[a-z][a-z0-9_]{0,63}$`)、`key` は 1〜256 文字・制御文字禁止のみ (`device:<端末名>` を許容)
- push topic `kv:<ns>` (snapshot + delta、削除は `deleted: true`) で他端末の保存を即時反映する。契約が保証するのは「`ns` 内で `key` 一意」のみで、instance 間ミラー (LWW) は daemon の責務とする
- テーマ用途での割当: `ns = "theme"`、`key = "default"` (ユーザデフォルト) / `key = "device:<端末名>"` (デバイス固有)。v1 daemon へ先行追加する場合も v2 契約と同一名・同一 payload を使う (v1 側は DR-0032 §2.2 の凍結方針により使い捨て)

## 8. 移行

1. `app.css` の `:root` に層 0 / 層 1 / 層 2 を追加し、既存トークン名は層 2 の別名として一旦残す (`--danger: var(--error)` 等)
2. カタログに段表 (12 段 × 全色相 × light / dark) の見本を追加し、現行配色との差を目視可能にする
3. コンポーネント CSS を意味名へ段階置換: 未定義参照 8 箇所 → 死んだ fallback 12 箇所 → 生 hex 28 行 → `rgba()` 9 行 → member oklch 定数 24 箇所 → avatar `hsl()` の順 (findings の表を消し込みリストとして使用)
4. 旧トークン名の別名を削除し、`design-tokens.md` の色の節を本 DR の語彙表で置換する
5. テーマエディタを実装する

各段階で `verify` skill の isolated daemon + Playwright スクリーンショットにより light / dark 両テーマを確認する。

## 9. スコープ外

- Shiki のシンタックス色 (github-light / dark テーマ側が保持)、ターミナルの ANSI パレット (hyoui iframe 側)
- メッセージバブルの `kind` 表現の見直し (現行スタイルを温存し、必要時に別途検討)
