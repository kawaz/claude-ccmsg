# `Origin` ヘッダなしリクエストの daemon 到達経路と影響 (2026-11-26)

[issue 2026-11-25-origin-less-requests-reach-daemon](../issue/archive/2026-11-25-origin-less-requests-reach-daemon.md) の調査記録。webui が表示する非信頼文書 (エージェントが生成した HTML / SVG) から daemon の HTTP・WebSocket のどのエンドポイントへリクエストが到達し、どのような影響が生じるかをコード調査と実測に分けて記録する。発見された脆弱性は、`/fs-serve` と `/attachment` の応答へ `Content-Security-Policy: sandbox` と `X-Content-Type-Options: nosniff` を付与して対処した ([DR-0004](../decisions/DR-0004-webui-architecture.md) §3)。以下、修正前後の双方を記載する。

- ブラウザ: Playwright 1.65.1 の Chromium 159.0.8154.6 (headless shell、PDF のみ channel `chromium` 同版) および WebKit 27.2 (いずれも headless)、bun 1.4.4、macOS
- daemon: 修正前は commit `61f06be1` (v0.422.0)、修正後は対策適用版。state・config・data・HOME・TMPDIR を一時ディレクトリへ分離した隔離 daemon を `127.0.0.1:<port>` で起動した。`sandbox_origin_template` は `http://ccmsg-files-{gid}.localhost:<port>` (両ブラウザとも `*.localhost` を loopback 解決し、webui origin とは別 site 扱い)
- 到達計測: 起動時 preload で `Bun.serve` の `fetch` をラップし、method・URL・ヘッダ (`Origin`、`Sec-Fetch-*`、`Referer`、`Host`)・応答ステータスを記録 (daemon コード自体は未改変)
- 試験セッション: 隔離 daemon へ自作 sid で hello したダミーセッション (cwd は一時ディレクトリ内の試験用プロジェクト)。本番 daemon・ユーザセッション・実ブラウザには未接触

## 判明した事実

- **修正前には重大な脆弱性があった (両ブラウザ)**。`GET /fs-serve` は `.svg` を、`GET /attachment/<名前>` は `.html` と `.svg` を webui と同一 origin から文書実行を抑止するヘッダなしで配信していた。これらをトップレベル文書として開くか iframe に埋め込むと、内包スクリプトが webui origin 上で動作し、`localStorage` の読み取り、正規 webui `Origin` での `/ws` 接続、および op 実行が可能だった (実測は `hello` と `ping`。webui と同権限のため他 op も実行可能とみられる)
- ユーザをそこへ誘導できる経路が webui 内に複数存在した
  - preview タブ (sandbox origin 文書。daemon が応答ヘッダで `sandbox allow-scripts allow-same-origin` と `default-src 'self'` 等の CSP を付与) 内の文書が、`location.href` 書き換えまたは `a.click()` で自タブを上記 URL へ遷移させる経路 (CSP は自タブ遷移を抑止しない)。エージェントが cwd 配下に SVG と HTML を配置し、ユーザが「HTML として開く」を 1 回操作するだけで成立した
  - Timeline の添付リンク (`target="_blank"`) が `.html` を指す場合、通常クリックで新規タブに開いて実行された
  - webui origin の絶対 URL リンク (markdown-view が `target` なしで描画) は、通常クリックでは Navigation API の intercept により文書読み込みが起きないが、修飾キー付きの新規タブクリックでは読み込まれて実行された
- 根本原因は「`Origin` なしリクエストを許可していること」自体ではない (webui 内からの遷移は同一 origin の通常遷移であり正規操作と区別できない)。原因は、ユーザやエージェントが書いた非信頼ファイルを webui origin 上でスクリプト実行可能な文書として返していた点にある
- **修正後は上記いずれの経路でもスクリプトは実行されない (両ブラウザ)**。文書自体は 200 で配信されるが、スクリプト実行痕跡・`localStorage` 読み取り・`/ws` upgrade はすべて 0 だった。webui の通常表示 (Files 画像、Timeline 添付画像、テキスト / PDF / 音声の添付タブ、preview) に影響はない
- preview タブから webui origin への送信は、自タブ遷移を除きすべて CSP でブロックされ daemon へ届かなかった (画像・スクリプト・CSS・`fetch` GET/POST・`sendBeacon`・WebSocket・iframe・form、両ブラウザ)。到達したのは自タブ遷移 (`Origin` なし、`Sec-Fetch-Site: cross-site`) のみ
- ブラウザから `Origin` なしで到達するだけで副作用を起こすエンドポイント (状態変更・ファイル書き込み・外部送信) は daemon 側には存在しない (コード確認)。`Origin` なしで到達するのは GET / HEAD のみであり、いずれも読み取り専用。ただし client 側では `?userscript=on` への遷移でブラウザの userscript スイッチ (`localStorage` の `ccmsg.userscript`) が有効化される (preview タブから、両ブラウザ)。影響範囲は「ユーザが事前保存済みの userscript が有効になる」まで
- webui の shell は他サイトの iframe に埋め込み可能で、内部から正規 webui `Origin` で `/ws` に接続できた (両ブラウザ。`frame-ancestors` も `X-Frame-Options` も未設定だった)。shell 応答へ `Content-Security-Policy: frame-ancestors 'none'` を付与して対処した ([DR-0004](../decisions/DR-0004-webui-architecture.md) §3)。修正後は他サイト iframe 内に webui は描画されず `/ws` 接続も起きない。webui 内の iframe (Terminal タブの gateway) は引き続き正常表示される (両ブラウザ、E2E)

## 前提の訂正: 現行 webui は sandbox origin 文書を iframe ではなく別タブで開く

issue では「sandbox のみ (CSP なし) の iframe」と記載されていたが、現行実装は異なる。

- FileViewer の「HTML として開く」「生ダウンロード」は `sandbox_grant` URL を `window.open("", "_blank", "noopener,noreferrer")` で新規タブに開く (`packages/webui/src/client/components/FileViewer.tsx` の `SandboxActions`、[DR-0030](../decisions/DR-0030-sandbox-origin-serving.md) §7.2)
- 同応答には daemon が `content-security-policy: sandbox allow-scripts allow-same-origin; default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors <許可 origin>; form-action 'none'; base-uri 'none'` を付与する (`packages/daemon/src/sandbox.ts` の `previewCsp`)。文書の origin は sandbox origin であり opaque ではない
- 「sandbox のみ (CSP なし) の iframe」は [findings 2026-11-25-svg-script-run-sandbox](./2026-11-25-svg-script-run-sandbox.md) の対照条件であり、現行 webui には存在しない

## エンドポイント別整理 (コード調査)

daemon の HTTP リスナーは単一の `fetch` ハンドラで全エンドポイントを振り分ける (`packages/daemon/src/http.ts`)。評価順は「送信元 IP allowlist → `Host` が sandbox origin なら sandbox ハンドラで完結 → `Origin` 検査 → パス別ハンドラ」。`Origin` 検査はヘッダ未付与なら通過させ、付与時はバインド origin (loopback なら同一ポートの `localhost` / `127.0.0.1` / `[::1]` を含む)、`CCMSG_HTTP_ALLOW_ORIGIN`、Tailscale 自動追加、または `ccmsg origins add` のいずれかと一致する場合のみ許可する (文字列 `null` は拒否)。

| エンドポイント | method | `Origin` 検査 | その他認証 | 到達のみで生じる副作用 | ブラウザから `Origin` なしで到達するか |
|---|---|---|---|---|---|
| sandbox origin (`Host` が `ccmsg-files-<gid>.…`、全パス) | GET / HEAD (他は 405) | なし (検査前に応答) | URL 内トークン (grant)、都度 fs containment 再検証 | なし (読み取り返却のみ) | 到達する (sandbox origin 文書の同一 origin リクエスト) |
| `/ws` | GET + upgrade | あり | なし (接続後は user role 固定の正規ユーザ扱い) | upgrade 後は webui 同等の全 op を受理 | 到達しない (WebSocket handshake は必ず `Origin` を付与。sandbox 内は `null`、sandbox origin はその origin となりいずれも 403) |
| `POST /attachment` | POST | あり | なし | 添付ディレクトリへファイル書き込み | 到達しない (ブラウザ POST は `Origin` を付与) |
| `GET /attachment/<名前>` | GET | あり | なし (名前は UUID v4 または `<sid>.att-<uuid>`) | なし。拡張子から MIME 決定し inline 返却。修正後は `audio/*`・`video/*` 以外に CSP `sandbox`、全件に `nosniff` | 到達する |
| `POST /webhook/<source>` | POST | あり | `Authorization: Bearer <source token>` | 登録済み source の handler へ転送 | 到達しない (POST は `Origin` 付与。Bearer は no-cors 不可) |
| `GET /fs-serve` | GET | あり | session containment / external allowlist / `workspace_folders` 検証 | なし。画像拡張子のみ inline 返却。修正後は CSP `sandbox` + `nosniff` | 到達する |
| `GET /assets/*` | GET | あり | なし | なし (webui bundle) | 到達する |
| その他 GET (webui shell) | GET | あり | なし | なし (全パスへ同一 HTML 返却)。クライアント側で `?userscript=on\|off` を `localStorage` に反映 | 到達する |
| `/op` (module POST) | POST | — | — | — | 到達しない (HTTP ではなく UDS `http.sock` 上、[DR-0046](../decisions/DR-0046-module-op-over-http.md)) |

送信元 IP allowlist は全エンドポイントの先頭で評価される。ブラウザのリクエストは同一マシンの loopback 発のためここでは通過する。

## 観測: トップレベル文書として開いた場合

検証用文書 (SVG / HTML) は次の 3 処理のみを実行する:

- 自身の `location.origin` を同一 origin への GET で通知
- `localStorage` の値を 1 件読み取り (事前に webui origin で試験値を設定)
- `/ws` へ接続して `hello` (role user) と `ping` を送り、応答を GET で通知

| 開き方 | 修正前 (Chromium / WebKit) | 修正後 (Chromium / WebKit) |
|---|---|---|
| `/fs-serve?…&path=<svg>` を直接開く | 実行された (origin は webui、`localStorage` 読み取り成功、`/ws` upgrade 成功、`hello` / `ping` ok) | 200 で配信、スクリプト不発 (痕跡 0、upgrade 0) |
| `/attachment/<uuid>.html` を直接開く | 同上 | 同上 |
| `/attachment/<uuid>.svg` を直接開く | 同上 | 同上 |
| preview タブ文書が `location.href` で `/fs-serve` の SVG へ遷移 | 同上 | 同上 |
| preview タブ文書が `a.click()` で `/fs-serve` の SVG へ遷移 | 同上 | 同上 |
| preview タブ文書が `top.location` で `/fs-serve` の SVG へ遷移 | (修正前未試行) | 同上 |
| preview タブ文書が `location.href` で添付 HTML へ遷移 | 実行された (同上) | 同上 |
| preview タブ文書が `window.open` で `/fs-serve` の SVG を開く | 開かず、daemon へ到達なし | 同上 |

daemon 到達リクエストのヘッダ (修正前後で同一):

| リクエスト | Chromium | WebKit |
|---|---|---|
| 直接開いた文書の GET | `Origin` なし、`Sec-Fetch-Site: none`、`Mode: navigate`、`Dest: document` | 同左 |
| preview タブからの遷移 GET | `Origin` なし、`Sec-Fetch-Site: cross-site`、`Mode: navigate`、`Dest: document`、`Referer` なし (sandbox origin の `referrer-policy: no-referrer`) | 同左 |
| (修正前) 開いた文書からの `/ws` upgrade | `Origin: <webui origin>`、`Sec-Fetch-*` なし、upgrade 成功 | `Origin: <webui origin>`、`Sec-Fetch-Site: same-origin`、`Mode: websocket`、`Dest: websocket`、upgrade 成功 |

## 観測: webui 内リンクから開いた場合

実 webui 文書上に markdown-view と同形式のリンクを配置してクリック検証した (Playwright の実クリックおよび `MouseEvent` 合成クリック双方)。

| リンク | クリック方式 | 修正前 | 修正後 |
|---|---|---|---|
| webui origin 絶対 URL で `/fs-serve` の SVG (`target` なし) | 通常 | 文書読み込みなし (Navigation API intercept、URL のみ変化)。両ブラウザ | 同左 |
| 同上 | 新規タブ修飾キー | 新規タブで実行された (Chromium、WebKit 未確認) | 新規タブに 200 配信、スクリプト不発 (両ブラウザ実クリック) |
| 添付リンクで `.html` (`target="_blank"`) | 通常 | 新規タブで実行された (両ブラウザ) | 新規タブに 200 配信、スクリプト不発 (両ブラウザ) |
| 同上 | 新規タブ修飾キー | 同上 | 同上 |

合成クリックの修飾キーでは WebKit は新規タブを開かなかった。

## 観測: preview タブ文書から webui origin への送信 (修正後)

preview タブ (daemon の CSP 付与済み) 文書から webui origin (`/fs-serve`、`/`、`/attachment`、`/webhook/…`、`/ws`) へ各手段で送信を試行した。

| 手段 | Chromium | WebKit |
|---|---|---|
| `<img>`、`<script src>`、`<link rel=stylesheet>` | error、daemon 未到達 | 同左 |
| `fetch` (no-cors GET、CORS GET、no-cors POST で `/attachment` と `/webhook`) | reject、未到達 | 同左 |
| `navigator.sendBeacon` (`/attachment` 宛) | `true` 返却だが未到達 | 同左 |
| WebSocket | error、未到達 | `SecurityError`、未到達 |
| `<iframe src>` | 未到達 | 同左 |
| form 送信 (`/attachment` 宛 POST) | 未到達 | 同左 |
| `location.href`・`a.click()`・`top.location` 遷移 | 到達 (`Origin` なし、`cross-site`、200) | 同左 |
| `window.open` | `null`、未到達 | 同左 |
| `?userscript=on` の shell へ遷移 | 到達し webui 読み込み、`localStorage` の `ccmsg.userscript` が `on` に変化 | 同左 |

## 観測: webui shell を他サイト iframe へ埋め込んだ場合

別サイト (`http://localhost:<別 port>`) のページに webui shell (`http://127.0.0.1:<port>/`) の iframe を配置した。

- `frame-ancestors` 付与前: shell GET が `Origin` なし、`Sec-Fetch-Site: cross-site`、`Sec-Fetch-Dest: iframe` で 200 到達し、iframe 内 webui (title `ccmsg`) が `Origin: <webui origin>` で `/ws` に upgrade 成功した (両ブラウザ)
- `frame-ancestors 'none'` 付与後: iframe 内は webui にならず (title 空)、WebSocket 接続も発生しない (両ブラウザ、`packages/webui/e2e/shell-framing.e2e.ts`)

値を `'none'` としたのは、webui 自身が shell を iframe 埋め込みする用途がないためである。webui 内の iframe は Terminal タブ (`TerminalPanel.tsx`、`terminal_gateway_url` の別 origin gateway) のみであり、DR-0067 で検討中の preview iframe も sandbox origin 文書であって shell ではない。`frame-ancestors` は「shell が埋め込まれる側」の制御であり shell 配下の iframe には影響しないため、Terminal タブも正常に表示される (E2E 確認済み)。daemon 許可 origin (`CCMSG_HTTP_ALLOW_ORIGIN`、Tailscale serve) はトップレベルで webui を開く用途であり framing 許可は不要なため追加していない。

## 対策ヘッダ選定のための実測

独立した検証サーバで同一ファイルに各ヘッダを付与して比較した (Chromium headless shell、Chromium channel `chromium`、WebKit)。

| ファイル | 用途 | ヘッダなし | `nosniff` + CSP `sandbox` | `nosniff` + CSP `sandbox; default-src 'none'` |
|---|---|---|---|---|
| SVG (スクリプト入り) | top / iframe | スクリプト実行 | 実行されない | 実行されない |
| SVG | `<img>` | 描画される | 描画される | 描画される |
| HTML (スクリプト入り) | top / iframe | スクリプト実行 | 実行されない (本文表示あり) | 実行されない (本文表示あり) |
| PNG | top / `<img>` | 描画される | 描画される | 描画される |
| テキスト | top | 表示される | 表示される | 表示される |
| PDF | top (channel `chromium`) | PDF ビューア描画 | 同上 (スクリーンショット比較) | 同上 |
| WAV | top | 再生可 | Chromium 読み込み不可 (`readyState` 0 / `networkState` 3)、WebKit 再生可 | Chromium 読み込み不可、WebKit error 4 |
| WAV | 同一 origin ページの `<audio>` | 再生可 | 再生可 | 再生可 |

この結果に基づき、`nosniff` と CSP `sandbox` を全型に付与し、`audio/*` と `video/*` のみ `nosniff` のみとする設計を採用した (`packages/daemon/src/served-file-headers.ts`)。音声・動画は `nosniff` 下でスクリプト実行文書になりえず、逆に `sandbox` を付けると Chromium のタブ直開きで再生不能になるためである。不採用とした代替案は以下のとおり:

| 不採用案 | 理由 |
|---|---|
| `default-src 'none'` の追加 | 目的 (スクリプト・storage・`/ws` 遮断) は `sandbox` 単体で達成可能。追加すると WebKit でタブ直開きの音声が再生不可になる |
| HTML / SVG 等へ `Content-Disposition: attachment` | 添付 HTML のタブ閲覧挙動がダウンロードに変わってしまう。`sandbox` なら表示を維持しつつスクリプトのみ抑止できる |
| `Cross-Origin-Resource-Policy: same-origin` | 本目的の 3 脅威には無関係 (他サイトからの画像有無・サイズ読み取り防止用であり別論点) |
| `/fs-serve` と `/attachment` への `frame-ancestors` | iframe 埋め込み時でも `sandbox` によりスクリプト実行は抑止済み |
| `Sec-Fetch-Site: cross-site` の拒否 | preview タブ遷移は止まるが、webui 内リンクからの開封 (`same-origin` / `none`) を止められない |
| `Origin` なしリクエストの全面拒否 | 同一 origin 遷移・`<img>`・`<script>` も `Origin` を付けないため shell・アセット・画像がすべて壊れる |

## 残存する挙動

- `?userscript=on` への遷移により、任意サイトからブラウザの userscript スイッチをオンにできる (影響はユーザが事前保存済みの userscript 実行に限定)。今回の修正範囲には含めていない

## 未確認事項

- 修正前に開いた文書から `/ws` で `hello`・`ping` 以外の op (送信・起動・permit 応答) が通るか (コード上は通らない理由なし)
- 実セッション内でエージェントが自身の sid と webui URL を取得できるか、および添付ディレクトリへ書き込めるか (Claude Code 権限設定依存)
- webui 内で絶対 URL リンクを通常クリックした後にリロードした場合 (Navigation API は reload を intercept しないため文書が読み込まれる見込みだが、修正後はスクリプト不発)
- webui 自身が生成する sandbox のみ (CSP なし) iframe からのリクエスト (WebKit `sendBeacon` が webui origin を名乗り `POST /attachment` が通るか)。現行 webui には該当 iframe なし
- 動画 (`video/*`) のタブ直開き (音声 WAV のみ検証)
- 実機 Chrome・Safari・Firefox での挙動、および sandbox origin が tailnet 名 (非 loopback) の場合の Chromium Local Network Access の扱い (本計測は双方 loopback)
