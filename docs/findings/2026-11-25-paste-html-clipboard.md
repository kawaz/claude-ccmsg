# 入力欄への HTML ペースト: クリップボード仕様・undo・変換ライブラリ検証 (2026-11-25)

[DR-0065](../decisions/DR-0065-paste-html-as-markdown.md) の設計根拠となった実測記録。対象ブラウザは Playwright 1.65.1 の Chromium 159 (headless shell)・WebKit 27.2 および Google Chrome 158 (headless、Playwright channel `chrome`)。いずれのブラウザも OS クリップボードから隔離されていることを、未コピー状態での `⌘V` に OS クリップボード内容 (ハッシュ比較) が届かない点、およびコピー前後で OS クリップボードが不変である点により事前確認した。

## 判明した事実

### `⌘V` と `⌘⇧V` で `paste` イベントに届くデータ型

ページの `copy` イベントで `text/plain` と `text/html` を設定した上で貼り付けを実行した。`⌘⇧V` は Chrome の「ペーストしてスタイルを合わせる」と同じ編集コマンド `pasteAndMatchStyle` を `⇧⌘V` キーイベントへ付与して送信した (Playwright 標準では `⇧⌘V` に編集コマンドを割り当てないため検証用複製に追記)。

| ブラウザ | `⌘V` の `types` | `⌘⇧V` の `types` | `beforeinput` の `inputType` |
|---|---|---|---|
| Chromium 159 | `text/plain`, `text/html` | `text/plain` | 双方 `insertFromPaste` |
| Google Chrome 158 | `text/plain`, `text/html` | `text/plain` | 双方 `insertFromPaste` |
| WebKit 27.2 | `text/html`, `text/plain` | `text/plain` | 双方 `insertFromPaste` |

- 「スタイルを合わせて貼り付け」は `paste` イベント時点で `text/html` が除外されており、`inputType` ではなく `types` の有無で判別できる

### 実機ブラウザ観測 (kawaz 実施、貼り付け検証ページ)

段落・ネストリスト・番号付きリスト・表・コードの見本をコピーし、`textarea`・`input`・`contenteditable`・`contenteditable="plaintext-only"` に貼り付けた。

| ブラウザ | 貼り付け操作 | `types` | `keydown` |
|---|---|---|---|
| Chrome 159 (macOS) | `⌘V` | `text/plain`, `text/html` | `⌘ + V` |
| Chrome 159 (macOS) | `⌘⇧V` | `text/plain` | `⌘ + Shift + V` (貼り付けの 6〜8ms 前) |
| Safari 26.6.3 (iOS 18.7) | 長押しメニュー | `text/html`, `text/plain` | 発火なし |

- Chrome では同一クリップボード内容のまま `⌘⇧V` と `⌘V` を交互実行すると `⌘V` のみ `text/html` が届く
- `beforeinput` の `inputType` はいずれも `insertFromPaste` であり、`textarea`・`input` では `data` に `text/plain` と同一文字列が入る
- Chrome の `text/html` 先頭には `<meta charset='utf-8'>` が付く (`navigator.clipboard.read()` の `text/html` には付かない)。iPhone は `<!DOCTYPE html><head><meta charset="UTF-8"></head>` の直後に `body` なしで要素が並ぶ
- 双方とも選択範囲の最上位要素 (`p` / `ul` / `ol` / `table` / `pre`) と表セルに長い算出済み inline style が付与される一方、`a` / `strong` / `em` / `code` / `li` / ネスト `ul` には付かないため、style 属性の有無は構造判別の手掛かりにならない
- iPhone はインライン要素前後の空白を `<span class="Apple-converted-space"> </span>` でラップする (`paste` の `getData` では通常空白、`contenteditable` の `beforeinput` `dataTransfer` では `&nbsp;`)。Playwright WebKit のコピーも同形式だった
- `text/plain` ではリスト記号が脱落し、表はタブ区切り、リンクはテキストのみになる

### `textarea` への挿入方式と `⌘Z` / `⌘⇧Z`

`paste` ハンドラで `preventDefault()` 後、`"ab"` の `a` と `b` の間に文字列を挿入して undo / redo を検証した。

| 挿入方式 | Chromium の `⌘Z` | WebKit の `⌘Z` | `⌘⇧Z` |
|---|---|---|---|
| ブラウザ標準の貼り付け | `"ab"` に戻る | `"ab"` に戻り、同一 `⌘Z` 内で続けて空に戻る (後述) | 貼り付け後に戻る |
| `execCommand("insertText")` (同期) | `"ab"` に戻る | ブラウザ標準と同等 | 貼り付け後に戻る |
| `execCommand("insertText")` (`await` 後) | `"ab"` に戻る | ブラウザ標準と同等 | 貼り付け後に戻る |
| `setRangeText` + `input` | 戻らない | 戻らない | WebKit で文字重複破損 |
| `value` 直接代入 | 戻らない | 戻らない | WebKit で文字重複破損 |

- `execCommand("insertText")` は `await` を挟んでもブラウザ標準の貼り付けと同一の undo スタック挙動を維持する
- Playwright WebKit では 1 回の `⌘Z` が先行編集までまとめて戻すことがある (次節)。ただし新規 `textarea` にキャレットを `a` と `b` の間へ置いた条件 (各 12 回) では、ブラウザ標準・`execCommand("insertText")` (同期 / `await` 後 / 選択再設定有無) のいずれも 1 段目の `historyUndo` `input` 値は Chromium と同じ `"ab"` だった

### Playwright WebKit における `⌘Z` の巻き戻し段数

Playwright 1.65.1 の WebKit 27.2 と Chromium 159 で、`keyboard.press("Meta+Z")` 1 回あたりに `textarea` で発火する `historyUndo` の `input` イベント列を計測した。

新規 `textarea` に文字を入力し `⌘V` で貼り付けた後 `⌘Z` を 1 回実行 (6 回起動、各 3 回):

| 事前入力 / 貼り付け列 | Chromium の `input` 値 | WebKit の `input` 値 |
|---|---|---|
| なし / `X` | `""` | `""` |
| なし / `X`, `Y` | `"X"` | `"X"` → `""` |
| なし / `X`, `Y`, `Z` | `"XY"` | `"XY"` → `"X"` → `""` |
| `ab` / `X` | `"ab"` | `"ab"` → `""` |
| `ab` / `X`, `Y` | `"abX"` | `"abX"` → `"ab"` → `""` |
| なし / `A`〜`F` の 6 回 (4 回起動、各 2 回) | 未計測 | `"ABCDE"` → … → `""` の 6 段 |

- Chromium は 1 回の `⌘Z` で常に 1 段のみ戻す (18/18 回)。一方 WebKit は新規 `textarea` に連続投入した編集を 1 回の `⌘Z` で全段戻した (18/18 回)
- 同一 `textarea` を `fill("")` でクリアして再利用すると、WebKit の `⌘Z` は 2 段で停止し、2 段目で `fill("")` と入力文字をまとめて戻して前回値へ戻った (24 回中 18 回が `"ab"` → `"abX"`、初回相当の 6 回が `"ab"` → `""`)
- 貼り付け間に 300ms / 1500ms の間隔を空けると、WebKit の 3 段は 1 回の `⌘Z` で全戻り (各 3 回) と 2 段 + 1 段に分割 (各 3 回) の両パターンが出た
- `⌘⇧Z` は直前 `⌘Z` と同段数を進めた (WebKit 24/24 回)
- `keydown` を `preventDefault()` すると両ブラウザとも 0 段 (各 24 回)
- すべての `input` イベントは `keyboard.press` 完了時点で出揃っていた (直後と 2 フレーム後で件数一致、各 200 回)
- `paste-button.e2e.ts` 内 (1 起動で幅 1280・390 を実行、別プロセス 12 回): FAB 欄の quote テストではブラウザ標準貼り付け後の `⌘Z` が 24 回中 20 回で 2 段 (`"ab"` → `""`)、4 回で 1 段 (`"ab"`)。貼り付けボタン後は 2 段 (4 回は 2 段目が変化なしの `"ab"`)。block / コメントフォームは双方 2 段。1 段目値は 72 組すべて一致、最終値も 12 回すべて一致した (issue 記載の失敗回は未再現)
- 1 回の `⌘Z` で複数段戻る原因が「WebKit が複数編集を単一 undo グループへ束ねている」のか「1 押下で複数回 undo が走る」のかは未分離

### HTML → Markdown 変換ライブラリの比較

同一 fixture で出力品質と minify 後サイズを比較した。

| 構成 | minify | gzip | 出力品質 |
|---|---|---|---|
| `DOMParser` + `hast-util-from-dom` + `hast-util-to-mdast` + `mdast-util-to-markdown` (+ gfm `toMarkdown`) | 91KB | 30KB | GitHub 描画からのコピーが元 Markdown とほぼ同一 |
| `rehype-parse` (`parse5`) + `rehype-remark` + `remark-gfm` + `remark-stringify` | 317KB | 92KB | 上記と 1 文字も変わらず |
| `turndown` + `@joplin/turndown-plugin-gfm` | 18KB | 6.5KB | 既定では `script` / `style` 本文が出力に混入。`soft\_deny`・`\+` 等の過剰エスケープが多く、強制改行が行末 2 スペース |

- 本家 `turndown-plugin-gfm` は 2018 年の 1.0.2 で更新停止しており、メンテされているのはフォーク版のみ
- 採用した `DOMParser` + `hast-util-*` 構成の出力は、happy-dom の `DOMParser` と Chromium・WebKit 間で 1 文字も差異がなかった (fixture 10 件)

### コピー元ごとの `text/html` 特性

- macOS の Chrome はクリップボードに RTF のみ存在する場合 (Terminal 等)、Cocoa の `NSAttributedString` HTML 出力で `text/html` を生成する (Chromium `ui/base/clipboard/clipboard_mac.mm` の `ReadHTML`)。この HTML は 1 行 1 `<p>`、太字が `<b>`、連続空白が `<span class="Apple-converted-space">`、タブが `<span class="Apple-tab-span">` となる
- VS Code (Monaco) からのコピーはシンタックス色付けの `span` と行ごとの `div` のみで、空行は `<div><br></div>`。タブは HTML で空白展開され `text/plain` ではタブのまま
- WebKit コピーは要素境界の空白を U+00A0 とする (Chromium は通常空白)
- 本 webui 吹き出しからのコピーでは、リスト項目が tight でも `<p>` で包まれ、画像は `🖼 alt` リンク (DR-0010 §5)、表ヘッダ行は `tbody` 内の `th` になる

### bundle entry サイズ変化 (minify、変更前 → 変更後)

webui クライアントを daemon と同設定 (`minify`・`splitting`) でビルドして計測した。

| 項目 | v0.403.0 minify | v0.403.0 gzip | v0.404.0 minify | v0.404.0 gzip |
|---|---|---|---|---|
| entry (変更前) | 862,751 | 275,643 | 864,763 | 276,085 |
| entry (変更後) | 865,564 (+2,813) | 277,361 (+1,718) | 867,565 (+2,802) | 277,952 (+1,867) |
| 変換チャンク (遅延読み込み) | 58,137 | 18,867 | 58,137 | 18,867 |
| GFM `toMarkdown` を拡張パッケージから利用時の entry | 882,343 (+19,592) | 282,467 (+6,824) | 未計測 | |

- entry 増加分の内訳 (v0.403.0): 変換チャンクを空スタブにした場合は 864,215 (+1,464: paste ハンドラ・判定・CodeBlock クラス)。残り +1,349 はチャンクと共有するモジュールを entry から export する分
- GFM 拡張パッケージ (`mdast-util-gfm-table` / `-strikethrough`) は初期描画の Markdown パーサと共通モジュールを含むため、遅延チャンクから `toMarkdown` 側を参照すると `mdast-util-to-markdown` ハンドラ一式が entry へ引き上げられた

### 貼り付けボタン (DR-0065 §8)

Playwright 1.65.1 の Chromium 159・WebKit 27.2 で検証した。

- `navigator.clipboard.read()`: context へ `clipboard-read` 権限を付与すると、両ブラウザとも `copy` イベントで設定した `text/plain`・`text/html` を読み取れた (WebKit の `text/html` には算出済み inline style が付与)。`navigator.clipboard.write()` で書いた `image/png` も双方で読めた。Playwright WebKit で付与可能な権限は `clipboard-read` のみ (`clipboard-write` は `Unknown permission`)。読み書き前後で OS クリップボード (ハッシュ比較) は不変
- CSS 機能: `anchor-name`・`position-area`・`anchor-scope`・`position-try-fallbacks`・`interpolate-size`・`calc-size()`・`transition-behavior: allow-discrete`・`@starting-style`・`popover` は両ブラウザでサポート済み (`CSS.supports` および実配置で確認)
- `left: 0; right: 0; bottom: anchor(bottom); justify-self: anchor-center; width: max-content; max-width: 100%` の絶対配置は、両ブラウザで anchor 中央揃え・包含ブロック端クランプ・幅超過時折り返しが期待どおり動作した。同じ配置を `position-area: span-top span-all` + `align-self: end` で書くと、折り返しで高さが増えた際に anchor 上端から下へ伸びて包含ブロック下端からはみ出した
- `popover` は top layer に入り包含ブロックがビューポートになる (top layer 仕様、未実測) ため、フォーム内に収める配置を CSS で記述できない
- undo 分離: 文字入力に続けて `execCommand("insertText")` すると、Chromium は直前入力 1 文字と単一 undo に結合し (`"ab"` 入力後に `"X"` 挿入 → `⌘Z` で `"a"` になる)、WebKit は先行入力全体と結合する (1 段目で空になる)。挿入前に `setSelectionRange` で同一選択範囲を再設定すれば両ブラウザともブラウザ標準貼り付けと同様に undo が分離する (1 段目で `"ab"` に戻る、各 24 回確認)
- `<dialog>` の `showModal()` 内 `textarea` で、Esc の `keydown` を `document` capture で `preventDefault()` すると両ブラウザともダイアログ `cancel` が起きず閉じない。メニュー側リスナを Preact の `useEffect` で登録すると表示直後の Esc でダイアログごと閉じたが、`useLayoutEffect` では閉じなかった

## 実用的な示唆

- 「スタイルを合わせて貼り付け」の判別に修飾キー状態の記憶は不要 (`text/html` の有無で直接判別できる)
- 段落・改行・太字の有無だけではターミナル (Cocoa 経由) やエディタからのコピーと Web ページからのコピーを区別できない。区別可能なのはリンク・リスト・表・見出し・引用・コード・水平線・画像
- 初期 bundle と共通モジュールを持つパッケージを遅延チャンクから別用途で参照すると、その用途の依存一式が entry へ巻き込まれる点に注意が必要
