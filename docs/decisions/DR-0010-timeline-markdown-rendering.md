# DR-0010: Timeline の発言 (応答・ユーザ発言) の Markdown レンダリング

- **Status**: Accepted (team-lead セッションからの委譲プロンプトで確定方針として提示、実装完了)
- **Date**: 2026-07-11
- **Author**: AI agent (worker session、team-lead セッションの委譲プロンプトに基づく)
- **一次資料**: team-lead セッションからの委譲メッセージ (2026-07-11、下記 Context に要旨転記)
- **前提 DR**: [DR-0005](./DR-0005-webui-frontend-architecture.md) (frontend architecture、preact/JSX 方針)・[DR-0008](./DR-0008-workspace-file-access.md) §6 follow-up (syntax highlighting の bundle-size 評価と `@speed-highlight/core` 採用。**Note**: `highlight.ts` のパイプラインはその後 Shiki に置き換え済みで、DR-0008 §6 の実測値・パッケージ名は stale — 追補 DR 未起票)・[DR-0009](./DR-0009-session-transcript-access.md) (Timeline の transcript レンダリング基盤)

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz 経由]** = team-lead セッションの委譲プロンプトに確定方針として記載 / **[提案]** = 本セッションでの実装時判断 / **[保留]** = 意図的に未決。

## Context

Timeline (DR-0009) のアシスタント発言は当初プレーンテキスト表示だった。team-lead セッションから以下の確定方針が委譲された [kawaz 経由]:

- パーサは `@mizchi/markdown` (npm v0.6.5、MIT、exact pin) の `parse(src): mdast.Root` を採用する (後続の Addendum 2026-08-13 で `mdast-util-from-markdown` へ差し替え)
- `toHtml` / `toHtmlLiteral` は XSS 素通し実測済みのため使用禁止 (`javascript:` URL を HTML 文字列へそのまま埋め込む)
- mdast → Preact JSX walker で描画し、`innerHTML` / `dangerouslySetInnerHTML` を全面禁止する (DR-0005 の方針)
- URL スキーム許可リスト (`http` / `https` / `mailto` / 相対パスのみ) を適用し、mdast の `type: "html"` ノードはエスケープ済みテキストとして表示する
- コードフェンスは既存のハイライトパイプライン (`highlight.ts`) を流用する
- 画像は外部自動フェッチせず alt + URL のリンク表示に留める (情報漏洩ベクタ回避)

## Decision

```mermaid
flowchart LR
  SRC["Raw Markdown"] --> PRE["protectTagLikeAngleBrackets"]
  PRE --> PARSE["mdast-util-from-markdown (+ GFM / math)"]
  PARSE --> WALK["renderMarkdownAst (Preact JSX walker / innerHTML 禁止)"]
  WALK --> LINK["isSafeUrl + FilePathLinker"]
  WALK --> CODE["CodeBlock (Shiki) + CodeCopyFrame"]
  WALK --> SVG["SvgFigure (data URL img)"]
  WALK --> MER["Mermaid (dynamic import → data URL img)"]
  WALK --> MATH["Temml → DOMPurify → Preact MathML"]
```

### 1. mdast walker を独立モジュールとして実装、`toHtml` 系 API は一切呼ばない [kawaz 経由]

`packages/webui/src/client/markdown-view.tsx` に `renderMarkdownAst(root: Root): VNode` (純粋な mdast → VNode 変換) と `MarkdownView({ source })` (parse + render の薄いラッパー) を実装する。

- **対応 node type**: `heading` / `paragraph` / `list` / `listItem` / `code` / `inlineCode` / `blockquote` / `table` 系 (`table` / `tableRow` / `tableCell`) / `link` / `image` / `strong` / `emphasis` / `delete` / `break` / `thematicBreak` / `html` / `text`
- **未知 node type**: `children` があれば再帰して情報を落とさず、無ければ何も描画しない安全フォールバックとする (DR-0009 の forward-compat 設計と同型)

### 2. URL 許可リストは制御文字除去 + スキーム抽出で判定 [提案]

`isSafeUrl(url): boolean` を export する。

- **許可対象**: `http:` / `https:` / `mailto:` およびスキームなし (相対パス・`#fragment`)。`javascript:` / `data:` / `vbscript:` / `file:` 等と、`//host/path` (protocol-relative) は拒否する
- **制御文字除去**: 判定前に ASCII 制御文字 (空白含む) を除去してからスキームを正規表現抽出する。ブラウザの URL パーサが制御文字を無視する挙動に合わせた対策であり、`"java\tscript:alert(1)"` のような偽装を防ぐ
- **拒否時の描画**: 安全でない URL を持つ `link` / `image` ノードは `<a href>` や画像リンクを生成せず、リンクテキストまたは alt のみを表示する (情報は残し実行可能な参照だけを外す)

### 3. `type:"html"` ノードは常にプレーンテキスト表示、パース・実行しない [kawaz 経由]

raw HTML のソースはそのまま JSX テキスト子要素として描画する (Preact により自動エスケープされるため `<script>` 等は DOM 注入されない)。

形で見分けて特別扱いするのは以下の 3 種類のみとし、いずれも HTML としては解釈しない:

- **改行タグ `<br>`** (kawaz 2026-11-20): 表セル内などでの行分割用途。属性なしの `<br>` / `<br/>` / `<br />` (大文字小文字不問) を対象とし、属性付きは文字のまま出力する。地の文 (段落・見出し・表セル・強調やリンク文言内) のものを mdast の `break` ノードへ変換し、CommonMark の強制改行と同じ `<br>` 要素で描く。コード内、`&lt;br&gt;`、`\<br>` は文字のまま残す。前処理 `protectTagLikeAngleBrackets` で印を付け、パース後に `text` ノード内の印のみを `splitLineBreakTags` で `break` に分ける (`<details>` 折りたたみの段落再構築時も `break` を維持)。生の HTML 許可リスト方式を採らないのは、行頭 `<br>` が CommonMark の HTML ブロックとして後続行を空行まで飲み込むためである。`MarkdownView` を通る全箇所 (Files プレビュー、Timeline バブル、InlineFileViewer、カタログ、permit 本文) に効く
- **`<details>` / `<summary>` の折りたたみ** (`foldDetailsBlocks`)
- **文書内アンカー `<a id="…"></a>` / `<a name="…"></a>`** (kawaz 2026-11-10): 属性が `id` または `name` の 1 つだけでタグ間が空のものに限る (`DOCUMENT_ANCHOR_RE`)。`id` のみを持つ空要素を描画しタグ文字列は表示しない (見出し内に書いても目次に混ざらない)。`…/files?path=…#<id>` でジャンプできる ([webui-url-grammar](../design/webui-url-grammar.md))。単一文書のみ表示する Files の Markdown プレビュー限定とし、複数バブルで id が衝突しうる Timeline バブルおよびコード内では文字のまま出す

### 4. コードフェンスは `CodeBlock` コンポーネントに委譲、fence の info-string を拡張子とみなして既存の `detectLanguage` テーブルへ通す [提案]

`packages/webui/src/client/components/CodeBlock.tsx` を実装し、`FileViewer.tsx` と同じ「非同期 tokenize、完了までプレーン表示」パターンを共有する。

- fence の `lang` (`ts`, `py` 等) を `detectLanguage("_.${lang}")` へ通すことで `EXTENSION_LANGUAGE_MAP` (`highlight.ts`) の二重管理を避ける (未対応言語は plain フォールバック)
- `<code>` 要素には CommonMark 慣習の `language-<lang>` クラスを残し、コピーしたコードを入力欄へ貼り付けた際に言語情報を復元できるようにする ([DR-0065](./DR-0065-paste-html-as-markdown.md) §4)

### 5. 画像は URL を自動フェッチせず、alt + リンク表示に留める [kawaz 経由]

Markdown 画像 (`![alt](url)`) の URL からは `<img src=...>` を生成しない。安全な URL であれば alt テキストと URL への `<a>` リンクとして表示し、ユーザが明示クリックした場合のみ到達する。自動フェッチを許すとリモート画像 URL の埋め込みだけで閲覧者の IP / UA が第三者サーバへ漏洩するためである。

### 6. ユーザ発言も応答と同じ Markdown の描画にする [kawaz 経由]

kawaz 2026-11-25: 「これなんでユーザ側だけ md プレビューチープなんだっけ? ほぼ使えないよね。」入力欄プレビュー (§15) と送信後の TL 吹き出しの表示を揃えるため、ユーザ発言の吹き出しも応答と同一の Markdown 描画とする (原文は `source` で閲覧可能)。

- **対象と部品**: ユーザ発言バブル (`UserPromptBubble`、`userMessageKind` が `user-prompt` / `slash-command-prompt`) のテキストセグメントを、応答バブルと同じ `LinkedMarkdownView` (`segments.tsx` の `BubbleMarkdownText`) で描画する。見出し・リスト・表・コードブロック・`<br>` / `<details>` (§3)・裸 URL (§7)・実在パス (§8)・図と数式 (§12〜§14) がすべて同様に効く
- **人が書いた他の吹き出し** (kawaz 2026-11-25): 未送信の FAB 下書き (`DraftBubble`) および人のコメント (`CommentBubble`: 送信済み・未送信・btw 質問・返信コメント、💬 フィルタ内含む) も同一の描画 (`UserWrittenText`、`.tl-text` 要素、単独改行の扱いも同じ。訳タブなし) とし、添付置換後の届く形を描画する ([DR-0062](./DR-0062-comments.md) §13)
- **単独改行の扱い**: `.tl-text` の `white-space: pre-wrap` により、mdast の `text` に残った `\n` をそのまま改行表示する。改行を `break` (`<br>`) に変換しない (`<br>` だと描画テキストから改行が消え、TL 検索で前後行の文字が連結してしまうため、§11)。入力欄プレビュー (§15) も同じ指定を共有する
- **足元の `md | source` 切替** (kawaz 2026-11-20 / 2026-11-25): 既定は `md`、`source` はリンクも付けない生文字列 (`tl-bubble-source`)。翻訳タブで訳文選択中は応答同様に両方とも訳文を出す ([DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8)。下書き・コメントバブルも同じ `BodyViewTabs` を持ち、選択状態はバブルごとに保持しない (未送信コメントの「直す」編集中は編集欄自身が `md | source` を持つため足元には出さない)
- **添付**: `[FILE<N>:name](<添付パス>)` は Markdown リンクとして読み、添付配信 URL へ置換して画像はインライン表示・その他はリンク表示とする ([DR-0015](./DR-0015-composer-attachments.md) §2.6)
- **範囲選択コメント**: ユーザ発言と FAB 下書きは対象外のまま (`data-comment-text` を付けない、[DR-0062](./DR-0062-comments.md) §2)。送信済みの人のコメントは対象とし、`md` 描画に `data-comment-text` を付けて描画済みテキストから引用を取る (`source` 表示中は対象外)
- **吹き出し外のユーザ文字列**: システム由来行 (`task-notification` 等) の raw 表示に出る user テキストセグメントは、`LinkedPlainText` (`renderPlainTextWithLinks`) で生文字のまま裸 URL (§7)・実在パス (§8)・`[label](target)` (http/https URL・添付・実在確認済みの絶対 / `~/` パスのみ) だけをリンク化する

**記法として解釈される文字の扱い** (kawaz 2026-11-25 承知の上で応答と揃え、保護は足さない):

| 打った字 | `md` の見え方 |
|---|---|
| `[1]: https://example.com/ref` (リンク参照定義) | 行ごと消える |
| `2*3*4`、`a*b*c` | 「234」「abc」(中央が斜体) |
| `__init__` | 太字の「init」 |
| `1. …` の次行の `2026. …` | リストの「2.」(2026 が消える) |
| `\d+\.\w*`、`\[x\]`、`\*`、行末 `\` | `\d+.\w*`、`[x]`、`*`、行末 `\` は消えて改行 (`C:\Users\name` の `\` は残る) |
| `&amp;`、`&lt;`、`&copy;` | 「&」「<」「©」 |
| `<br>` | 改行 (§3) |
| 行頭 `#` / `- ` / `1.` / `>`、`~~x~~`、次行 `---` | 見出し / リスト / 引用 (後続行も継続) / 取り消し線 / 見出し |

`<div>`・`<T>`・`<確認項目>`・`a <b` のようなタグ風表記は §3 の `protectTagLikeAngleBrackets` で文字のまま残る。バッククォート 1 つ、`snake_case_name`、URL 内の `_` も文字のまま残る。

**描画コスト実測** (2026-11-25、コードブロックなしの長いログ発言、中央値): `md` タブ押下から 2 frame 後までは生文字描画比で Chromium 300 行 22.6→37.6ms / 1000 行 16.4→77.4ms、WebKit 300 行 19→37ms / 1000 行 30→103ms。JS 処理単体 (happy-dom) は 300 行 1.2→20.5ms / 1000 行 2.2→56.9ms でほぼ全量が Markdown parse (1000 行で約 65ms)。parse は初回描画と `source → md` 切替時のみで、TL 追記時の再描画では `MarkdownView` の memo により再 parse しない。

### 7. 地の文の裸の URL はリンクにする [kawaz 経由]

GFM の autolink literal (`micromark-extension-gfm-autolink-literal` + `mdast-util-gfm-autolink-literal`) を登録し、地の文の `https://…` / `www.…` / メールアドレスを `link` ノード化する。通常のリンク (`[x](url)`) と同じ経路を通るため、`classifyMarkdownLinkUrl` と新規タブ扱いがそのまま適用される (`www.` 始まりは `http://` 補完)。

- **日本語後続文の切り離し** [提案]: GFM は空白または `<` までを URL とみなすため、空白のない日本語文では後続文まで巻き込まれる (`https://example.com/a。続き`)。`literalAutolinkText` で最初の非 ASCII 文字または `<` で打ち切り、末尾句読点を GFM 規則で落とした残りをテキストへ戻して後続 URL を再探索する (生の IRI は非 ASCII 以降が切れるが、コピーされた URL は percent-encode 済みであり日本語後続文の頻度の方が圧倒的に高いためこちらを優先)
- **除外対象**: 書かれたリンク・`<url>` autolink・inline code・コードフェンス内は対象外。`protectTagLikeAngleBrackets` が退避した `<…>` は非 ASCII 印になるため URL はその手前で切れる

### 8. 地の文の絶対パスは実在するファイルだけリンクにする [kawaz 経由]

地の文の `/…` および `~/…` パス (`findProsePaths`) を inline code / 太字パスと同じ `FilePathLinker` へ通し、daemon の `fs_stat_batch` で実在確認されたもののみリンクにする (`~/` は daemon がユーザ HOME で展開)。見た目は地の文のまま点線下線のみ (`.md-prose-file-link`、チップ化しない)。

- パスは単語途中・相対パス途中・URL の `//` からは開始せず、空白・引用符・括弧・`,`・非 ASCII 文字で終了する (`/tmp/x.mdにある` → `/tmp/x.md`)。末尾の `.` と `:` は文の句読点として外し、行番号 (`/tmp/x.md:12`) は残す
- 相対パス (`docs/x.md`) は `and/or`・`I/O`・日付と区別できないため地の文では探さず、inline code と太字でのみ検出する
- リンクラベル内やファイルリンク化された太字内では `<a>` 入れ子を防ぐためリンク化しない

### 9. Timeline の項目の中で始まった選択は、その項目の外へ広げない [kawaz 経由]

コードのコピー時に選択範囲が隣項目やバブル外へ広がる問題 (特にタッチ端末のハンドル操作) を防ぐため、項目内で開始した選択はその項目に閉じ込める。

- **項目の優先順**: コード塊 (`pre`) > inline code (`.md-inline-code`) > 吹き出し本文 (`.tl-bubble-body`) > thinking 本文 > 吹き出し外の発言 (`.tl-text`)。コード外 (本文) から始めた選択はコードを含めて本文内に閉じ込める。項目外 (fold 見出し等) からの選択は閉じ込めない
- **`user-select: contain` が使えない確認結果** [提案、2026-10-21 確認]:

| 確認先 | 結果 |
|---|---|
| MDN `user-select` | 「`contain` を実装しているブラウザは無い」と明記 |
| MDN browser-compat-data (`css.properties.user-select`) | `all` / `auto` / `none` / `text` のみで `contain` 不在 |
| Chrome 155 / Chrome Beta 157 / WebKit 26.6 (playwright 実測) | `CSS.supports("user-select", "contain")` は `false`、`pre` 内からの drag 選択が外段落まで伸びる |

- **代替実装 (`useSelectionContainment.ts`)**: 選択が広がり始めた時点で `:root[data-select-contained]` と `[data-select-host]` により対象項目以外を `user-select: none` にする
  - 閉じ込め先は `selectstart` で確定し、属性を付与するのは押下中の最初の `pointermove` または非折りたたみ選択になった時点 (ダブルクリック・長押し・Shift+矢印) に限る。単なるクリック (fold 見出し等) で付けないのは、`:root` の `user-select` 切替が文書全体の再スタイル計算を誘発し 2 Timeline 表示時に 1 回 100ms 超かかるためである
  - 選択端の計算自体はブラウザに委ね、JS は属性の付け外しのみ行う (`selectionchange` で端を書き戻すとタッチハンドルと競合するため)。項目外の押下時および非押下での選択解除時に閉じ込めを外す
- **実機確認と保留**: Chrome / WebKit でマウス drag (7 方向) の閉じ込め、および Chrome Pixel エミュレーションでの長押し起動を確認済み。タッチハンドルの drag はエミュレーション不可のため実機未確認 [保留]。`user-select: contain` 実装後に置き換える

### 10. コードにコピーボタンを添える [kawaz 経由]

fence (`CodeBlock`)・tool 入出力や raw 行の `pre`・吹き出しの `source` 表示・Timeline 内ファイル表示・inline code にコピーボタンを付ける (`CodeCopyFrame.tsx`)。成功時は他と同じ 1.5 秒の ✓ (幅不変)。

- **配置**: コードの左上真上 (ボタン下端 = コード上端、左端 = コード左端) に重ねず配置する。Markdown 内のブロック (コードブロック、§12 の箱) の上にはボタン高さ分の余白を確保する (段落間余白 0.7rem だと約 1.2rem のボタンが前段落へ Chrome / WebKit 実測 7.6px 重なるため)。包み要素 (fence は `div`、inline code は `span`) 基準の絶対配置により、折り返した inline code でも 1 行目の先頭を指す
- **表示条件と競合回避**: hover・Tab focus・コードクリック (選択が畳まれている場合のみ。drag 選択後や URL / ファイルリンクのクリックは除外) で表示し、クリック表示・押下後は包み外を押すまで残す。通常時は不可視かつ非クリック可能にする
- **除外・DOM 汚染防止**: リンク文言内の inline code (``[see `x`](…)``) と空出力プレースホルダには付けない (リンク化された inline code ではリンク外に置く)。ボタン文字列は CSS `content` で描画して DOM テキストに置かず (検索・コピーへの混入防止)、読み上げ名は `aria-label` に持つ
- **CSS anchor positioning 不採用** [提案、2026-10-23 確認]: web-features で Limited であり、個別サポートのあるブラウザでも包み基準の配置に劣る:

| 確認項目 | 結果 (Chrome 156 / WebKit 26.6 実測) |
|---|---|
| ボタン下端 − コード上端 | `anchor(top)` で 0〜−1.0px、包み `bottom: 100%` で 0〜−1.2px (差 1.2px 以内) |
| 3 行折り返し inline code の左端 | `anchor(left)` は矩形全体の左端 (2 行目頭) になり先頭より 120px 左へずれる。包み `left: 0` は 1 行目先頭と一致 |
| コード外側の包み要素 | どちらの方式でも必要 (`pre` や `<code>` 内に置けないため) |

- **既知の制約** [保留]: 横スクロールするコンテナ内のコード (表見出し行の inline code 等) では上端にはみ出たボタンがクリップされる (2 行目以降は前行へ重なり視認可能)

### 11. 見出しと段落の文字の末尾に改行を置く [kawaz 経由]

見出し (`h1`〜`h6`) と段落 (`p`) のテキスト末尾に改行 1 文字のテキストノード (`LINE_END`) を置く (kawaz 2026-11-21 / 2026-11-22)。Timeline の画面内検索は描画済みテキストノードを連結して検索するため、末尾改行が無いと入れ子リスト項目 (`- 👺XXXX` と `- Q1 …`) や隣接ブロックの語が繋がって誤ヒットする。検索側に要素種別判定を持たせないための設計である。

- **配置位置**: ブロック内の文字末尾に置く。吹き出しの `white-space: pre-wrap` 下ではブロック内末尾改行は行高を増やさないが、ブロック間 (`</p>` 直後等) に置くと空行として描画される (Chrome 実測: 発言高さ 427px → 640〜700px)。リスト項目 (詰まったリスト・task 項目含む) や `blockquote` 内も段落になるため同様に効く。選択コピー結果も変わらない (Chrome 実測)
- **表セル (`th` / `td`) の除外**: pre-wrap セルの末尾改行はコピー結果に残り、セル区切りタブが改行へ化けて表が崩れる (Chrome 実測: `"左\t右\nc1\tc2"` → `"左\n右\nc1\nc2"`) ため置かない

### 12. ```svg のコードブロックは図として見せる [kawaz 経由]

言語が `svg` (大文字小文字不問) のコードブロックを data URL の `<img>` として図描画する (kawaz 2026-11-22)。`MarkdownView` を通る全箇所 (Timeline バブル・Files プレビュー) で有効とする。

- **安全設計 (`<img>` + data URL)**: inline `<svg>` や `innerHTML` では `<script>`・イベント属性・`<foreignObject>`・外部参照が webui 文書内で動作してしまうが、`<img>` 経由の SVG は secure static mode でスクリプトも外部取得も遮断される (Chrome / WebKit で `<script>` fetch・`onload`・`@import`・`<image href>`・`<foreignObject>` 内 `<img>` がすべて無通信であることを実測確認)。data URL は `data:image/svg+xml;charset=utf-8,` + `encodeURIComponent` とし (base64 より UTF-8 に適合し短い)、根 `<svg>` に `xmlns="http://www.w3.org/2000/svg"` が欠けている場合のみ自動補完する (他の修復はしない)
- **箱 (`FenceFigure`) とタブ**: 罫線枠の上部に「描画 / ソース」タブ (既定: 描画、ソースは `html` 文法でハイライト、`Tabs` / `.tl-thinking-tab`) と種類固有タブ (§13 の mermaid 配色、§12 の「実行」) を配置する。コピーボタン (§10) は箱全体に対して左上真上に 1 つ置き、ソースをコピーする。`svg` / `math` の切替状態はブロック単位で保存しない
- **切替・遅延描画時のスクロール位置保持** (`keep-scroll.ts`、kawaz 2026-11-22):
  - タブ押下 (`pointerdown` / `keydown`) 時にタブ列の画面縦位置を記録し、再描画後の次フレーム (`requestAnimationFrame`) で最寄り縦スクロール容器を即時補正する ([DR-0056](./DR-0056-scroll-motion-by-cause.md))。後から図が描き上がった場合も、押した列が見えていればそれを、無ければ表示領域より上から始まる図の下端を固定する
  - スクロール範囲端を超えて補正が必要な場合は一時的な余白を置いて 0.35 秒 CSS transition で滑らかに縮める (`prefers-reduced-motion` 時は即端止め)。整数 px 丸めの端数誤差は連続補正時に前補正分から差し引いて累積を防ぐ
  - 容器に `overflow-anchor: none` は付けない (通常読書時の他要素伸長にブラウザの scroll anchoring を使うため)。Chromium / WebKit の e2e (`e2e/markdown-mermaid-prefs.e2e.ts`) で 1px 以内の維持を確認済み。`useScrollHold` の末尾追従はタブ押下で解除される
- **エラー・実行・サイズ・配色・検索**:
  - 読み込み失敗 (`error` イベント) 時はソースへ切り替え、描画タブを無効化して「この SVG は描画できないのでソースを表示している」を表示する (内容変更で再試行)
  - sandbox origin 環境のみ「実行」タブを併設し、押下時だけ別タブの sandbox origin でスクリプト実行する ([DR-0067](./DR-0067-svg-script-run.md)。mermaid / math には付けない
  - 種類追加は `renderCodeFence` の 1 か所に集約し、`SvgFigure` / mermaid とも共通の `FenceFigure` を使う
  - `alt` は根 `<title>` 文字列 (無ければ「SVG の図」、mermaid は「mermaid の図」)。`max-width: 100%`、明示的な長さ `width` を持たない図は幅 `30rem` (縦横比維持)。SVG はテーマによらず白下地 (余白付き) に置く (mermaid ダーク時を除く)
  - タブ文字は CSS `content` で描画し検索・コピーへ混入させない (描画中の SVG 内テキストは DOM 外のため検索ハイライト対象外、ソース切替時は対象)

### 13. ```mermaid のコードブロックは描いて図として見せる [kawaz 経由]

言語が `mermaid` のコードブロックを Mermaid で SVG 化し、§12 と同じ `<img>` data URL + `FenceFigure` 経路で表示する (kawaz 2026-11-22。ソースはハイライトなし)。

- **ページ共通の選択と永続化** (`mermaid-prefs.ts`): 「描画 / ソース」と配色 (「ライト / ダーク / システム」) はページ上の全 mermaid 図に一括反映され、`localStorage` (`ccmsg.mermaid.view` / `ccmsg.mermaid.theme`) に保存する (既定: 描画・システム)。ソース選択中は描画を実行せず、一度描いた結果はキャッシュして再利用する
- **2 テーマ同時描画と直列化**: 各図を `default` と `dark` の 2 通りで描画して 2 つの `<img>` として保持し、表示切替は CSS (`data-mermaid-theme`) のみで行う (`--figure-dark-bg` でダーク時の下地を暗くする。`%%{init}%%` 等で図内テーマ指定があればそちらが優先)。`mermaid.initialize` がグローバル設定のため描画は 1 本のキューで直列化する
- **プリデコード差し込み**: 描いた 2 枚は `new Image()` で decode 完了後に DOM へ差し込み、§12 の `keep-scroll.ts` による位置補正を 1 回で完結させる
- **daemon 配信とバージョン固定**: CDN は使わず daemon が配布物 ESM (`dist/mermaid.esm.min.mjs` 32KB + `dist/chunks/mermaid.esm.min/*.mjs` 105 ファイル 5.5MB + `LICENSE`) を `Bun.build` を通さず `/assets/mermaid-<版>/` で immutable 配信する (初回アクセス時にファイル単位で gzip キャッシュ、brotli なし。許可リスト外・`..`・`.map` は 404)。版は `packages/webui/package.json` で `12.3.0` に固定し `client/mermaid-asset.ts` とテストで一致検証する (不一致時は `bun install --frozen-lockfile` を促すエラー)
- **Mermaid 設定とエラー表示**: `securityLevel: "strict"`, `htmlLabels: false` (`<img>` 内では `foreignObject` が描画されないため), 図種ごとの `useMaxWidth: false`, `suppressErrorRendering: true`。描画待ち中は「mermaid で描画中…」、構文エラーは「図を描画できない: `<エラー文>`」、読込失敗は「図を描画できない (mermaid を読み込めない)」、画像 decode 失敗は「この mermaid は描画できないのでソースを表示している」をソースと共に表示し、該当図の描画タブのみ無効化する
- **ライセンス**: MIT。最小化版に本体著作権表示が含まれないため `/assets/mermaid-<版>/LICENSE` を併せて配信する

### 14. TeX の数式を MathML で描く [kawaz 経由]

Markdown 内の TeX 数式を Temml で MathML 化して描画する (kawaz 2026-11-22)。記法は GitHub 準拠とし、強調や `$` 連続などの細部は pandoc 規則に揃える。

- **記法規則**:
  - **インライン**: `$…$` (開始直後・終了直前が空白でなく、終了直後が数字でない、`\$` は閉じない、改行不可。`$5 and $10`・`$ x$`・`$x $`・`$x$1` は非数式) および `` $`…`$ `` (最初の `` `$ `` まで、改行不可)
  - **ディスプレイ**: 1 行内の `$$…$$`、段落全体が `$$…$$` (中身の改行可、空行不可)、および言語 `math` のコードブロック。文と同じ段落で行をまたぐ `$$…$$`、詰めた箇条書き内の複数行 `$$…$$`、空白のみの数式、inline code / コードブロック内、`\$` は対象外。数式内部は Markdown 解釈せず前後空白を除去 (`\ ` は維持)
- **パーサ統合 (`math-syntax.ts`)**: インライン数式は micromark の text 構成要素として inline code と同様に 1 単位化し、内部の `*`・`_`・`~` が外側記法と干渉しないようにする。複数行 `$$…$$` は inline code と同じく区切り・中身・行末を別 token に分ける (同行 token にすると段落末閉じ時に micromark 後処理が停止しなかった実測あり)
- **安全描画 (Temml + DOMPurify → Preact)**:
  - `temml.render` で MathML 名前空間付き DOM を生成し、その場で DOMPurify (MathML profile) を通した上でタグ・属性・テキストの木へ変換して Preact ノードとして描画する (`renderToString` 経由だと `mo` 内要素が HTML 扱いされてサニタイズ消失するため)。`innerHTML` 禁止 (§1) を維持する
  - Temml オプション: `annotate: true`、`throwOnError: true`、`trust: false` (`\href` / `\url` / `\includegraphics` / `\class` / `\style` / `\id` / `\data` 拒否)、`maxExpand: 1000`、`maxSize: [50, 600]`
  - DOMPurify 許可追加: `semantics` / `annotation` / `encoding`、`class` / `style`、`form`、`span` (`id` は衝突防止のため除去)
  - 描画失敗時は TeX をコード見た目で出し「数式を描画できない: `<Temml エラー 1 行目>`」を添える
- **式番号・箱・遅延配信**:
  - 自動式番号 (`equation` / `align`) は CSS counter が containment で閉じるため文書頭から自前で連番付与する (`\ref` / `\eqref` は空)。番号付き環境の `semantics` のみ全幅化 (WebKit では式直後に寄る既知制約)
  - ```math コードブロックのみ §12 の箱 (`FenceFigure`) に入れ、文字色を継ぐため白下地は画像 (SVG / mermaid) 限定とする。`$…$` / `$$…$$` は箱に入れない
  - Temml・DOMPurify・`Temml-Local.css` (約 260KB、`\mathscr` 用 `Temml.woff2` 約 9KB は `temml-font-plugin.ts` で data URL 埋め込み) は `math-typeset.ts` で dynamic import し、`Bun.build` の別 chunk として配信する (stylesheet は constructed stylesheet で初回のみ登録)。読込中は TeX 原文を表示し、読込失敗時は「数式の描画の部品を読み込めない」を表示する
- **検索・コピーの観測挙動** [保留]: `annotation` は大きさ 0 でもテキストノードが残るため画面内検索が TeX 原文や「記号 + 原文」跨ぎにヒットしうる。選択コピーは `annotation` を含まず記号が改行区切りになる (ブラウザ MathML の挙動)

### 15. 本文を書く欄に md | source の切り替えを置く [kawaz 経由]

kawaz 2026-11-25: 「コメント/プロンプト入力のフォームに md プレビューモードつけてほしい」。送信前にバブルと同じ描画を確認できるようにする。

- **対象 textarea**: 右下入力欄 (`SessionInputComposer`)、コメントフォーム (`CommentForm`)、未送信コメント編集 (`CommentEdit`)、Status の起動・再起動・fork の prompt (`StatusSessionForms`)、サイドバー新規セッションの `PROMPT` (`SessionCreator`)
- **合体ボタン (`BodyViewTabs` / `.joined-buttons`)**: `source` (既定、入力) と `md` (プレビュー) を隙間なく 1 枠に繋いだ合体ボタンとし、3 分割送信ボタン ([DR-0062](./DR-0062-comments.md) §3) と CSS 規則を共有する。外枠・縦仕切り・選択塗りは `--accent` で揃え、文字間隔は `--joined-divide` (`1.5ch`、両区画で折半)、両端は `--joined-radius`、最小幅は `--joined-min` (`5ch`、中央寄せ) とする。吹き出し足元で翻訳タブと並ぶ際は 2 つの合体ボタンを間隔を空けて並べる ([DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8)
- **配置順** (kawaz 2026-11-25「ファイル添付のクリップが一番左、次が貼り付け、次が (md|source) です」): 操作行の左から 📎 (添付) → 📋 (貼り付け、[DR-0065](./DR-0065-paste-html-as-markdown.md) §8) → `md | source` (📎 の無い欄は 📋 → `md | source`)
- **プレビュー描画と状態保持**: `md` 選択時は textarea と同位置・同サイズの箱に `MarkdownView` (§6 と同じ `white-space: pre-wrap`、添付 `[FILE<N>]` は完了分を `[FILE<N>:<名前>](<パス>)` 置換して描画) を表示する。textarea は `visibility: hidden` で残し、中身・カーソル・選択・スクロール・undo 履歴を保持する (`source` 復帰時にフォーカス返却)。送信・後で・btw・閉じる・📎 は `md` 中も操作可能で、送信後や閉じて開き直した際は `source` へ戻す (状態は永続化しない)。プレビュー箱はパネルのドラッグ移動対象から除外する

## Bundle size (実測、DR-0004 のビルドレス方針への影響評価)

`GET /assets/app.js` (`createWebuiApp` 経由、serve-time bundle) を導入前後で実測 [提案]:

| | raw (bytes) | gzip (bytes) |
|---|---:|---:|
| 導入前 | 124,060 | 32,913 |
| 導入後 | 453,389 | 74,630 |
| 差分 | +329,329 | +41,717 (**+40.7 KB gz**) |

委譲時点の見積もり「+22KB gz」に対し、実測は約 1.85 倍の **+40.7KB gz** だった [提案、確定事実として記録]。主因は `@mizchi/markdown` が import する MoonBit コンパイル済みパーサ本体 (未 minify 456KB) であり、`./highlight/*` サブモジュールは tree-shaking で除外済みであることを確認した (その後のパーサ差し替え後の実測は下記 Addendum 2026-08-13 を参照)。

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| `toHtml()` / `toHtmlLiteral()` + `dangerouslySetInnerHTML` | 不採用 [kawaz 経由]。`javascript:` URL が素通しになる XSS を実測確認済み |
| `marked` (次点候補) | 不採用 [kawaz 経由]。標準 mdast を返さず mdast → JSX walker 方針に乗らない |
| `micromark` / `snarkdown` | 初版時点で不採用 [kawaz 経由]。`snarkdown` は HTML 文字列返しで XSS リスクあり (`micromark` は Addendum 2026-08-13 で `mdast-util-from-markdown` 経由にて採用へ変更) |
| ユーザ発言は生文字のまま URL・実在パス・`[label](target)` のみリンク化 | 不採用 (kawaz 2026-11-25)。入力欄プレビュー (§15) と吹き出しが食い違い実用性に欠ける。原文は `source` で読める |
| ユーザ発言のみ単独改行を mdast `break` に変換 | 不採用。`white-space: pre-wrap` で改行表示は既に成立しており、`break` 化すると描画文字から改行が消えて TL 検索で前後行が繋がる (§11) |
| 画像を `<img src>` で自動表示 | 不採用。レンダリング即座の外部リクエストで閲覧者の IP / UA が第三者へ漏洩する (§5) |

## Consequences

- アシスタント発言・ユーザ発言とも見出し・リスト・コードブロック・表・図・数式を伴う読みやすい形式で表示される
- 初版導入時は gzip +40.7KB 増えたが、Addendum 2026-08-13 の差し替えによりパーサ差し替え差分は +5.5KB gz となった
- `type: "html"` や安全でない URL は情報を残しつつ無害化され、悪意ある transcript 内容がブラウザ上でコード実行される経路を塞げる

## Next steps

1. dogfood: 実際の transcript (コードブロック・テーブル・リンクを含むもの) で表示確認 (kawaz)
2. bundle サイズが実運用上問題になった場合、markdown レンダリングパスの dynamic import 化を検討

## Addendum 2026-08-13 (kawaz): パーサを mdast-util-from-markdown へ差し替え — §上記の `@mizchi/markdown` 採用を supersede

`@mizchi/markdown` 0.6.5 に実バグ 7 種を実測確認した (リスト継続行による list 分断 / strong 内 inline 後のテキスト重複 / link reference 非対応 / inline HTML の link 誤生成 / ネスト emphasis 不発 / tab インデント非対応で `\tcode` が先頭文字を欠損 / position のコードポイント単位・入れ子リセット破損)。週次 DL 42 の実質単独メンテでワークアラウンド蓄積コストが上回るため、パーサのみ差し替える:

- **`mdast-util-from-markdown` + micromark / mdast の GFM 個別拡張 (`table` / `strikethrough` / `task-list-item` / `autolink literal`)** を採用する。`parse(src): Root` の同型差し替えであり、自前 JSX renderer は無改修とする (比較調査正本: [docs/findings/2026-08-13-markdown-parser-comparison.md](../findings/2026-08-13-markdown-parser-comparison.md))
- 初版の `micromark` 不採用理由「mdast 変換を自前で組むコストが高い」は実態と不一致だった (`mdast-util-from-markdown` が公式変換を提供)
- GFM 拡張は集約パッケージ (`mdast-util-gfm`) ではなく個別登録とし、footnote は非搭載とする
- 地の文の裸 URL は §7 の通りリンク化する。inline code の中身全体が 1 つの許可済みスキーム URL (空白なし、`classifyMarkdownLinkUrl`) として読める場合は code 見た目のまま `<a>` で包む (スキーム無しの `rows` や `docs/x.md` は code のまま、ファイルパスは `FilePathLinker` が判定)
- ソース前処理 `protect*` は 4 個から 1 個へ削減する。残る `protectTagLikeAngleBrackets` は CommonMark の HTML ブロックの貪欲さと no-raw-HTML ポリシーへの対策として存続する
- **サイズ実測**: 実バンドル gzip **+5.5KB** (270.5 → 276.1KB)。上記 Bundle size 節の +40.7KB gz は `@mizchi/markdown` 導入時の値であり、差し替え後は本実測値が正となる
