# DR-0051: Files 編集モードでもシンタックスハイライトを維持する (`contenteditable` + CSS Custom Highlight API)

- Status: Accepted (2026-11-10、kawaz 裁定) — ✅ 実装済み (`components/CodeEditor.tsx`、`components/FileViewer.tsx` の `TextFileEditor` (§8、§9)、`file-edit-drafts.ts` (§9)、`editor-syntax.ts`、`editor-text.ts`、`syntax-highlights.ts`、`highlight.ts` の `loadBlockTokenizer` / `grammarStatesEqual`)
- Date: 2026-11-10

## Context

Files タブのビューア (`FileViewer.tsx`) は Shiki でシンタックス着色して表示する (`highlight.ts`) が、「編集」に入ると素の `<textarea>` に切り替わり着色が消えていた。編集中も閲覧時と同じ色で読みたいという要求がある (kawaz 2026-11-09)。

透明 `<textarea>` の背後に着色 `<pre>` を重ねる古典的手法は、フォント計測とスクロール同期を JS で自前実装することになりブラウザ標準挙動を壊しやすいため採らない。

## Decision

```mermaid
flowchart LR
  ED["contenteditable='plaintext-only' (200行ごとの TextNode)"] -->|"編集 / スクロール"| INC["IncrementalSyntax (10行ブロック増分トークン化 / 8ms予算)"]
  INC -->|"GrammarState 一致で打ち切り"| RAF["残ブロックを requestAnimationFrame で 8ms ずつ継続"]
  INC -->|"表示中 ±20行のトークン"| SR["StaticRange 生成"]
  SR -->|"色別 Highlight (ccmsg-syntax-N)"| CSS["CSS.highlights / ::highlight()"]
```

### 1. 目的

編集中も閲覧と同じテーマ色で着色しつつ、保存される本文 (改行・空白・タブ・末尾改行) を従来の `<textarea>` 編集と一致させる。

増やしたくないもの:

- 編集領域の DOM 組み替え (着色のために本文を `<span>` 分割せずブラウザの編集に委ねる)
- ブラウザ標準機能 (キャレット・選択・undo・IME・貼り付け) の自前再実装
- 別系統のハイライタ・テーマ (閲覧と同じ Shiki・2 テーマを共有する)

### 2. 方式と実測

編集領域を `contenteditable="plaintext-only"` の `div` とし、CSS Custom Highlight API で着色する。色 (light / dark 組と `text-decoration`) ごとに `ccmsg-syntax-N` の `Highlight` を作り、adopted stylesheet の `::highlight()` 規則と `prefers-color-scheme` (閲覧側の `.shiki-tok` と同一) でテーマを切り替える。

以下は headless Chromium 157 / Playwright WebKit 26.6 で `FileViewer.tsx` 反復サンプル (tsx 文法・2 テーマ) を計測した結果である。

毎打鍵で全体を再トークン化すると実用にならない (1 打鍵あたり):

| 行数 | Chromium | WebKit |
|---|---|---|
| 1000 | 約 300ms | 128ms |
| 5000 | 約 1540ms | 661ms |

増分トークン化 (§3) + 表示行のみ Range 登録とした場合の 1 打鍵着色計算 (Chromium、全体再トークン化と範囲完全一致を確認):

| 行数 | 1 打鍵の着色計算 |
|---|---|
| 1000 | 5ms |
| 5000 | 7.5ms |

**範囲は `StaticRange` とし、表示中 ±20 行のみ登録する。** live `Range` を登録すると、WebKit では文書内のどこで DOM が変わっても後続描画が範囲数に対して超線形に劣化した:

| 登録した live Range 数 | WebKit: 編集領域で打鍵 | WebKit: 編集領域外の DOM 変更 |
|---|---|---|
| 1176 | 233ms | 未計測 |
| 4281 | 2581ms | 2564ms |
| 8615 | 9767ms | 9724ms |

同数でも `StaticRange` なら WebKit で編集打鍵 150ms / 270ms、領域外 DOM 変更 33ms に収まった (Chromium はいずれも約 33ms)。さらに両エンジンとも Enter でキャレット前のテキストノードを再生成して live `Range` を潰すため、どのみち打鍵ごとに作り直す必要がある。

**本文は 200 行ごとのテキストノードに分割する。** ブラウザの 1 打鍵編集処理 (`beforeinput` → `input`) はキャレットを含むテキストノード長に比例して重くなる:

| 分割単位 (4800 行・185KB) | Chromium | WebKit |
|---|---|---|
| 1 ノード | 24ms | 12ms |
| 200 行ごと | 5〜6ms | 5〜6ms |

1 行 1 ノードにすると `execCommand('insertParagraph')` が 4800 ノードで 12 秒かかった。実操作の Enter (`insertLineBreak`) は 200 行分割で Chromium 約 8ms / WebKit 約 10ms に収まる。

アプリ組み込み状態 (4800 行) での 1 打鍵同期所要時間 (ブラウザ編集処理 + 着色合計。`<textarea>` は 1〜2ms):

| ブラウザ | 1 打鍵の同期所要 |
|---|---|
| Chromium | 14〜18ms |
| WebKit | 23〜25ms |

### 3. 増分トークン化

本文を 10 行ブロックに分け、ブロックごとに前ブロック終端の文法状態を引き継いだトークン結果を保持する (`IncrementalSyntax`)。

- 編集時は変更開始行のブロックから再計算する
- 変更範囲より後ろで前回ブロック境界に着地し、文法状態が前回と一致すれば後続の既存結果を再利用して打ち切る
- 通常の 1 文字編集で再計算するのは 1 ブロック (10 行) のみ

文法状態の比較は Shiki 公開 API に無いため、`highlight.ts` の `grammarStatesEqual` 1 か所のみ内部 API (`GrammarState.getInternalStack()` `@internal` + vscode-textmate `StateStack.equals()`) を参照し、`highlight.test.ts` で挙動を固定する。API 変化や例外で比較不能な場合は「不一致」を返して末尾まで再計算へ安全退避する (色は正しく遅くなるのみ)。

再トークン化はタイムスライスで分割する:

- 1 回 (打鍵・スクロール・1 フレーム) の予算は 8ms まで
- 打鍵・スクロール時は表示中行までを優先処理する (文法状態の依存上「表示中行だけ」ではなく「表示中行まで」)
- 残ブロックは `requestAnimationFrame` ごとに 8ms ずつ進める (`requestIdleCallback` は Safari 既定未対応のため不使用)
- 未計算行は前回結果 (旧色) を暫定表示する

最悪ケース (4800 行ファイル先頭の `/*` を削除して全行の文法状態が変化):

| ブラウザ | 末尾まで塗り替わる時間 | 最大フレーム間隔 |
|---|---|---|
| Chromium | 68 フレーム・約 1.1 秒 | 25ms |
| WebKit | 68 フレーム・約 1.5 秒 | 105ms |

初回オープン時の全体トークン化も同じ仕組みで進む (Chromium 約 1 秒・最大 23ms)。

**IME 変換中も再着色を止めない。** `StaticRange` は DOM 変化に自動追従しないため、変換中に止めると変換文字より後ろの色が文字数分ずれる。`Highlight` 更新は IME が依存する DOM・選択範囲に触れないため、CDP `Input.imeSetComposition` で変換中の色ずれ無し・確定後本文と undo 正常を検証済み (Chromium)。

### 4. 本文の扱い

- **末尾番兵改行**: `contenteditable` は末尾改行の後ろにキャレットを置ける空行を作らないため、DOM には末尾へ改行を 1 つ足して配置し、取り出し時に末尾が改行なら 1 つ除去する (`editor-text.ts`)。最終行入力で末尾改行が置換された場合は除去しない。番兵無しでは 14 シナリオ中 9 件が `<textarea>` と食い違った (最終空行への入力で `"abcd\n"`、全削除で `"\n"` 残存) が、番兵導入で両エンジンとも 14 件中 13 件が一致した (残り 1 件は undo 粒度差のみ)
- **改行コード**: オープン時の本文で決定 (全改行 CRLF なら CRLF、それ以外は LF)。編集は LF で行い保存時に CRLF へ戻す (混在ファイルは保存で LF 統一、単独 CR は改行扱いせず維持)
- **テキスト抽出**: `innerText` は U+00A0 を通常空白へ変換するため `textContent` を使う
- **Tab キー**: 変換中・修飾キー付きを除き `execCommand('insertText', false, '\t')` でタブを挿入しフォーカスを移動しない (非推奨 API だがブラウザ undo 履歴を維持する唯一手段。複数行挿入では `<div>` が生成されて改行が消えるため 1 文字挿入のみに限定)
- **貼り付け**: ブラウザ標準に委ねる (Cmd+V で両エンジンとも単一テキストノード維持・CRLF → LF 変換を確認)

### 5. 制約

- `::highlight()` は `color` / `background-color` / `text-decoration` / `text-shadow` 等に限られるため、テーマの `font-style` / `font-weight` は編集中に落ちる (下線・取り消し線は `text-decoration` で維持)
- 1 打鍵の同期コストは `<textarea>` より大きい (§2)
- Custom Highlight API 非対応ブラウザでは無着色で編集可能
- 着色対象は閲覧と同じく `HIGHLIGHT_MAX_BYTES` (200KB) 以下かつ対応拡張子のファイルのみ
- 実機 Safari・macOS 実 IME・iOS・複数行ドラッグ＆ドロップは未検証

### 6. 対応ブラウザ (MDN browser-compat-data、2026-11-09 時点)

| 機能 | Chrome | Safari |
|---|---|---|
| CSS Custom Highlight API (`Highlight` / `CSS.highlights` / `::highlight()`) | 105 | 17.2 |
| `contenteditable="plaintext-only"` | 51 | 5 |
| `new StaticRange(init)` | 90 | 13.1 |

Custom Highlight API は Baseline 2025 Newly available。Chrome は `plaintext-only` 要素の `white-space` を `pre` / `pre-wrap` に上書きする。

### 7. 閲覧側は変えない

閲覧モードは既存の `<span>` (`.shiki-tok`) を維持する。閲覧へ Range 方式を適用すると表示範囲管理や画面内検索 (DR-0022) の Highlight との priority 設計が別途必要になるためである。

### 8. Markdown 編集中のプレビュー (kawaz 2026-11-25)

Markdown ファイル編集中も保存前プレビューを行き来できるようにする。

- 閲覧時にプレビュータブが出る拡張子 (`isMarkdownPath`) の編集では、同一の「コード | プレビュー」合体ボタン (`Tabs`、`viewer-mode-toggle`、`.joined-buttons`、kawaz 2026-11-25) を出す。開始直後はコードタブ
- プレビューは保存前の編集内容を `MarkdownPreview` で描画し、チェックボックス操作は無効化する (編集内容と実ファイルが食い違うため)
- プレビュー中は編集領域を再生成せず `hidden` で隠すだけとし、中身と undo 履歴を保持する
- プレビュー切替時に選択範囲 (anchor / focus / 向き) とスクロール位置を保存し、コード復帰時に復元してフォーカスを戻す (隠蔽中に DOM が変わらないためテキストノード参照がそのまま有効)
- キャンセル・保存はプレビュー中も実行可能 (保存後は閲覧に戻り再読込)
- 「編集」ボタンは編集可能ファイル閲覧中、コード表示・プレビュー表示を問わず常に出す (kawaz 2026-11-25: 編集が出たり消えたりする方が使いにくい)。未選択・読込中・エラー・画像・バイナリ・truncated 時は非表示
- undo 履歴はプレビュー往復を跨いで維持される (Chromium / WebKit 実測済み。Playwright WebKit は 1 回の ⌘Z で前編集まで巻き戻すことがあるためテストでは `historyUndo` input で計測)

### 9. 未保存の編集を保持する (kawaz 2026-11-25)

編集画面から離れても未保存の編集内容を黙って破棄しない (kawaz 2026-11-25: 編集中の中身はそのまま保つ、プレビューは編集中の内容に対して描く)。

- セッション + ファイルパスごとに未保存ドラフトをページメモリへ保持する (`file-edit-drafts.ts`)。`localStorage` や daemon には持たない (DR-0062 §3 のコメント下書きと同方針)
- 編集中かどうかの正本は URL の `?edit=true` とする ([DR-0075](./DR-0075-webui-history-stacking.md))。「編集」ボタンは編集の URL へ push する。そのファイルのドラフトが無ければ読んだ本文を編集の初期値とし、ドラフトは最初の変更で生成する。ドラフトは保存またはキャンセル時のみ削除する。保存・キャンセルで編集を終えると、直前の履歴のエントリが同じファイルの閲覧なら戻り、そうでなければ閲覧の URL に置き換える
- 保持項目: 本文、コード/プレビューの別、選択範囲 (文字オフセットと向き)、スクロール位置、改行コード、着色言語、編集開始時の `mtime` と `size`
- 編集の URL へ戻る (戻る / 進む) か、そのファイルの閲覧で「編集」を押すと、ドラフトの続きから編集を開く (プレビューを見ていたならプレビュー、コードならキャレット・スクロール・フォーカスを復元)。編集領域内の選択は文書選択の変化ごとに追跡し、アンマウント時に文字オフセットへ変換して記録する
- 復帰時にファイル自体は再読込するが、編集内容と開始時の `mtime` / `size` は上書きしない。離れている間に外部変更があれば保存時に `file_conflict` で拒否し、エラーを表示して編集を継続する
- 未保存の変更がある間 (ドラフトの本文が保存済みの本文と異なる間) は、編集の画面の枠を `--warn` の色にし、見出しに「未保存」を表示する (DR-0075)。ドラフトがあるファイルを閲覧で表示している間は、「編集」ボタンを同じ `--warn` の系統で示し、title に「未保存の編集があります」と記載する。ツリー上の未保存マークや離脱確認ダイアログは出さない

離脱パターン別の挙動 (A.md 編集後。「実測」は Chromium / WebKit の E2E で確認したもの):

| 離れ方 | 戻り方 | 結果 |
|---|---|---|
| 編集中プレビューのリンクで別ファイルへ | 戻る | 編集のまま開く (プレビュー、実測) |
| 編集中プレビューのリンクで別ファイルへ | ツリー選択 | 閲覧で開き、「編集」で編集の続きを開く |
| 編集中プレビューの同ファイル見出しリンク | (離れない) | 編集のまま |
| 編集中プレビューの外部 URL リンク | (別タブ、離れない) | 編集のまま |
| ツリー / ファイル名検索で別ファイルへ | ツリー選択 | 閲覧で開き、「編集」で編集の続きを開く (キャレット位置復元、実測) |
| ツリーで同じファイルを選ぶ | (編集を離れて閲覧へ) | 閲覧で開き、「編集」で編集の続きを開く |
| 別セッションへ | セッション選択 | 最後に見ていた画面 (編集の URL は閲覧の URL として記録) の閲覧で開き、「編集」で編集の続きを開く |
| 別セッションへ | 戻る | 編集のまま開く |
| Timeline / Status タブへ | Files タブ | 最後に見ていたファイルの閲覧で開き、「編集」で編集の続きを開く |
| ブラウザ戻る | 進む | 編集のまま開く (実測) |
| URL の `#` のみ変更 | (離れない) | 編集のまま |
| ページ再読み込み・編集の URL の直接の表示 | — | ドラフトは消え、読み直した本文から編集を開く (直接の表示のみ実測) |
| タブ閉じ | — | 消える |

既知の限界:

- メモリ保持のためリロード・タブ閉鎖で消失する (`beforeunload` 確認なし、「戻る」で離れる時も確認しない)
- 別ファイルから戻ると編集領域が再生成されるためブラウザ undo 履歴とプレビュースクロール位置は復元されない
- 復帰時にファイルが削除・読込不可・バイナリ化されていた場合はそのエラー画面を出し、ドラフト自体は保持する

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 透明 `<textarea>` + 背後 `<pre>` 重ね合わせ | フォント計測とスクロール同期の自前維持が破綻しやすい (Context) |
| live `Range` で Highlight 登録 | WebKit で超線形に重くなり、Enter で潰れる (§2) |
| 毎打鍵の全体再トークン化 + debounce | 5000 行で 1.5 秒かかりメインスレッドを止める (§2) |
| IME 変換中の再着色停止 | `StaticRange` が追従せず変換以降の着色がずれる (§3) |
| EditContext API | Safari 未対応 (Chrome 121 のみ) |
| CodeMirror 6 等の外部エディタ導入 | ブラウザ標準機能で要件を満たせたため依存を増やさない |

## Consequences

- 編集モードが `<textarea>` から `CodeEditor` (`contenteditable`) へ置き換わる
- `highlight.ts` が Shiki 内部 API に 1 か所依存する。更新で `highlight.test.ts` の `grammarStatesEqual` が落ちた場合は内部変更を確認する (落ちている間も色は正しく、編集が重くなるのみ)
- Bun 1.4.2 ではプロセス初回 2 テーマトークン化のみ light 色が途中から変わる不具合がある (Node・Chromium・WebKit では発生しない)。`editor-syntax.test.ts` は比較前に 1 回ウォームアップ実行する

## 関連

- [DR-0008](./DR-0008-workspace-file-access.md) §6 — ビューアの着色 (後続の `highlight.ts`)
- [DR-0022](./DR-0022-in-view-search.md) — 画面内検索 (Custom Highlight API の別の利用者)
