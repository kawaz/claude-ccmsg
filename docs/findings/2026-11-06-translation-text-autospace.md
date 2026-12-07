# 翻訳文の英数字と和文の間に CSS `text-autospace` が効くか

- Date: 2026-11-06
- 動機: PLaMo の訳文は英数字と和文の間に空白が入らず詰まって読みにくい。JS による後処理ではなく CSS で解決できるかを実機で確認する
- 方法: 1 文「これはTypeScriptで書かれた2026年のAPIです」を `white-space: nowrap` の `span` で描画し、プロパティ有無での `getBoundingClientRect().width` を計測した（playwright-core から起動、フォントは既定の sans-serif）。`text-spacing-trim` は「（括弧）「かぎ」、。」の幅で確認した

## 実機計測結果

| ブラウザ | 版 | `text-autospace: normal` の幅（なし → あり） | `text-spacing-trim` の幅（`space-all` / `normal` / `trim-start`） |
|---|---|---|---|
| Chromium (Chrome for Testing) | 153 | 411.2 → 426.2 px（+15 px、英数・和文の境界 6 か所） | 200 / 170 / 160 px（実装あり。初期値 `normal` で既に詰められる） |
| WebKit (playwright) | Safari 26.6 相当 | 411.2 → 426.2 px（+15 px） | 未対応（`CSS.supports` が false） |
| Firefox | 手元の playwright 同梱版は 131 | 未計測 | 未計測 |

- `display: contents` の `span` に `text-autospace: normal` を指定しても子要素へ継承され、同様に +15 px になる（Chromium / WebKit で確認）。訳文を包む要素を layout に影響させず利用できる
- Firefox は手元同梱版と現行 playwright-core の protocol が合わず（`Browser.setDefaultViewport` で失敗）未計測。MDN の `text-autospace` ページには「Baseline 2025 Newly available (2025-11 から主要ブラウザの最新版で動く)」と記載されているが、ここでは実機未確認

## 公式対応状況（MDN、2026-11-06 確認）

- `text-autospace`: Baseline 2025 Newly available（ブラウザ別の詳細バージョン表は動的描画のため未取得）
- `text-spacing-trim`: Baseline ではない（Limited availability）。実装は Chromium のみで `normal` / `space-all` / `space-first` / `trim-start` の 4 値。フォント側に `halt` または `chws` 機能が必要

## 判断

- 訳文要素に `text-autospace: normal` を適用する。対象ブラウザである最新の Chrome と Safari で効くことを実機確認済み
- `text-spacing-trim` は指定しない。Chromium は初期値 `normal` で既に約物を詰めており、Safari は未対応のため指定しても変化がない
- 非対応ブラウザでは詰まった表示を許容し、JS による空白挿入の後処理は行わない
