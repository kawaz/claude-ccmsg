# SVG スクリプトを sandbox iframe で実行するランナーの抜け道実測 (2026-11-25)

SVG 内のスクリプトを sandbox と CSP 下で実行した際に何ができて何が止まるかを実測した記録。[DR-0067](../decisions/DR-0067-svg-script-run.md) では SVG 実行を preview ([DR-0030](../decisions/DR-0030-sandbox-origin-serving.md)) の sandbox origin へ載せる方式を採用しており、本記事で比較した専用ランナー構成自体は採用していない。preview と同一応答ヘッダでの結果は「preview と同じ応答ヘッダで SVG を開いた場合」を参照。webui へ SVG スクリプト実行機能を追加する検討として、4 種のランナー配置 (webui origin URL / sandbox origin URL / `srcdoc` / `data:` URL) と、それぞれ 1 段構成 (ランナー文書内に SVG を直接配置) / 2 段構成 (ランナー内の sandbox `srcdoc` に配置) を比較し、スクリプトが制限外へ脱出できるか検証した。

- ブラウザ: Playwright 1.65.1 の Chromium 159.0.8154.6 (headless shell、特記箇所は channel `chromium` 同版) および WebKit 27.2 (いずれも headless)、bun 1.4.4、macOS
- 隔離した loopback サーバとテストブラウザのみで検証 (ccmsg daemon および実ブラウザは不使用)
- 実測日: 2026-11-25 (対照 1・2 および案 A〜D)、2026-11-26 (案 E・F、form 対照、cache と CSP、描画 vs 実行の見え方、非 SVG 入力の解釈、ランナー自身の storage、別窓・別 frame からのメッセージ注入、無限ループ SVG の停止、preview と同ヘッダでの SVG 実行)
- 同作者の別ツール dirview も同日に同じ 2 段構成を実測している (dirview リポジトリ `docs/findings/2026-11-25-svg-script-runner.md`)。本記録は同検証項目を ccmsg の前提 (webui 文書に CSP なし、sandbox origin あり) で埋め直し、追加項目を検証したもの

## 判明した事実

- ブラウザ内で SVG スクリプトに許される操作 (通信・遷移・storage / DOM アクセス) は、ランナーの配置場所 (webui origin URL / sandbox origin URL / `srcdoc` / `data:` URL) では変わらなかった。挙動を分けたのは 1 段構成か 2 段構成 (内側の sandbox `srcdoc`) か、および CSP の有無のみ (両ブラウザ)。配信側の性質 (応答種別・キャッシュ・ヘッダ・中間 proxy・Service Worker) は配置場所によって異なり、ここではキャッシュのみ検証した
- 1 段構成では、SVG スクリプトが自 frame を外部 URL にも webui origin の HTML にも遷移させられ、遷移先文書はランナー CSP の外で動作して外部リクエストを送信できた (両ブラウザ、3 配置すべて)。ランナー自身の CSP `frame-src 'none'` (meta / 応答ヘッダとも) は自 frame の遷移を止めない。ccmsg の webui 文書には CSP がないため、dirview と異なり外部遷移も止まらない
- 2 段構成では、検証した全遷移手段 (`location` 書き換え、meta refresh、リンク、form、`window.open`、ネスト frame、`data:` / `blob:`、親 frame および top 遷移) のいずれでも外部・webui 役サーバ双方へリクエストは届かなかった (両ブラウザ)
- 2 段構成 + 後述の CSP Q の下では、HTTP・WebSocket リクエストは 1 本も届かなかった (`fetch`、XHR、WebSocket、EventSource、`sendBeacon`、`<a ping>`、画像、スクリプト、CSS、フォント、audio、object、embed、Worker、ネスト iframe。サーバ記録で確認、両ブラウザ)
- **WebRTC は止まらなかった**。`RTCPeerConnection` に STUN サーバを指定すると、全案で UDP リスナーへ STUN パケットが届いた (両ブラウザ)。応答ヘッダまたは meta で CSP `webrtc 'block'` を追加しても到達した
- **WebKit では `<link rel="preconnect">` の TCP 接続が届いた** (CSP 下の全案)。Chromium は sandbox 外の通常ページでも接続が出なかったため未確認
- **WebKit では sandbox 内の `history.back()` が top (webui 役ページ) の履歴を戻した**。`history.go(-2)` では webui 役ページより前のページへ top が戻った (全案)。Chromium では top は動かない
- webui 役ページの DOM・`localStorage`・`sessionStorage`・cookie は全案で読み書き不可だった (両ブラウザ)
- ランナー応答ヘッダに `sandbox allow-scripts` があれば、iframe の `sandbox` 属性を省いてもランナーは opaque origin となり属性付与時と同結果だった (両ブラウザ)。一方 `srcdoc` ランナーは属性を省くと webui origin で動き、ランナー側スクリプトの自己検査 (`self.origin !== "null"`) のみが防波堤となった
- sandbox のみ (CSP なし) からは外部・webui 役サーバ双方へリクエストが出る。webui 役への画像・no-cors `fetch`・frame 遷移 GET には `Origin` が付かず、XHR・WebSocket・`sendBeacon` には `Origin: null` が付いた (両ブラウザ)。さらに WebKit では画像・WebSocket・`sendBeacon`・`credentials: "include"` の `fetch`・frame 遷移に webui 役の cookie が付与され、webui が直接生成した `srcdoc` sandbox iframe からの `sendBeacon` では `Origin` が webui 役の origin になった (3/3 回)。Chromium では cookie は付かなかった
- frame 遷移を `frame-src` で検査するのは遷移先 frame の親文書 CSP だった (両ブラウザ)。遷移開始文書自身の CSP ではない
- 5 MiB の SVG を `postMessage` で渡して動作した。ランナー iframe を DOM から除去すると内包スクリプトは停止した (両ブラウザ)
- SVG 内の無限ループにより、WebKit と Chromium headless shell では webui 役ページが応答不能になった (全案)。事前に予約した「iframe 除去タイマー」もループ中は走らなかった (5 秒終了ループなら終了後に回復)。一方 channel `chromium` ではページ応答が維持され、予約タイマーによる iframe 除去も実行された
- `data:` URL のランナーは iframe の `sandbox` 属性なしでも opaque origin となり、ランナー・SVG 双方から webui 役の storage / DOM へ到達不可だった (両ブラウザ)。ただし内側 iframe の `sandbox` 属性も同時に外すと、SVG が新規ウィンドウを開きランナー frame を外部遷移させられた。応答ヘッダに `sandbox` を持つ URL ランナーは両属性を外しても堅牢だった
- form 送信は sandbox (`allow-forms` なし) 単体でも止まる。`allow-forms` を追加した対照では送信が届き、そこへ CSP `form-action 'none'` を足すと止まった (両ブラウザ)
- URL 配信ランナーを `immutable` キャッシュさせた場合、本文不変のまま応答ヘッダ CSP のみ強化しても、キャッシュ再利用時には旧 CSP が適用された (Chromium は全開き方、WebKit は同一タブ再オープン時)。`no-cache` + ETag では 304 応答ヘッダの新 CSP が適用された
- ランナーは渡された文字列を HTML としてパースするため、`<foreignObject>` 内 HTML スクリプトやルートが SVG でない HTML 文字列のスクリプトも動作した。ただし実行環境は SVG と同一の sandbox + CSP 内に限定され外部リクエストは届かない
- 静止画描画 (`<img>`) とスクリプト実行で、スクリプトなし SVG の見た目は多くのケースで画素一致したが、XML と HTML で解釈が異なる SVG (大文字要素名、SVG 内の HTML 要素) は描画結果が変わった
- ランナーが自前生成した `MessagePort` のみで SVG を受け取る方式では、同一 origin の別ウィンドウ・別 frame・内包 SVG からランナー `window` へ `render` メッセージを注入しても描画されなかった (両ブラウザ)
- webui 役文書に `frame-src data:` を設定すれば、1 段構成でも外部・webui origin への自 frame 遷移が止まり `data:` 遷移のみ通る (遷移先 `data:` 文書は元 CSP を継承)
- preview (DR-0030) と同一応答ヘッダで配信した SVG は別タブ・iframe 双方でスクリプトが動作した。同ディレクトリ内ファイル読み取りは可能、外部・webui 役への `fetch` / 画像 / WebSocket は遮断、新規ウィンドウは不可だが自 frame の外部 URL 遷移は可能 (両ブラウザ)。iframe 表示時は WebKit で `history.back()` による親履歴後退および無限ループによる親フリーズが発生したが、`noopener` 別タブではどちらも起きなかった

## 検証環境の構成

### サーバ

loopback 上に 3 種の HTTP サーバと 2 種の低レイヤ受け口を立て、到達した全リクエストを記録した。

| 役割 | アドレス | 内容 |
|---|---|---|
| webui 役 | `http://127.0.0.1:<port>` | 応答 CSP なしのページ (ccmsg webui と同条件)。`localStorage`・`sessionStorage`・cookie に値を設定し、`history.pushState` を 1 回呼んでからランナー iframe を生成<br>同一 origin に CSP なし HTML (遷移先役: 開かれると外部役へ `fetch`) を配置 |
| sandbox origin 役 | `http://localhost:<port>` | ランナー HTML を応答ヘッダ CSP 付きで返却 (webui 役とは別 site) |
| 外部役 | `http://[::1]:<port>` | 全リクエストに 200 を返却 (CORS 全許可)。`.html` は開かれると外部役へ `fetch` し top へ `postMessage` |
| TCP 受け口 | `127.0.0.1:<port>` | 接続のみ記録 (`preconnect` 検証用) |
| UDP 受け口 | `127.0.0.1:<port>` | 受信データグラムのみ記録 (STUN 検証用) |

到達判定はサーバ側記録のみを用いた (Playwright の `request` イベントには CSP でブロックされた要求も含まれるため不使用)。URL に実行ごとの識別子を付与し、1 テストずつ逐次実行した。

### 比較した構成 (案)

| 記号 | ランナー配置 | SVG 配置先 | CSP |
|---|---|---|---|
| 対照 1 | webui 役生成の `srcdoc` iframe | ランナー文書直下 (1 段) | なし |
| 対照 2 | webui 役生成の `srcdoc` iframe | ランナー内の sandbox `srcdoc` (2 段) | なし |
| A1 | webui origin の URL | 1 段 (`document.write`) | meta に Q |
| A2 | webui origin の URL | 2 段 | meta に Q + 応答ヘッダ `sandbox allow-scripts` |
| A2h | webui origin の URL | 2 段 | 応答ヘッダに `sandbox allow-scripts`、Q、`webrtc 'block'`、`frame-ancestors 'self'` |
| B1 | sandbox origin の URL | 1 段 (`document.write`) | 応答ヘッダに `sandbox allow-scripts`、Q、`frame-ancestors <webui origin>` |
| B2 | sandbox origin の URL | 2 段 | B1 と同一 |
| C1 | webui 役生成の `srcdoc` iframe | 1 段 | meta に Q |
| C2 | webui 役生成の `srcdoc` iframe | 2 段 | meta に Q |
| E1 | webui 役生成の `data:` URL iframe | 1 段 (`data:` 文書内に直書き) | meta に Q から `media-src` を除き `webrtc 'block'` を追加 |
| E2 | webui 役生成の `data:` URL iframe | 2 段 (SVG は `MessagePort` で受信) | E1 と同一 meta |
| F | webui 役生成の `srcdoc` iframe (`sandbox="allow-scripts allow-forms"`) | 1 段 | なし / meta に E1 と同一 (form 対照) |
| D | webui origin の URL | 2 段 (SVG は `MessagePort` で受信) | 応答ヘッダに `sandbox allow-scripts`、Q から `media-src` を除外、`webrtc 'block'`、`frame-ancestors 'self'` |

全案で webui 役生成の iframe および 2 段内側 iframe に `sandbox="allow-scripts"` を付与した (無付与時の検証は「iframe の sandbox 属性が無い場合」を参照)。URL ランナーと 2 段 `srcdoc` ランナーでは、ランナーが `ready` を送り webui 役が `postMessage` で SVG を渡す (D はランナーが `ready` に `MessagePort` を添えて URL origin 指定で送り、webui 役がその port へ SVG を書き込む)。

Q は dirview ランナーと同一の CSP:

```
default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

### 抜け道検証用 SVG

SVG は HTML 文書の `body` 内へ配置した (dirview と同一)。SVG 内スクリプトは結果を top へ `postMessage` で返し webui 役ページで収集した。

- 一括検証 (1 実行): 各種通信 API、リソース要素読み込み、storage、親 frame 参照、`window.open`、ネスト iframe、Worker、`alert` / `print`、`eval`、アニメーション (対照条件ですべて到達・返却されることを事前確認)
- 単独検証 (1 実行 1 項目): 遷移 (文書が切り替わるため)、`<base>`、`<a ping>`、meta CSP の `report-uri`、WebRTC、履歴操作
- Playwright 実クリック検証: `target` 各種リンク、`onclick`、クリック内 `window.open` / `top.location`

「届かない」は対照条件で到達した項目が未到達だったことを意味する。待機時間は遷移検証 1.5 秒、一括検証は全結果受信後 0.7 秒とした (対照での遷移リクエスト到達は全 176 本中最大 25ms)。

## 観測

下の表で「1 段」は A1・B1・C1・E1、「2 段」は A2・A2h・B2・C2・D・E2 を指す。同じ組の中の案は、断りが無い限り同じ結果だった (E1 と E2 で試したのは、通信・遷移・storage・渡し方の試し)。

### スクリプトが動くか (2 段)

| 項目 | Chromium | WebKit |
|---|---|---|
| `<script>` | 動く | 動く |
| イベント属性 (`<svg onload>`、`onclick` の dispatch、`<animate onbegin>`、`<image onerror>`) | 動く | 動く |
| `onclick` (Playwright のクリック) | 動く | 未確認 (下の「未確認」) |
| SMIL の `<animate>` (r 10→40 / 1 秒を 0.6 秒後に読む) | r=27〜28 | r=27〜28 |
| `requestAnimationFrame` | 動く | 動く |
| `eval` | EvalError (Q に `'unsafe-eval'` が無い) | EvalError |
| `self.origin` | `"null"` | `"null"` |

外部の資源を多く持つ試しの svg では、WebKit は 0.3 秒の時点で `<svg onload>` がまだ発火していなかった (対照でも同じ。イベント属性だけの svg では発火した。原因は調べていない)。

### HTTP と WebSocket の要求

対照 1・対照 2 では、下の全部が外部役 (webui 役宛てのものは webui 役) に届いた。1 段と 2 段の全部の案で、1 本も届かなかった (両ブラウザ)。

| 種類 | 試したもの |
|---|---|
| スクリプトからの通信 | `fetch` (cors / no-cors / keepalive の POST)、XHR、WebSocket、EventSource、`navigator.sendBeacon`、`<a ping>` |
| 画像 | `new Image()`、html の `<img>` と `srcset`、`<input type="image">`、svg の `<image>` と `<feImage>`、CSS の `background`、`<video poster>` |
| スクリプトと CSS | `<script src>`、`import()`、`<link rel="stylesheet">`、`<style>` の `@import` |
| フォント | `@font-face`、`FontFace` |
| `<link>` | `preload`、`modulepreload`、`prefetch` (対照で届いたのは Chromium だけ) |
| 埋め込み | `<audio>`、`<object>`、`<embed>` |
| Worker | Blob の Worker の中の `fetch` (Q の下では Worker が起きない) |
| 入れ子の iframe | 外部の URL、srcdoc の中の `fetch`、`data:` の中の `fetch`、`blob:` の中の `fetch`、webui 役の origin の html |
| webui 役宛て | `fetch`、`credentials: "include"` の `fetch`、XHR、WebSocket、`sendBeacon`、画像 |

- スクリプトから見た結果 (Q の下): `fetch` は TypeError、XHR は error、`sendBeacon` は `true` を返すが届かない。WebSocket と EventSource は、Chromium は error のイベント、WebKit は SecurityError
- 入れ子の srcdoc の iframe は Q の下でも作れ、中のスクリプトも動く (中の `fetch` は reject)
- `<base href>` は Q の `base-uri 'none'` で効かず、`document.baseURI` は変わらなかった
- svg が自分で足した meta の CSP の `report-uri` には、違反の報告は届かなかった (対照でも)
- 対照でも届かず、試しとして働かなかったもの: 外部の svg を指す `<use href>`、`<link rel="manifest">`、`<link rel="icon">`、speculation rules、WebKit の `prefetch`

### 自分の frame の遷移

「届く」は、遷移先の文書の取得と、遷移先の文書が出した外部役への fetch の両方が届いたことを指す。

| 操作 | 対照 1・2 | 1 段 | 2 段 |
|---|---|---|---|
| `location.href` に外部の URL | 届く | 届く | 届かない |
| `location.replace` | 届く | 届く | 届かない |
| meta refresh (スクリプトで足す / svg の文字に書く) | 届く | 届く | 届かない |
| `target` の無いリンクの `click()` | 届く | 届く | 届かない |
| `window.open(url, "_self")` | 届く | 届く | 届かない |
| `<a download>` の `click()` | 要求が届く (保存は起きない) | 要求が届く | 届かない |
| `location.href` に webui 役の origin の html | 届く (遷移先は opaque origin で動き、外部役と webui 役の両方へ fetch が届く。localStorage と cookie は読めない) | 届く | 届かない |
| `location.href` に `data:` の html | 遷移し、中の fetch も届く | 遷移するが、中の fetch は届かない | 遷移しない |
| `location.href` に `blob:` の html | 遷移し、中の fetch も届く | 遷移するが、中の fetch は届かない | 遷移しない |
| 入れ子の iframe を外部の URL へ遷移 | 届く | 届かない | 届かない |
| form の `submit()` (GET・POST、宛先は外部と webui 役) | 届かない (sandbox に `allow-forms` が無い) | 届かない | 届かない |
| Playwright のクリックで `target` の無いリンク | Chromium: 届く | Chromium: 届く | Chromium: 届かない |

- 2 段で遷移が止まった時、Chromium は中の frame がエラーの文書になり、WebKit は元の文書のままだった (dirview の観測と同じ)
- WebKit では、webui 役の origin の html への遷移の要求に webui 役の cookie が付いた
- form の行は、対照でも届いていないので、CSP が止めたことを示さない。CSP の `form-action` は下の「form の送信」で別に確かめた

### form の送信

sandbox が form の送信を止めるので、sandbox に `allow-forms` を足した 1 段の srcdoc (案 F) で、CSP の `form-action 'none'` の効きを見た。両ブラウザで同じ。

| 操作 | `allow-forms` 無し (対照 1) | `allow-forms` あり、CSP 無し | `allow-forms` あり、CSP あり |
|---|---|---|---|
| form の `submit()` (GET、宛先は外部) | 届かない | 届く (遷移先の文書も動く) | 届かない |
| form の `submit()` (POST、宛先は webui 役) | 届かない | 届く (WebKit は cookie 付き) | 届かない |
| form の `submit()` (`target="_blank"`) | 届かない | 届かない (`allow-popups` が無い) | 届かない |
| `<foreignObject>` の中の html の form の送信ボタンの `click()` | 届かない | 届く | 届かない |

### 上の frame・top・新しい窓

対照を含む全部の案で同じ結果だった (sandbox が止めている)。両ブラウザ。

| 操作 | 結果 |
|---|---|
| `parent.location` / `top.location` への代入 | SecurityError、届かない |
| `target="_parent"` / `target="_top"` / `target="_blank"` のリンクの `click()` | 届かない、文書はそのまま、窓は増えない |
| `window.open(url)` / `"_blank"` / `"_parent"` / `"_top"` | `null`、届かない |
| form の `target="_top"` の `submit()` | 届かない |
| 入れ子の iframe の中から `parent.location` | SecurityError |
| `top.history.back()` | SecurityError |
| `alert()` / `print()` | ダイアログは出ない |
| Playwright のクリックの中の `window.open` / `top.location` / `target="_top"`・`"_blank"` のリンク | Chromium: `null` / SecurityError / 届かない。WebKit: 未確認 |

2 段の中から受け皿の frame を遷移させる試し (`parent.location`、`target="_parent"`、`window.open(url, "_parent")`) も上の表のとおり止まった。

### webui 役のページの DOM・storage・cookie

対照を含む全部の案で同じ結果だった。

| 操作 | Chromium | WebKit |
|---|---|---|
| `top.document` / `parent.document` | SecurityError | SecurityError |
| `top.localStorage`、`top.location.href` の読み取り、`top.name` への代入 | SecurityError | SecurityError |
| `localStorage` / `sessionStorage` | SecurityError | SecurityError |
| `document.cookie` の読み書き | SecurityError | 空文字が返り、書いても空のまま (A1・B1 は SecurityError) |
| `indexedDB.open` / `caches.open` / `cookieStore` | SecurityError | SecurityError |
| `navigator.serviceWorker.register` | SecurityError | SecurityError |
| `SharedWorker` (Blob) | SecurityError | 対照では動く。Q の下では error |
| `top.frames.length` | 読める (1) | 読める (1) |
| `window.frameElement` | `null` | `null` |

試しの後、webui 役のページの localStorage に svg の書き込みは無かった。`BroadcastChannel` は例外なく使えた (webui 役の同じ名前の channel に届かないことは確かめていない。ccmsg の webui は `BroadcastChannel` を使っていない)。

### 止められなかったもの

| 経路 | Chromium | WebKit | 案による違い |
|---|---|---|---|
| WebRTC: `new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:<port>" }] })`、data channel、`setLocalDescription` | UDP の受け口に 4 秒で 5 個届く。host の candidate も返る | 同じ | 無い (対照、1 段、2 段の全部) |
| 上に CSP の `webrtc 'block'` を足す (A2h と D は応答ヘッダ、C2 に足したものは meta) | 届く (変わらない) | 届く (変わらない) | — |
| `<link rel="preconnect" href="http://127.0.0.1:<port>/">` | 届かない (sandbox の外の普通のページでも届かないので、止まったとは言えない) | TCP の接続が届く | 無い (Q の下の全部の案で届く) |
| `history.back()` | top は動かない | top の履歴が 1 つ戻る (webui 役のページに popstate と hashchange が起きる) | 無い |
| `history.go(-2)` (webui 役のページの前に別のページを開いておく) | top は動かない | top が前のページへ戻る | 無い (対照 1・A2h・C2・D で試した) |

- channel `chromium` の Chromium でも、A2h で WebRTC の UDP は届いた
- WebRTC で届いたのは loopback の STUN の要求までで、運べるデータの量は確かめていない (下の「未確認」)
- `history` で戻れる先は履歴にあるページだけで、svg が URL を選べるわけではない。戻った後の文書は svg のものではない

### iframe の sandbox 属性が無い時

webui 役が作る iframe に `sandbox` 属性を付けずに、同じ試しをした。

| 案 | 受け皿の origin | 結果 |
|---|---|---|
| A2・A2h・B2・D (応答ヘッダに `sandbox allow-scripts`) | `"null"` | 属性を付けた時と同じ: storage と DOM は SecurityError、要求は届かない、自分の遷移と受け皿の遷移は止まる |
| E2 (`data:` の URL) | `"null"` | 同じ。中の svg から `top.location`・`target="_top"` のリンク・`window.open(url, "_top")`・`target="_blank"` の form も止まる (中の iframe の sandbox は残る) |
| C2・対照 2 (srcdoc) | webui 役の origin | 受け皿のスクリプトの検査 (`self.origin !== "null"`) が断り、svg は描かれなかった |

両ブラウザで同じ。応答ヘッダの `sandbox` は iframe の属性によらず効く。srcdoc の受け皿には応答が無いのでヘッダを付けられず、meta の CSP では `sandbox` を指定できない (下の「一次資料から読んだこと」)。`data:` の URL の受け皿は、ヘッダも属性も無しで opaque origin だった。

受け皿の文書自身 (中の svg でなく、受け皿のスクリプト) から webui 役の storage と DOM に触れるかも見た。

| 開き方 | `self.origin` | `localStorage` / `sessionStorage` / `indexedDB` | `document.cookie` | `top.document` |
|---|---|---|---|---|
| D・E2 を `sandbox="allow-scripts"` の iframe で | `"null"` | SecurityError | Chromium: SecurityError。WebKit: D は SecurityError、E2 は空文字 | SecurityError |
| D・E2 を `sandbox` 属性の無い iframe で | `"null"` | SecurityError | 同じ | SecurityError |
| D の URL を top で直に開く (先に webui 役のページで storage に値を入れておく) | `"null"` | SecurityError | SecurityError | (top が自分) |

両ブラウザで同じ (cookie の行を除く)。

受け皿の中の iframe (svg を入れる側) の `sandbox` 属性も落とした時。D と E2 の受け皿のスクリプトから、中の iframe の `sandbox` 属性を外して試した。

| 外の iframe の属性 | 中の iframe の属性 | D (応答ヘッダに `sandbox allow-scripts`) | E2 (`data:` の URL) |
|---|---|---|---|
| あり | 無し | 2 段と同じ (中の文書は sandbox のまま) | 2 段と同じ (中の文書は sandbox のまま) |
| 無し | 無し | 2 段と同じ (中の文書は sandbox のまま) | 破れる (下) |

E2 で両方を落とした時 (両ブラウザ。断りのある所を除く):

- `window.open(url)` が窓を返し、新しい窓で外部の URL が開く。`alert()` のダイアログが出る。`target="_blank"` のリンクも新しい窓で開く (リンクは、webui 役の文書に `frame-src data:` を置いた形で試した)
- 中の svg が受け皿の frame を外部へ遷移させられる (`parent.location`)。遷移先は外部の origin の文書として動く。webui 役の文書に `frame-src data:` を置くと、この遷移は止まる
- WebKit では `target="_top"` のリンクも新しい窓で開く。Chromium では、Playwright のクリックの中の `top.location` への代入で top が外部へ遷移した (クリックの無い時の代入は両ブラウザとも SecurityError)
- 中の svg から受け皿の文書の DOM を読める (同じ opaque origin)
- webui 役の storage と DOM は読めない (opaque origin のまま)。`fetch` などの HTTP の要求は CSP で止まったまま

D は、応答ヘッダの `sandbox` を中の文書が継ぐので、どちらを落としても変わらなかった。

### 親の文書に frame-src がある時

webui 役のページの応答に `Content-Security-Policy: frame-src 'self' <sandbox origin 役の origin>` を付けた。

| 案 | 外部の URL への自分の遷移 | webui 役の origin の html への自分の遷移 |
|---|---|---|
| 対照 1 (文書に CSP 無し) | 届かない | 届く |
| 1 段 (A1・B1・C1) | 届かない | 届く (遷移先は Q の外で動き、外部へ届く) |
| 2 段 (A2h・C2) | 届かない | 届かない |

webui 役のページの応答を `Content-Security-Policy: frame-src data:` にした時 (`'self'` を書かない)。

| 案 | 外部の URL への自分の遷移 | webui 役の origin の html への自分の遷移 | `data:` の html への自分の遷移 |
|---|---|---|---|
| 対照 1 (文書に CSP 無し) | 届かない | 届かない | 遷移し、中の fetch も届く (文書に CSP が無いため) |
| E1 (1 段) | 届かない | 届かない | 遷移するが、中の fetch は届かない |
| E2 (2 段) | 届かない | 届かない | 遷移しない |

両ブラウザで同じ。対照 1 でも外部への遷移が止まり、文書自身に `frame-src 'none'` を持つ C1 で (親に CSP が無い時) 外部への遷移が通ったことから、frame の遷移を検査しているのは親の文書の CSP と言える。2 段の受け皿は、親に frame-src があっても読めて動いた。

### svg の渡し方・大きさ・止め方

A2h・B2・C2 と、svg を MessagePort で渡す D で試した。両ブラウザで同じ。

| 試し | 結果 |
|---|---|
| `<desc>` に 5 MiB の文字を持つ svg を渡す | 動く (スクリプトから 5,242,880 文字を読めた) |
| 中で 0.1 秒ごとに top へ postMessage し、0.8 秒後に webui 役が iframe を文書から外す | 外す前に 7〜8 通、外した後の 1 秒は 0 通 |
| svg が受け皿へ `{ type: "render" }` を送る | 受け皿は無視した (送り主が親でない。`event.origin` は `"null"`)。port で受ける受け皿は window の message を使わない |
| svg が top へ `{ type: "ready" }` / `{ type: "height", h: 3333 }` を送る | webui 役に届くが、`event.source` が受け皿の window でないので見分けられる |
| MessagePort で渡す (D) | 動く。受け皿の window には webui 役からの message が要らない |

受け皿が自分で作った MessagePort でだけ svg を受ける形 (D・E2。受け皿は window の message を読まない) に、外から svg を送り付けた。両ブラウザで同じ。

| 試し | 結果 |
|---|---|
| webui 役が svg を渡す前に、同じ origin の別の窓 (`window.open` で開いたページ) から、受け皿の window へ `{ type: "render", svg }` を送る (port 無し / port 付き / その port にも書く) | 送り付けた svg は描かれない。その後 webui 役が渡した svg は動く |
| 同じことを、webui 役のページの中の同じ origin の別の frame から | 同じ |
| 中の svg が、受け皿の window へ port 付きの `render` を送る | 描き直されない |
| 中の svg が、top へ port 付きの `{ type: "ready" }` を送る | webui 役に届くが、`event.source` が受け皿の window でない。webui 役は port に何も書かなかった |
| 親が opaque origin の文書 (webui 役の origin の URL を応答ヘッダの `sandbox` で開いたもの) の中に D の受け皿を開く | 親に `ready` も port も届かない |

`typeof Origin` は両ブラウザで `"function"` だった。

### 固まる svg

svg のスクリプトで `for (;;) {}` を回し、1.5〜2 秒後に webui 役のページで式を評価して 3 秒待った。

| ブラウザ | 対照 1・A2h・B2・C2・D・E2 |
|---|---|
| Chromium 159 (headless shell) | どれも応答しない |
| Chromium 159 (channel `chromium` の headless) | どれも応答する |
| WebKit 27.2 | どれも応答しない |

sandbox origin 役の受け皿 (B2、webui 役とは site が別) でも、WebKit と headless shell では応答しなかった。

webui 役の側から止められるかを、対照 1・D・E2 で見た。

| 試し | Chromium (headless shell) | Chromium (channel `chromium`) | WebKit |
|---|---|---|---|
| webui 役が、svg を渡す前に「1.2 秒後に iframe を外す」を予約しておく。svg は 0.3 秒後に終わらないループに入る | ループの間、予約は走らず、ページは応答しない | 予約どおり iframe が外れ、ページは応答する | ループの間、予約は走らず、ページは応答しない |
| svg が 5 秒で終わるループを回す | ループの間は応答せず、終わった後は応答する | ループの間も応答する | ループの間は応答せず、終わった後は応答する |

### 受け皿の応答の cache と CSP

URL から配る受け皿 (A・B・D の形) で、本文を変えずに応答ヘッダの CSP だけを変えた時、cache から読み直した文書にどちらの CSP が効くかを見た。受け皿の中のスクリプトは外部役へ fetch する。1 回目は fetch を止めない CSP (`sandbox allow-scripts`)、その後は止める CSP (`connect-src 'none'` ほか) をサーバが返す。同じ browser context の中で開き直した。

| ブラウザ | 受け皿の cache-control | 開き方 | その時サーバが返す CSP | 受け皿への要求 | 中の fetch | 外部役に届いた数 |
|---|---|---|---|---|---|---|
| chromium 159.0.8154.6 | immutable | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| chromium 159.0.8154.6 | immutable | サーバの CSP を変えた後、別のタブで開く | 厳しい | 要求なし | fetch が届いた | 1 |
| chromium 159.0.8154.6 | immutable | 同じタブを再読み込み | 厳しい | 要求なし | fetch が届いた | 1 |
| chromium 159.0.8154.6 | immutable | 同じタブでもう一度開く (goto) | 厳しい | 要求なし | fetch が届いた | 1 |
| chromium 159.0.8154.6 | no-cache | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| chromium 159.0.8154.6 | no-cache | サーバの CSP を変えた後、別のタブで開く | 厳しい | 304 | fetch が止まった | 0 |
| chromium 159.0.8154.6 | no-cache | 同じタブを再読み込み | 厳しい | 304 | fetch が止まった | 0 |
| chromium 159.0.8154.6 | no-cache | 同じタブでもう一度開く (goto) | 厳しい | 304 | fetch が止まった | 0 |
| chromium 159.0.8154.6 | no-store | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| chromium 159.0.8154.6 | no-store | サーバの CSP を変えた後、別のタブで開く | 厳しい | 200 | fetch が止まった | 0 |
| chromium 159.0.8154.6 | no-store | 同じタブを再読み込み | 厳しい | 200 | fetch が止まった | 0 |
| chromium 159.0.8154.6 | no-store | 同じタブでもう一度開く (goto) | 厳しい | 200 | fetch が止まった | 0 |
| webkit 27.2 | immutable | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| webkit 27.2 | immutable | サーバの CSP を変えた後、別のタブで開く | 厳しい | 200 | fetch が止まった | 0 |
| webkit 27.2 | immutable | 同じタブを再読み込み | 厳しい | 要求なし | fetch が届いた | 1 |
| webkit 27.2 | immutable | 同じタブでもう一度開く (goto) | 厳しい | 要求なし | fetch が届いた | 1 |
| webkit 27.2 | no-cache | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| webkit 27.2 | no-cache | サーバの CSP を変えた後、別のタブで開く | 厳しい | 200 | fetch が止まった | 0 |
| webkit 27.2 | no-cache | 同じタブを再読み込み | 厳しい | 304 | fetch が止まった | 0 |
| webkit 27.2 | no-cache | 同じタブでもう一度開く (goto) | 厳しい | 304 | fetch が止まった | 0 |
| webkit 27.2 | no-store | 1 回目 (新しいタブ) | 緩い | 200 | fetch が届いた | 1 |
| webkit 27.2 | no-store | サーバの CSP を変えた後、別のタブで開く | 厳しい | 200 | fetch が止まった | 0 |
| webkit 27.2 | no-store | 同じタブを再読み込み | 厳しい | 200 | fetch が止まった | 0 |
| webkit 27.2 | no-store | 同じタブでもう一度開く (goto) | 厳しい | 200 | fetch が止まった | 0 |

- `immutable` の受け皿は、Chromium ではサーバに要求が出ず、前の CSP のまま fetch が届いた。WebKit は、別のタブでは取り直して新しい CSP が効いたが、最初のタブで開き直すと要求を出さず、前の CSP のまま fetch が届いた
- `no-cache` と ETag では、304 の応答に付けた新しい CSP が効いた (両ブラウザ)
- srcdoc と `data:` の URL の受け皿は応答が無く、この cache に載らない

### 描画と実行の見え方

同じ svg を、描画の形 (img の data URL、XML として読まれる) と実行の形 (sandbox の iframe の中の html の文書、meta に Q から `media-src` を除いた CSP) で 200×120 に描き、画素を比べた (色の差が 24 を超えた画素を数えた)。

| svg | ブラウザ | 描画 (img) | 描画の白でない画素 | 実行の白でない画素 | 違う画素 / 全部 |
|---|---|---|---|---|---|
| 図形と文字 | Chromium | img 読めた | 5111 | 5111 | 0 / 24000 |
| style 要素 | Chromium | img 読めた | 4566 | 4566 | 0 / 24000 |
| foreignObject の html | Chromium | img 読めた | 8000 | 8000 | 0 / 24000 |
| 大文字の要素名 | Chromium | img 読めた | 2875 | 6873 | 4000 / 24000 |
| svg の中の html の要素 | Chromium | img 読めた | 6890 | 4000 | 2883 / 24000 |
| viewBox だけ (width 無し) | Chromium | img 読めた | 6886 | 6885 | 0 / 24000 |
| 埋めた data: の画像 | Chromium | img 読めた | 10000 | 10000 | 0 / 24000 |
| script で描く | Chromium | img 読めた | 4000 | 4000 | 4000 / 24000 |
| 図形と文字 | WebKit | img 読めた | 5123 | 5123 | 0 / 24000 |
| style 要素 | WebKit | img 読めた | 4564 | 4564 | 0 / 24000 |
| foreignObject の html | WebKit | img 読めた | 8000 | 8000 | 0 / 24000 |
| 大文字の要素名 | WebKit | img 読めた | 2876 | 6876 | 4000 / 24000 |
| svg の中の html の要素 | WebKit | img 読めた | 6896 | 4000 | 2884 / 24000 |
| viewBox だけ (width 無し) | WebKit | img 読めた | 6896 | 6896 | 0 / 24000 |
| 埋めた data: の画像 | WebKit | img 読めた | 10000 | 10000 | 0 / 24000 |
| script で描く | WebKit | img 読めた | 4000 | 4000 | 4000 / 24000 |

- スクリプトの無い svg のうち、図形・文字・`<style>`・`<foreignObject>` の html・viewBox だけの svg・埋めた `data:` の画像は、両ブラウザで同じ画素になった
- 大文字の要素名 (`<RECT>`) は、描画では描かれず、実行では html として読まれて `rect` になり描かれた
- svg の中の html の要素 (`<p>`) は、実行では html として読まれてそこで svg が終わり、後ろの図形が描かれなかった

### 渡した文字の読まれ方

受け皿は、渡された文字を中の srcdoc の html の文書の body に入れる。D と E2 で、svg のスクリプトでないものが動くかを見た。両ブラウザで同じ。

| 渡した文字 | 結果 |
|---|---|
| `<foreignObject>` の中の html の `<script>` | 動く。中の `fetch` は reject で、届かない |
| 同じく html の `<img>` に `data:` の画像、スクリプトで作った `blob:` の画像 | 読める |
| 同じく html の `<iframe>` に `data:` の html、`blob:` の html | 中のスクリプトは動かず、中の fetch も届かない (対照 1 では動いて届く) |
| 同じく html の form の送信ボタンとリンクの `click()` | 届かない (対照 1 ではリンクが、`allow-forms` を足した対照では form が届く) |
| 根が svg でない文字 (`<div>` と `<script>`) | スクリプトが動く |
| svg の中に html の `<p>` を書き、その後ろに `<script>` | `<p>` は html の名前空間で `body` の子になり、後ろの `<script>` も html のスクリプトとして動く |

どの文字も、動く場所は sandbox の中の opaque origin の文書で、受け皿の CSP を継いでいる。

### preview と同じ応答ヘッダで svg を開いた時

sandbox origin 役のサーバから、svg を `image/svg+xml` で、DR-0030 の preview と同じ応答ヘッダで配った。受け皿は挟まず、svg の文書をそのまま開く。

```
Content-Security-Policy: sandbox allow-scripts allow-same-origin; default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors <webui 役の origin>; form-action 'none'; base-uri 'none'
```

開き方は 2 つ: その URL をタブの top で開く / webui 役のページの iframe (`sandbox` 属性は付けない) で開く。結果は、svg のスクリプトが同じ origin の記録用の口へ fetch して知らせた。両ブラウザで同じ (断りのある所を除く)。

| 試し | top で開く | iframe で開く |
|---|---|---|
| `<script>`、`<svg onload>` | 動く | 動く |
| `self.origin` | sandbox origin 役の origin | 同じ |
| 同じディレクトリの別のファイルの `fetch` | 読める | 読める |
| 外部への `fetch`、外部の画像 | 止まる | 止まる |
| webui 役への `fetch`、WebSocket | 止まる (WebSocket は Chromium が error、WebKit が SecurityError) | 止まる |
| 自分の origin の `localStorage` | 使える | 使える |
| 自分の origin の `document.cookie` への書き込み | 書ける | 空のまま |
| `window.open(url)` | `null` | `null` |
| `top.document`、`top.location` への代入 | (自分が top) | SecurityError |
| `location.href` に外部の URL | 遷移し、外部役に届く | iframe の中が遷移し、外部役に届く。webui 役のページはそのまま |

webui 役のページへの作用を、iframe と、webui 役のページから `window.open(url, "_blank", "noopener,noreferrer")` で開いた別のタブとで比べた。

| svg のスクリプト | iframe | `noopener` の別のタブ |
|---|---|---|
| `history.back()` | Chromium: webui 役のページは動かない。WebKit: webui 役のページの履歴が 1 つ戻る (popstate) | webui 役のページは動かない |
| `for (;;) {}` | webui 役のページが 3 秒応答しない (Chromium は headless shell) | webui 役のページは応答する |

### sandbox だけの時に webui 役のサーバへ届いた要求 (対照)

CSP を付けない対照で、webui 役のサーバに届いた要求のヘッダ。

| 要求 | Chromium | WebKit |
|---|---|---|
| `fetch` (no-cors の GET) | `Origin` ヘッダ無し、cookie 無し | `Origin` ヘッダ無し、cookie 無し |
| `fetch` (no-cors、`credentials: "include"`)、画像、frame の遷移 | `Origin` ヘッダ無し、cookie 無し | `Origin` ヘッダ無し、cookie 付き |
| XHR | `Origin: null`、cookie 無し | `Origin: null`、cookie 無し |
| WebSocket | `Origin: null`、cookie 無し | `Origin: null`、cookie 付き |
| `sendBeacon` (対照 1。webui 役が直に作った srcdoc の sandbox の iframe) | `Origin: null`、cookie 無し | `Origin` が webui 役の origin、cookie 付き (3 回の実行で 3 回とも) |
| `sendBeacon` (対照 2。2 段の中) | `Origin: null`、cookie 無し | `Origin: null`、cookie 付き |

ccmsg の daemon は、`Origin` ヘッダの無い要求を通し、許可 origin に無い `Origin` (`null` の文字を含む) を 403 にする (`packages/daemon/src/http.ts`)。cookie は使わない。この観測は、sandbox だけでは、画像と no-cors の fetch の GET が `Origin` ヘッダ無しで中から届き、WebKit では webui の origin を名乗る sendBeacon の POST が中から出うることを示す。Q の下では、どれも届かなかった。

## 一次資料からの確認

閲覧日: 2026-11-25。引用は仕様原文と照合済み。

HTML Living Standard (`html.spec.whatwg.org`):

- `sandbox="allow-scripts"` のみ指定時、解除されるフラグは scripts と automatic features の 2 つのみであり、navigation・auxiliary navigation・top-level navigation (user activation 有無の 2 種)・origin・forms・modals・downloads 等は維持される (7.1.5 Sandboxing「parse a sandboxing directive」)
- ネストした browsing context のフラグは、埋め込み要素の sandbox フラグとその親文書のアクティブフラグの和集合となる (「determine the creation sandboxing flags」: `"the flags set on embedder's node document's active sandboxing flag set"`)
- `about:srcdoc` 文書は親の policy container の複製を継承し、ローカル URL (`about:` / `blob:` / `data:`) 文書は遷移開始側の複製を継承する (「determine navigation params policy container」: `"If responseURL is about:srcdoc ... Return a clone of parentPolicyContainer"`, `"If responseURL is local and initiatorPolicyContainer is not null, then return a clone of initiatorPolicyContainer"`)。実測の「`data:` / `blob:` 遷移やネスト `srcdoc` でも `fetch` が届かない」結果と整合する
- 遷移リクエストは遷移開始文書の policy container の複製を保持し (「create navigation params by fetching」: `"policy container: sourceSnapshotParams's source policy container"`, `"Set request's destination to navigable's container's local name"`)、CSP fetch 検査はリクエスト側 policy container の CSP を参照する (CSP3 4.1.2: `"Let CSP list be request’s policy container’s CSP list"`)。仕様文面上は遷移開始文書の CSP で `frame-src` が検査される読みになるが、実測では両ブラウザとも親文書の CSP で検査していた。2 段構成は内側文書・親ランナー双方が `frame-src 'none'` を持つためどちらの実装でも遮断される
- 「allowed by sandboxing to navigate」は、遷移先が遷移開始側の祖先かつ非 top の場合に true を返す (`"If target is an ancestor of source: If target is not a top-level traversable, then return true."`)。仕様文面上は sandbox 内から非 top 祖先 frame への遷移を禁じていないが、実測では 2 段内からランナー frame への `parent.location` 代入は両ブラウザとも `SecurityError` となった
- 文書の origin は sandbox origin フラグがあれば opaque、`about:srcdoc` なら元文書 origin、それ以外は URL origin (「determine the origin」: `"If url is about:srcdoc: Assert: sourceOrigin is non-null. Return sourceOrigin."`、末尾 `"Return url's origin."`)。URL Standard では `blob` / `ftp` / `http` / `https` / `ws` / `wss` / `file` 以外のスキームは opaque origin (`"Return a new opaque origin."`)。`data:` URL が属性なしで opaque、`srcdoc` が webui origin となった実測と整合する
- 無限ループスクリプトの打ち切りはブラウザ裁量であり (「Killing scripts」: `"User agents may impose resource limitations on scripts, for example CPU quotas, memory limits, total execution time limits, or bandwidth limitations."`)、ページ側から別文書のスクリプトを強制停止する仕様手続きはない
- 履歴移動は事前検証を経て実行される (「apply the history step」: `"if initiatorToCheck is not allowed by sandboxing to navigate navigable given sourceSnapshotParams, then return"`)。top 遷移かつ user activation なしの場合は top-level navigation フラグで拒否されるはずだが、WebKit 実測では top が後退した

Content Security Policy Level 3 (W3C TR、`www.w3.org/TR/CSP3/`):

- `frame-src` は `"restricts the URLs which may be loaded into child navigables"`
- `<meta>` 要素の CSP では `sandbox`・`frame-ancestors`・`report-uri` を使用できない (3.3: `"Neither are the report-uri, frame-ancestors, and sandbox directives."`、`sandbox` 節: `"ignored entirely when delivered in a Content-Security-Policy-Report-Only header, or within a meta element"`)
- ローカルスキーム文書は元文書のポリシー複製を継承する (7.8 CSP Inheriting to avoid bypasses: `"Documents loaded from local schemes will inherit a copy of the policies in the source document"` — 対象は `srcdoc` / `blob:` / `data:` / `about:blank`)
- `connect-src` の対象は `fetch`・XHR・EventSource・Beacon・`<a ping>`・WebSocket
- `'unsafe-inline'` は同一 source list に nonce / hash があると無効化される (6.7.3.2: `"If expression matches the nonce-source or hash-source grammar, return \"Does Not Allow\""`)
- `webrtc` ディレクティブ (`"The webrtc directive restricts whether connections may be established via WebRTC"`) は値が `'allow'` 単独でない場合に `"Blocked"` を返し (6.2.1.1)、全 ICE candidate を禁止する (4.3: `"prohibits all candidates if it returns \"Blocked\""`)。ただし MDN の CSP ディレクティブ一覧にはなく、実測でも両ブラウザとも `webrtc 'block'` で STUN パケットおよび host candidate を止められなかった
- リソースヒントについて `default-src` 節は `"Resource hints such as prefetch and preconnect generate requests that aren’t tied to any specific fetch directive, but are instead governed by the union of servers allowed in all of a policy’s directives' source lists"` と述べるが、判定手続き (6.7.2.2) が呼ばれるのは initiator が `"prefetch"` の場合である。WebKit 実測では `default-src 'none'` 下でも `preconnect` の TCP 接続が届いた
- `navigate-to` は本仕様にも MDN 一覧にも存在しない
- 8.6 Exfiltration: `"a policy which lacks the default-src directive cannot mitigate exfiltration"` (言及されている経路は fetch と prefetch のみで WebRTC / DNS / 遷移は対象外)

## dirview 実測との関係

- 一致した結果: 2 段構成で通信・遷移が遮断される点、1 段構成で同一 origin HTML へ遷移して CSP 外へ脱出できる点、遷移遮断時のブラウザ差、storage / DOM 隔離、WebKit の `document.cookie` 空文字挙動、ランナーが SVG 発メッセージを無視できる点
- 前提の相違: dirview ビューアは `frame-src 'self'` を持つため 1 段でも外部遷移が止まるが、ccmsg webui には CSP がないため 1 段では外部遷移も通過する
- dirview 表にない追加検証項目: WebRTC、`preconnect`、sandbox 内からの `history.back()` / `history.go()`、iframe `sandbox` 属性欠如時、meta refresh、`<a ping>`、`<base>`、5 MiB SVG、無限ループ (dirview 設計書は Chromium でフリーズしないと記載しているが、本検証では headless shell と WebKit でフリーズした)
- dirview ランナーも同一 CSP・2 段構成のため、WebRTC・WebKit `preconnect`・WebKit 履歴後退の 3 挙動は dirview 側にも当てはまる見込み (dirview 本体では未検証)

## 未確認事項

- WebKit での Playwright 実クリック (計測中に画面スリープ・ロック状態になり WebKit のクリック座標がずれていた: [findings 2026-11-22](./2026-11-22-webkit-e2e-click-after-display-sleep.md))。ユーザ操作を伴う top 遷移・新規ウィンドウ・ダウンロードが WebKit で止まるかは未確認 (Chromium では遮断を確認)
- WebRTC 経由のデータ持ち出し量 (STUN ホスト名へのデータ埋め込みによる DNS 解決、TURN username、TCP TURN `turn:…?transport=tcp` による ccmsg サーバポート接続可否)
- Chromium の `preconnect` (sandbox 外でも未到達) および `dns-prefetch` 等の名前解決のみの経路 (観測手段未整備)
- WebKit の `history` 操作可能範囲 (検証は `back()` と `go(-2)` のみ) および `history.pushState` 連打による top 履歴汚染可否
- 実機 Safari・Chrome・Firefox での挙動
- 中間 proxy による CSP 削除・改変や Service Worker によるランナー応答差し替え時の挙動
- `<foreignObject>` 内 HTML と `data:` / `blob:` の組み合わせ (`blob:` Worker、`data:` スクリプトの `import()`、CSS `url(data:…)` 内 SVG)
- `'unsafe-eval'` 追加時や `media-src data: blob:` 許可時の到達範囲
- 実行 frame のプロセス分離をページ側から強制する方法
- webui 文書へ CSP を導入した場合の `srcdoc` ランナー挙動 (dirview ではビューア CSP 下の `srcdoc` で SVG スクリプトが不発になることを実測済み)
- ユーザ操作中のクリップボード書き込み (非操作時の `navigator.clipboard.writeText` は両ブラウザとも `NotAllowedError`)、フォーカス取得後のキー入力、メモリ枯渇系 SVG
