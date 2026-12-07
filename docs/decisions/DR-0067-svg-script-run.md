# DR-0067: svg のスクリプトを preview と同じ sandbox origin で実行する

- Status: Accepted (2026-11-26) — ✅ 実装済み (protocol の `sandbox_grant_svg`、daemon の `sandbox.ts` の文字を持つ grant と `server.ts` の op、webui の `FenceFigure` の「実行」の区画・`SvgFigure`・`FileViewer` の `SvgFileTabs`・`sandbox-open.ts`)
- Date: 2026-11-25

## Context

webui は、markdown の `svg` コードブロックと `.svg` ファイルを `<img>` として描画している ([DR-0010](./DR-0010-timeline-markdown-rendering.md) §12)。`<img>` として読み込んだ SVG ではスクリプトが動作しないため、動的な図は静止画になる。

kawaz の依頼 (2026-11-25、[issue](../issue/archive/2026-11-25-lean-highlight-and-svg-script-run.md) の 2): svg のブロックとファイルに「描画 | ソース | 実行」を付ける。既定は描画とし、実行の選択は保存しない。

ccmsg には、信頼しない HTML のスクリプトを安全に実行する仕組みが既にある。FileViewer の「HTML として開く」(preview、[DR-0030](./DR-0030-sandbox-origin-serving.md)) で、現行実装 (`packages/daemon/src/sandbox.ts`、`FileViewer.tsx` の `SandboxActions`) は次のとおり。

- webui が op `sandbox_grant { sid, path, kind }` (user role のみ) で URL を取得し、別タブで開く (開き方は DR-0030 §7.2: opener を切り、`Referer` を付けない)。hello の `sandbox_available` が無い環境では導線を出さない
- URL は webui と別 site の origin (`sandbox_origin_template` の `{gid}`) を使い、path の先頭に秘密の token を持つ。grant は daemon のメモリ上のみに保持し、30 分で失効する
- daemon はリクエストごとに `fs_read` 系と同じ境界でパスを読み直す。scope は対象ファイルの親ディレクトリ
- レスポンスには拡張子に応じた MIME、`Content-Disposition: inline`、`Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` に加え、次の CSP を付与する

```
sandbox allow-scripts allow-same-origin; default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors <webui の許可 origin>; form-action 'none'; base-uri 'none'
```

- sandbox origin 宛てのリクエストは daemon の `/ws`・op・webui 配信には到達しない。cookie も発行しない

`.svg` ファイル自体は現行の仕組みでも配信できる (`sandbox_grant` は拡張子を見ず、MIME 表は `.svg` を `image/svg+xml` に対応付けている)。現状は webui が導線を HTML ファイルに限定しているだけ。このレスポンスヘッダで SVG を開いた際に SVG 内のスクリプトにできることは、[findings](../findings/2026-11-25-svg-script-run-sandbox.md) の「preview と同じ応答ヘッダで svg を開いた時」で実測済み (スクリプトは動作し、同一ディレクトリのファイルは読める。外部および webui への fetch・画像・WebSocket はブロックされ、新規ウィンドウも開けない。ただし自身のタブを外部 URL へ遷移させることはできる)。

## 目的

ユーザが実行を選択した SVG のスクリプトを、preview の HTML と同じ場所・同じ保護機構で動作させる。SVG 専用の保護機構は別途設けない。

守るべき原則:

1. ユーザが「実行」を選ばない限りスクリプトは動かない (描画の既定は変えない)。実行の選択は記憶しない
2. SVG のスクリプトが動く場所は sandbox origin の文書とし、CSP 等のレスポンスヘッダは preview と同一にする
3. 読み取り可能な範囲を広げない。ファイルは `fs_read` 系の境界のまま、コードブロックは webui が既に保持している文字列のみとする

増やしたくないもの:

- SVG 専用の保護機構 (専用の受け皿 HTML、専用の CSP、webui と受け皿間の独自プロトコル)。preview の保護を変更した際、HTML と SVG の双方に同じ変更が効くようにする
- webui の origin から配信される、スクリプト実行可能な文書
- daemon の新しい HTTP ルート

SVG のスクリプトに許可・禁止される範囲は preview の HTML と一致させる。preview で許容している挙動を SVG にだけ禁止しない。

## 前提

| 前提 | 満たさない場合 |
|---|---|
| sandbox origin が設定されている (`sandbox_available`) | 実行の区画を表示しない (preview の導線と同様) |
| sandbox origin の文書が webui origin の `/fs-serve` (SVG) や `/attachment` (HTML) へ自身を遷移させても、スクリプトが webui origin で動作しない (これら 2 経路のヘッダ修正が入っていること) | preview の HTML と同じ穴が SVG 実行にも残る。本 DR の範囲では塞がない |

## Decision

### 1. `.svg` ファイル

daemon 側の変更は不要。webui は `.svg` ファイルのビューア (`FileViewer`) のヘッダに「描画 | ソース | 実行」を表示し、実行時は preview と同じく `sandbox_grant` の URL を開く。

- 切り替え UI は、markdown ファイルの「コード | プレビュー」と同じヘッダの連結ボタン (`.viewer-mode-toggle.joined-buttons`、aria-label「表示モード」) に配置する
- 「描画」は現行の画像表示 (`/fs-serve` の `<img>`)、「ソース」は `fs_read` の内容を他のテキストファイルと同じビューア (行番号・検索・編集) で表示する
- 描画 / ソースの選択状態はファイルごとに保持せず、別ファイルを開くと描画に戻る (元のファイルに戻っても描画)。保存もしない
- 画像読み込みに失敗した `.svg` (`<img>` の `error`) は「実行」を押せなくし、`title` に理由を出す (§3)。失敗判定はその読み込み限りとされ、↻ や保存でファイルを再読み込みすれば再描画・再判定する (サイズが変わらない修正でも同様)
- daemon がバイナリ判定した `.svg` (先頭に NUL を含む UTF-16 等で `fs_read` が本文を返さないもの) は「ソース」を押せなくする。区画は残し、`title` に「このファイルはバイナリなのでソースを表示できない」を出す
- SVG が相対パスで参照する同一ディレクトリの画像は、scope 内のため読み込み可能

### 2. `svg` コードブロック

コードブロックの中身はファイルではないため、`sandbox_grant` には渡せない。そこで op を 1 つ追加する。

- `sandbox_grant_svg { content }` (user role のみ)。返り値は `sandbox_grant` と同じ `{ gid, token, url, exp }`
- daemon は `content` を grant とともにメモリ上に保持し、既存の sandbox origin 配信経路上で `/<token>/figure.svg` を `image/svg+xml` として返す。レスポンスヘッダは preview と同一で、ファイル I/O は行わない
- `gid` は発行のたびに新規生成する (図ごとに別 origin)。有効期限と失効ルールは既存の grant と同じ (30 分、`sandbox_revoke`、daemon 再起動で消滅)
- 有効期限内のテキスト grant が保持するコンテンツ合計は 8 MiB まで (`SANDBOX_SVG_TOTAL_MAX_BYTES`、UTF-8 バイト数)。発行時に上限を超える場合、古いテキスト grant から期限を現在時刻に縮めて中身を解放する。期限短縮された grant の URL は通常の期限切れと同じ応答 (410、以後は 404) になる。ファイル grant は計測対象外であり、解放しない
  - 8 MiB の根拠: 1 件上限 (512 KiB) の 16 件分。別タブで複数の図を見比べる用途を想定し、最大サイズの図でも 16 枚までは落ちない容量とした。daemon のメモリ消費はクリック回数によらず 8 MiB で頭打ちになる。解放後に影響が出るのは古いタブをリロードした時のみで、SVG は単一文書で追加リソースを読まないため、開いているタブの動作には影響しない
- `content` は 512 KiB まで (`FS_READ_MAX_BYTES`、UTF-8 バイト数。webui が読める SVG ファイル上限と揃え、op 1 行のサイズも抑える)。超過時は `invalid_args` で拒否し、webui 側でも「実行」を押せなくして理由を表示する
- テキスト grant が応答するファイル名は `figure.svg` のみ (別名や空名は 404)。不正 token・期限切れ・取り消し後の応答はファイル grant と同じ (404 / 410)。`?dl=1` もファイル grant と同じヘッダでダウンロード動作になる
- webui が渡す文字列は、`<img>` 描画時と同じ加工済みの文字列 (ルート `<svg>` に `xmlns` が無ければ補完したもの、[DR-0010](./DR-0010-timeline-markdown-rendering.md) §12)。`xmlns` が欠けたままだと SVG 文書として解釈されず、スクリプトも動作しない

渡せるのは webui が既に保持している文字列のみであり、daemon が読み取れる範囲は広がらない (DR-0030 §5)。追加する機能は「grant がファイルの代わりに渡された文字列を保持できる」点だけで、経路・origin・レスポンスヘッダは既存のまま。

### 3. UI と表示位置

- コードブロックには、既存の「描画 | ソース」部品 (`FenceFigure` の `Tabs`、離れて並ぶ小さなタブ `.tl-thinking-tab`) に 3 つ目の区画として「実行」を追加する。新しいスタイルは作らない。`.svg` ファイルはヘッダの連結ボタンに追加する (§1)
- 「実行」はインライン iframe ではなく別タブで開く。切り替えではなくアクション操作なので、押しても選択は描画 (またはソース) のまま維持する。状態は保存せず URL にも書かない。タブの開き方は preview と共通の関数 (`sandbox-open.ts`) を使う ([DR-0030](./DR-0030-sandbox-origin-serving.md) §7.2): 押下時に空のタブを 1 つ開いて opener を切り、grant 取得後に `Referer` なしで URL を流し込む。grant が拒否された場合、または 8 秒のタイムアウト内に応答が無い場合は、開いたタブを閉じる
- 押下するまで `sandbox_grant` / `sandbox_grant_svg` は呼ばない
- `sandbox_available` が無い環境 (および app 外で描画する見本帳・単体描画) では「実行」区画を出さない
- 実行できない場合は区画を無効化し、`title` に理由を表示する:
  - 描画できない SVG (`<img>` 読み込み失敗): 「この SVG は描画できないので実行できない」
  - コードブロックの中身が 512 KiB 超: 「この SVG は 512KB を超えるので実行できない」
- grant が拒否された際のエラー文は、コードブロックでは図コンテナの注記 (`.md-figure-note`)、`.svg` ファイルではヘッダのバナー (`.viewer-banner`) に表示する。実行可能な時の `title` は「別 origin の新しいタブで SVG として実行する」
- 対象箇所: `svg` コードブロックが図として描画される場所 (`renderCodeFence` を通る非 restricted な `MarkdownView`: エージェントの応答・ユーザ発言・下書き・コメント吹き出し ([DR-0010](./DR-0010-timeline-markdown-rendering.md) §6)、Files の markdown プレビュー、Timeline 内のファイル表示、入力欄の md プレビュー) および `.svg` ファイルビューア。restricted な描画 (Timeline の (u1) の msg、ccmsg の人の msg) は SVG を図にしないため対象外
- mermaid と数式には付けない

別タブで開く理由は、SVG 内のスクリプトが webui のタブに影響するのを防ぐため。インライン iframe では、WebKit で SVG スクリプトが webui のブラウザ履歴を戻したり、無限ループ中に webui が無応答になったりする事象を確認した。別タブではいずれも発生しなかった (findings)。

### 4. 検証

- **単体テスト** (`packages/daemon/test/sandbox-svg.test.ts`): テキスト grant のレスポンスヘッダが同一内容の `.svg` ファイル grant と完全一致すること (`Content-Type: image/svg+xml`、CSP、`?dl=1` を含む)。不正 token・別ファイル名・期限切れ・取り消し後の応答。発行ごとの別 gid。512 KiB (UTF-8 バイト数) 超過の拒否。実 listener 上で user role のみ呼び出せること、未設定時の `sandbox_not_configured`、テキスト grant の Host 宛てリクエストが `/ws`・`/attachment`・`/fs-serve`・webui 配信に到達しないこと
- **DOM テスト** (`packages/webui/test/svg-run.dom.test.ts`): 区画の表示条件 (`sandbox_available`、app 外、数式)、押下まで op を呼ばないこと、押下後の選択維持、`xmlns` 補完済み文字列の送信、無効時の理由、拒否時のエラー表示
- **E2E** (`packages/webui/e2e/svg-run.e2e.ts`、Chromium / WebKit): 実行押下で別タブに sandbox origin の SVG 文書が開きスクリプトが動作すること (webui 文書内では動かない)。応答・ユーザ発言の SVG ブロック、`xmlns` 無しブロック、`.svg` ファイルの各ケース。押下まで op が飛ばず、押下後も選択が維持されること。mermaid と数式には区画が無いこと。描画不可 `.svg` で実行が無効なこと。`sandbox_available` 無しで区画が一切出ないこと
- **E2E** (`packages/webui/e2e/sandbox-open.e2e.ts`、Chromium / WebKit): preview と SVG 実行の双方で、押下時に増えるタブが 1 つだけで `about:blank` が残らないこと、開いた文書の `window.opener` が null で webui に触れないこと、`Referer` と `document.referrer` が空なこと、grant 拒否時に開いたタブが閉じること

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 実行をインライン iframe (`src` に grant URL) で表示する | 本文中で動いて切り替えらしく見えるが、SVG スクリプトが webui タブ内で動作する。WebKit で webui の履歴操作や無限ループによる応答停止が起きた (findings)。サイズ・停止・キャンセルの仕様も別途必要になる |
| `.svg` ファイルだけ先行実装し、コードブロック用 op (`sandbox_grant_svg`) は足さない | daemon・protocol 無変更で済むが、応答に書かせた図を実行できない。応答内の図を実行する用途が主目的 |
| 受け皿 HTML を sandbox iframe で開き、さらに中の sandbox srcdoc に SVG を入れる 2 段構成 (dirview 方式) | dirview は別 origin やレスポンスヘッダを持てないための構成。ccmsg は両方を備えており、preview が既に同機構で動いている |
| webui 側で受け皿を持つ (`/assets` の HTML、srcdoc、`data:` URL) | SVG 専用の受け皿と約束が増える。`/assets` の HTML は webui origin からスクリプト実行可能な文書を配ることにもなる |
| SVG にだけ preview より厳しい CSP を適用する | SVG 専用の保護になる。保護を強めるなら preview の CSP 自体を変更すべき |
| コードブロックの中身を添付アップロード経由で daemon に預ける | 添付は webui origin から配信されており sandbox origin に乗っていない (DR-0030 の Phase 3) |
| 「実行」の選択状態を記憶する | 原則 1 に反する |

## Consequences

- SVG スクリプトにできることは preview の HTML と同じ (同一ディレクトリのファイル読み取りや外部 URL への自身遷移が可能、findings)
- sandbox origin 未設定の環境では SVG を実行できない
- protocol に op `sandbox_grant_svg` を追加する。webui のみが呼ぶ op で hooks bundle は変わらないため、`PROTOCOL_VERSION` は上げない ([DR-0002](./DR-0002-daemon-supervision.md) §4)。daemon の grant がファイルに加えて文字列を保持するようになり、1 件最大 512 KiB、合計最大 8 MiB を最長 30 分メモリに持つ (§2)。発行ごとに新規 grant になるため、小容量の grant は押下回数ぶん増える (期限で解放)
- コードブロックの SVG は単一文書として配信するため、相対パスの外部リソースは参照できない
- webui は現在 `sandbox_revoke` を呼んでいないため、grant は期限まで残る (preview と同様)

## 関連

- [issue 2026-11-25](../issue/archive/2026-11-25-lean-highlight-and-svg-script-run.md) — 依頼 (2. svg のスクリプトの実行)
- [DR-0030](./DR-0030-sandbox-origin-serving.md) — sandbox origin の配信 (preview)
- [DR-0010](./DR-0010-timeline-markdown-rendering.md) §12 — svg コードブロックの描画と「描画 | ソース」コンテナ
- [findings 2026-11-25](../findings/2026-11-25-svg-script-run-sandbox.md) — sandbox と CSP 下で SVG スクリプトにできることの実測
