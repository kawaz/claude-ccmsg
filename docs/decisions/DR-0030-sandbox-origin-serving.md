# DR-0030: canddy sandbox origin 経由の非信頼コンテンツ配信 (生ファイル / HTML / 大出力)

Status: Accepted
Date: 2026-08-04 (起草) / 2026-08-07 (kawaz 裁定により Accepted)
Sponsor: kawaz (「別ドメインの canddy 設定がしてあるんじゃなかったっけ」)
関連 issue: `docs/issue/archive/2026-07-29-sandbox-origin-raw-content-serving.md` (要件の正本)、`docs/issue/archive/2026-07-11-origin-isolated-app-reverse-proxy.md` (本 DR が supersede、§8)

## 1. 背景

webui のファイル配信経路は same-origin の `/fs-serve` のみで、画像拡張子 allowlist に限定されている (`fs-serve.ts` のヘッダコメント記載のとおり、任意 MIME を same-origin で返すと content-sniffing や script 実行の経路になるため)。その結果、以下の機能が実現できない。

- FileViewer で HTML を**実表示**する (現状はソース表示のみ)
- 任意バイナリの**生ダウンロード**
- TL の長大 bash 出力を**別タブで全文表示**する

一方、canddy-app-proxy には **sandbox ドメインが既に用意済み**であり、ccmsg 用 route がコメントアウト状態で待機している (canddy `Caddyfile`: 「ccmsg 側の実装が入ったら有効化」)。apps 側 `*.kawaz-mbp.kawaz.jp` と sandbox 側 `*.kawaz-mbp.tmpspace.net` は **eTLD+1 が別**であるため、passkey 窃取・cookie tossing・SameSite 無効化が構造的に封じられている (canddy `docs/design/tailnet-local-apps-design.md` §3)。ccmsg はこの基盤を未活用だった。

## 2. 決定

ccmsg daemon に **sandbox origin 専用の配信経路**を設け、そこでのみ MIME 制限なしの生配信を行う。経路は既存 HTTP リスナの最上流で `Host` により分岐する (§3.2)。認可は**既存 `fs_read` 系 3 op と完全に同一の境界**を毎リクエスト再評価し、その上に **URL capability トークン**と**有効期限**を重ねる。

```mermaid
sequenceDiagram
  participant UI as webui (apps origin)
  participant D as ccmsg daemon (127.0.0.1:8642)
  participant C as canddy (Caddy)
  participant Tab as ブラウザ別タブ (sandbox origin)

  UI->>D: sandbox_grant (sid, path, kind)
  Note over D: fsResolveForServe で認可検査し grant をメモリ生成
  D-->>UI: gid, token, url, exp
  UI->>Tab: 空タブを開き opener=null / no-referrer で遷移
  Tab->>C: GET https://ccmsg-files-gid.../token/relpath
  C->>D: reverse_proxy 127.0.0.1:8642 (Host 維持)
  Note over D: Host 最上流分岐 -> gid / token / exp / fsResolveForServe + scopeRoot 再検査
  D-->>Tab: Bun.file() ストリーミング配信 (CSP sandbox / preview または dl=1)
```

以下 §3〜§7 が決定事項、§9 が起草時 Open question の裁定記録である。

## 3. 配信経路

### 3.1 canddy → ccmsg の routing

canddy 側でコメントアウトされている ccmsg 用 route について、**upstream ポートを `8643` → `8642` に修正した上で有効化**する (§3.2 の裁定により専用ポートを持たず既存 8642 リスナで受けるため)。

```caddyfile
@files host_regexp ^ccmsg-files-([a-z2-7]+)\.kawaz-mbp16-20211217\.tmpspace\.net$
handle @files {
    reverse_proxy 127.0.0.1:8642 {
        header_up X-Sandbox-Token {re.1}
    }
}
```

この構成が定める制約は 2 つある。

- **ホスト名ラベルの文字集合は `[a-z2-7]+`** (小文字 base32)。ccmsg が発行する grant id はこの文字集合に収める (外れると Caddy の regexp に一致せず 404)
- **upstream は `127.0.0.1:8642`** (apps 側 `ccmsg.…kawaz.jp` と同一 upstream)。ccmsg は到達リクエストの `Host` ヘッダで両者を判別する (§3.2)

`header_up` は既存値を置換するため、Caddy 経由の `X-Sandbox-Token` は上書きされる。ただし `127.0.0.1:8642` は同一 UID の任意プロセスが直接叩けるため、このヘッダは「Caddy が抽出したラベルの写し」以上の信頼度を持たない (同一 UID 境界は DR-0001 §5 / DR-0015 §2.1 と同扱い)。**ccmsg は `X-Sandbox-Token` を認可判断に使わない** — 権限は §4 の URL トークンのみが持つ。`Host` ヘッダも同様に認可根拠とせず、**どの grant を引くかの索引**にのみ使う (認可の実体は §4.2 のトークン照合と §5 の再解決)。

### 3.2 既存リスナの最上流で Host 分岐する (別ポートを立てない)

**既存 8642 の `Bun.serve` 1 本で受け、`fetch` ハンドラの最上流で `Host` を判定する。** sandbox ホストパターンに一致したら sandbox 専用ハンドラへ分岐して**即 return** する (kawaz 裁定: 「わざわざ別ポートとかリソース管理面倒。同じリスナでパスとホストヘッダとか見りゃええんじゃない?」)。

```mermaid
flowchart TD
  Req["fetch(req, srv)"] --> S1["1. source-IP allowlist (全リクエスト共通)"]
  S1 --> S2{"2. isSandboxHost(Host)?"}
  S2 -->|"Yes (即 return / フォールスルー禁止)"| SB["handleSandbox(req): gid / token / exp / fsResolveForServe + scopeRoot -> preview または download"]
  S2 -->|"No (apps 側のみ到達)"| S3["3. Origin チェック (isAllowedOrigin)"]
  S3 --> S4["4. /ws / attachment / webhook / fs-serve / webui fallback"]
```

**Design rationale**: 別ポートの第 2 リスナ案は不採用とした。動機だった「`/ws` が sandbox origin から到達可能になる事故の防止」は、dispatch の最上流で分岐して無条件 return する構造で同等に担保できる。sandbox ホスト宛のリクエストは step 2 で必ず消費され、パスによらず step 4 (`/ws` を含む) へ構造的に到達しない。リスナを 2 本に増やすと bind / port / ライフサイクル / 設定が二重化し運用コストが増えるため、同等の安全性なら 1 本が妥当である。

守るべき不変条件は 1 つだけ: **step 2 を step 4 より必ず前に置き、分岐先は必ず return する** (フォールスルーさせない)。実装時はテストでこれを固定する。

**Origin チェックとの関係**: step 2 が step 3 より前にあるため、sandbox ホスト宛は `isAllowedOrigin` を**通らない専用経路**になる。これは既存チェックの緩和ではなく、意図的な経路分離である。

- sandbox からのリクエストは top-level navigation で `Origin` を送らず、送る場合も cross-site なので既存 allowlist と必ず不一致になる (step 3 を通せば全件 403 となり成立しない)
- step 3 に「sandbox ホストなら素通し」の例外を追加すると、同一リスナの `/ws` 判定に波及するリスクがある。例外を足すのではなく手前で経路を分ける
- sandbox 側の認可は Origin ではなく §4 の URL capability トークンが担う (cross-site 配信で Origin は認可材料にならない)

sandbox 経路と apps 経路の性質比較:

| 項目 | apps 経路 (step 3–4) | sandbox 経路 (step 2) |
|---|---|---|
| source-IP allowlist | `CCMSG_HTTP_ALLOW` | 同左 (step 1 を共有) |
| Origin チェック | あり (信頼境界の本体) | **無し** (認可は URL トークン) |
| `/ws` | あり | **到達しない** (step 2 で return) |
| webui fallback | あり | **無し** (未知パスは 404) |
| `Set-Cookie` | あり | **出力しない** (§5.1) |

### 3.3 ccmsg 側のパス設計

```
https://ccmsg-files-<gid>.kawaz-mbp.tmpspace.net/<token>/<relpath>
```

- `<gid>`: grant id。**非秘密**の origin 分離キー (base32 小文字)
- `<token>`: capability トークン (§4)。**秘密**
- `<relpath>`: grant の `scopeRoot` からの相対パス

**トークンを query (`?t=...`) ではなくパス接頭辞に置く**点が要点である。HTML が `./style.css` 等の相対参照を含む場合、パス接頭辞ならブラウザの相対パス解決が自動的にトークンを引き継ぐ (query 方式は相対サブリソースでトークンが落ちて 403 になり、HTML 実表示が成立しない)。

**トークンをホスト名ラベルに埋めない理由** (canddy 設計 §8 との差分。canddy 側へ issue は上げない — §9-Q5): sandbox ドメインは wildcard A レコードであり、クライアントは `ccmsg-files-<label>....tmpspace.net` の完全名を公開 DNS に問い合わせる。ラベルに秘密を置くと再帰リゾルバ (ISP / パブリックリゾルバ / Route53) の QNAME および平文の TLS SNI へ漏洩する。`github.io` / `googleusercontent` と同じく、ラベルには非秘密の識別子のみを置き、秘密はパス層へ分離する。

## 4. capability トークン

### 4.1 発行 (mint)

daemon に新 op **`sandbox_grant` (`user` role 限定)** を追加する。webui で「HTML として開く」「生ダウンロード」を押した時点で 1 回呼び出す。

- **入力**: `{ sid, path, kind }` (`kind` は既存 `fs-serve` と同じ `contained | external | workspace`)
- **事前検証**: daemon は発行時点で `fsResolveForServe` を実行し、読めないパスの grant は発行しない (既存の `path_forbidden` / `not_found` をそのまま返す)
- **出力**: `{ gid, token, url, exp }`

grant は daemon の**メモリ上のテーブル**で保持する (fs を触らない = DR-0029 準拠、daemon 再起動で全失効)。保持内容は `{ gid, token, sid, kind, scopeRoot, exp }` とする。

### 4.1.1 scope root は親ディレクトリ (subtree)

`contained` / `workspace` の grant は、対象ファイルの**親ディレクトリを `scopeRoot` とする subtree** として発行する。相対 CSS / JS / 画像を参照する HTML (発端の `docs/design/architecture-overview.html` 等) をそのまま表示できることを優先した (kawaz 裁定)。

`external` は DR-0024 の完全一致 allowlist が認可の実体であるため、**単一ファイル束縛**に限定する (subtree を名乗っても §5 の再解決が allowlist 外の兄弟ファイルをすべて拒否するため意味がない)。

subtree 化により 1 クリックでディレクトリ単位の読み取り URL が生成される点は受け入れる。緩和策は多層 (scope root 配下に限定し親へ登れない — §4.2 の再解決で containment 再評価、30 分で失効、URL を知る者のみ到達、tailnet 内限定) で担保する。

### 4.1.2 gid は `(sid, scopeRoot)` で再利用する

同一 `(sid, scopeRoot)` に対する 2 回目以降の mint では、**既存 grant の `gid` を再利用**し `exp` のみ延長する (kawaz 裁定)。同一ディレクトリのプレビューが常に同じ origin に載るため、ブラウザキャッシュ・リロード・ブックマークが期待どおり機能する。

`token` も `gid` に紐づく 1 本を再利用する (`gid` が同じまま `token` だけ変わると開いたタブが次回 mint で 404 になるため)。origin 寿命が実質延びる点はトレードオフとして受け入れる (分離対象は別 `scopeRoot` のコンテンツであり、同一ディレクトリの前回プレビューではない)。

**canddy 設計 §8 のステートレス HMAC 方式を採らない理由**: 同方式は payload を DNS ラベル 63 文字に収める必要があり target 領域が 8B しかないため、可変長パスを含む `(sid, kind, path)` を格納できない。また ccmsg は常駐 daemon で既にセッション状態を持っており状態テーブルの追加コストが実質ゼロであるうえ、「再起動で失効する」性質はむしろ望ましい。daemon 再起動で開いていたプレビューが切れる点は受け入れる。

### 4.2 検証

sandbox ハンドラは毎リクエスト以下すべてを検証し、1 つでも失敗すれば配信しない。

1. `Host` ヘッダから `gid` を抽出し、grant テーブルを引く (無ければ `404`)
2. URL 先頭の `<token>` を grant の `token` と**定数時間比較**する (不一致は `gid` の存在を漏らさないよう `403` ではなく `404`)
3. `exp` 超過なら `410 Gone`
4. `<relpath>` を grant の `scopeRoot` に結合して **`fsResolveForServe(sid, 結合パス, kind)` を再実行**し、さらに**返った realpath が mint 時の `scopeRoot` 配下 (`external` は完全一致) であることを最終ベルトとして検査**する (`fsResolveForServe` はセッションの containment root を見るため、このベルトが無いと `../` で grant 外かつセッション内のファイルへ登れる)

step 4 が本 DR の認可設計の核心 (§5) である。grant は origin・期限・範囲を限定するだけで、**読める範囲を一切広げない**。

### 4.3 寿命・失効

- **`exp` は発行から 30 分固定** (kawaz 裁定): アクセスごとに延びる sliding 方式は採らず、開きっぱなしのタブによる無期限延命を防ぐ。再 mint (§4.1.2 の `gid` 再利用) で延長できるため実用上の不便は webui 側で吸収する
- **daemon 再起動で全失効** (メモリ保持のため)
- **`sandbox_revoke` op** による明示失効: webui がプレビュータブを閉じた時に best-effort で呼ぶ (失敗しても `exp` で回収)
- **token rotate**: grant 単位。全体鍵を持たないため、一斉失効は daemon 再起動で代替する

### 4.4 URL に載る前提のリスクと緩和

| リスク | 緩和策 |
|---|---|
| ブラウザ履歴 / ブックマークに残る | 短寿命 `exp`。失効後は `410` で無害 |
| `Referer` で外部漏洩 | canddy が sandbox 全体に `Referrer-Policy: no-referrer` を付与済み |
| プレビュー内 JS が `location.href` を読んで外部送信 | CSP `connect-src 'self'` + `form-action 'none'` (§6)。grant 自体も `scopeRoot` 配下に束縛 |
| 肩越しの盗み見 / スクショ | tailnet 到達性 + 短寿命 (これ以上は追わない) |
| DNS / SNI 経由の漏洩 | トークンをホスト名に置かない (§3.3) |

### 4.5 DR-0029 準拠

mint / 検証 / 配信の全経路を async にする。配信本体は `Bun.file()` を `Response` に渡すストリーミング (`attachment.ts` と同じ流儀) とし、`readFileSync` で全読み込みしない (TL 長大出力・大バイナリで特に重要)。

なお `fsResolveForServe` は現状 `fs.lstatSync` を含む同期呼び出しであり DR-0029 に抵触しているが、既存 `/fs-serve` から引き継ぐ債務として issue `2026-07-31-audit-blocking-io-paths` の担当範囲とする。本 DR では呼び出し側を async に保ち、解消後に自動的に恩恵を受ける形にしておく。

## 5. 認可境界

**sandbox origin の認可は `fs_read` 系 3 op と完全に同一**とし、新しい認可面を作らない。

- `contained`: セッションの containment root 配下 (DR-0008)
- `workspace`: `.code-workspace` の folders 配下 (DR-0026)
- `external`: transcript 由来の完全一致 allowlist (DR-0024)

`external` は完全一致集合であるため、subtree grant は原理的に作れず**単一ファイル束縛に限定**する (相対サブリソースを持つ HTML は `external` 経由では動かないが、これは仕様上の制限である)。

### 5.1 sandbox origin が持ってはいけないもの

以下が**構造的に成立しない**ことを確認の上で設計している。

- **cookie**: cross-site のためブラウザが送信しない。ccmsg も sandbox 経路で `Set-Cookie` を一切出さない
- **passkey / WebAuthn**: 別 eTLD+1 のため RP ID が届かない。canddy も `Permissions-Policy: publickey-credentials-get=(), publickey-credentials-create=()` で多層防御済み
- **`/ws` への到達**: Host 分岐が最上流で return するため、後続ルートへ構造的に到達しない (§3.2)
- **daemon の他 op**: sandbox ハンドラは配信 1 経路のみで、op dispatch へ繋がない
- **apps 側 origin の DOM / storage**: 別 origin のため到達しない。iframe 埋め込み時も cross-site であるため `sandbox allow-scripts allow-same-origin` の自力解除は成立しない (canddy 設計 §6 案 B と同じ)

## 6. レスポンスヘッダ (preview / download の 2 モード)

同一エンドポイントでモードを分離する (CSP `sandbox` は既定でダウンロードをブロックするため、HTML 実表示と安全なバイナリダウンロードを混在させない)。

### 6.1 preview モード (既定)

実 MIME を返してブラウザに描画させる。

- `Content-Type`: 拡張子由来 (`attachment.ts` の `mimeForExtension` を共有)。`text/html` を含む
- `Content-Disposition: inline`
- `Content-Security-Policy` (canddy 設計 §6 案 B を採用):

```
sandbox allow-scripts allow-same-origin;
default-src 'self'; img-src 'self' data: blob:;
style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline';
font-src 'self' data:; connect-src 'self';
frame-ancestors https://ccmsg.kawaz-mbp.kawaz.jp;
form-action 'none'; base-uri 'none'
```

`connect-src 'self'` が最重要であり、これが無いとプレビュー内 JS が tailnet 全域 (`100.64.0.0/10`) を `fetch` で走査できてしまう。`frame-ancestors` の値は**既存の許可 origin 集合** (`CCMSG_HTTP_ALLOW_ORIGIN` + origins-file + tailscale 自動追加 + bind の self-origin) からリクエストごとに動的に組み立て、ハードコードによる二重管理を避ける (空なら `'none'`)。

### 6.2 download モード (`?dl=1`)

内容を解釈させずにダウンロードさせる。

- `Content-Type: application/octet-stream`
- `Content-Disposition: attachment; filename="..."`
- `Content-Security-Policy: sandbox` (`allow-scripts` なし。レンダリング経路を全否定)

`X-Content-Type-Options: nosniff` は canddy が sandbox サイト全体に付与済みだが、canddy なしでの直接検証時にも効かせるため ccmsg 側でも付与する (重複は無害)。

## 7. webui の導線と capability gate

### 7.1 config と hello

`<dataDir>/config.json` に **`sandbox_origin_template`** を追加する。

```json
{ "sandbox_origin_template": "https://ccmsg-files-{gid}.kawaz-mbp.tmpspace.net" }
```

`kawaz-mbp.tmpspace.net` も webui 側と同じく dual (`A + AAAA`) / `v4-kawaz-mbp` / `v6-kawaz-mbp` の 3 名前を持つ。template には dual の名前を使い、名前解決は端末側 (happy eyeballs) に委ねる。`frame-ancestors` は許可 origin 集合から生成するため webui の 3 名前がすべて並ぶ。

daemon はこの設定を持つ場合のみ `hello` に **`sandbox_available: true`** を返す (`user` role 限定、`terminal_gateway_url` / `llm_usage_available` と同じ流儀)。URL 本体は `sandbox_grant` の応答で返すため `hello` では可否のみ伝える。

**未設定環境 (canddy なし) では webui に導線を一切出さない** (押すと必ず失敗するボタンを置かない既存方針に従う)。

### 7.2 導線

- **FileViewer**: HTML ファイル表示時に「HTML として開く」、任意ファイルに「生ダウンロード」ボタンを表示する (いずれも `sandbox_available` が真の時のみ)
- **TL の長大 bash 出力**: 「別タブで全文」リンク (Phase 2。配信実体は Phase 2 入口で判断 — §9-Q6)
- **別タブを既定**: iframe 埋め込みは `frame-ancestors` で許可済みだが、Phase 1 では「別 origin の非信頼コンテンツ」であることをユーザに明示できる別タブを既定にする
- **タブの開き方** (webui の `sandbox-open.ts`、svg 実行 ([DR-0067](./DR-0067-svg-script-run.md)) と共有):
  - クリック操作内で先に空タブを 1 つ開き (`window.open("", "_blank")`、popup blocker 回避)、即座に `opener = null` で参照を切る
  - `sandbox_grant` が返ったら、空タブ内の文書に `referrerPolicy = "no-referrer"` のリンクを置いて遷移させる (Chromium で `tab.location` 代入時に webui の origin が `Referer` / `document.referrer` に載る挙動を避け、増えるタブを 1 つ、`window.opener === null`、`Referer`・`document.referrer` 空を両立する)
  - grant 待ちタイムアウトは 8 秒 (`SANDBOX_GRANT_REPLY_TIMEOUT_MS`)。拒否・送信失敗・タイムアウト時は空タブを閉じてエラー理由を表示する。`window.open` が `null` を返した場合 (popup blocker) は grant 取得後に `noopener,noreferrer` で再試行する

### 7.3 発端の URL

kawaz が挙げた `https://ccmsg.../s/<sid>/files?path=main%2Fdocs%2Fdesign%2Farchitecture-overview.html` は webui の FileViewer ルートであり、本 DR ではここに §7.2 のボタンを追加する (webui 側 URL 構造は変えない)。

## 8. issue 2026-07-11 (origin 分離リバースプロキシ構想) の supersede

issue `docs/issue/archive/2026-07-11-origin-isolated-app-reverse-proxy.md` は **canddy として実装済み**であり、本 DR がその ccmsg 側の具体化に当たる。受け入れ条件の帰着は以下のとおり。

| 旧 issue の受け入れ条件 | 帰着 |
|---|---|
| Caddy wildcard DNS-01 + `reverse_proxy` の PoC | canddy で実現済み (`Caddyfile` の `acme_route53`、Route53 DNS-01) |
| 公開範囲 (tailnet 限定) の方針 | canddy `tailnet_only` スニペットで実装済み。CNAME でなく A レコード直書きを採用 (canddy 設計 §4) |
| docroot ごとの origin 割当方式 | 本 DR §3.3 / §4.1 (grant id をラベルに、秘密はパスに) |
| cookie / 認証境界の扱い | 本 DR §5.1 |
| build か buy か | buy (Caddy = canddy)。自作リバースプロキシは不採用 |

旧 issue の「webui の html プレビューはセキュリティ理由で見送り」という 2026-07-11 の kawaz 裁定は、前提 (origin 分離不在) が解消されたため本 DR で解除される。旧 issue は本 DR の Accepted をもって close (`close_reason`: DR-0030 が supersede)。

## 9. 裁定記録 (kawaz、2026-08-07)

起草時の Open question 7 件はすべて裁定済み (本文各節へ反映済み)。

- **Q1 (リスナ構成)**: **別ポート案を却下し、既存 8642 リスナの最上流で Host 分岐する** (「わざわざ別ポートとかリソース管理面倒。同じリスナでパスとホストヘッダとか見りゃええんじゃない?」 → §3.2)。canddy 側 upstream も `8643` → `8642` に修正 (§3.1)
- **Q2 (grant 寿命)**: **30 分固定、sliding 延長なし** → §4.3
- **Q3 (scope)**: **親ディレクトリの subtree**。ただし `external` は単一ファイル束縛を維持 → §4.1.1
- **Q4 (gid 安定性)**: **`(sid, scopeRoot)` で再利用** → §4.1.2
- **Q5 (canddy へのフィードバック)**: **issue は上げない**。§3.3 の技術的根拠 (秘密をホスト名ラベルに置くと公開 DNS の QNAME と TLS SNI に漏れる) は本 DR に記録する
- **Q6 (TL 長大出力の実体)**: **Phase 2 で判断** (TMPDIR への materialize か transcript ストリーム専用 kind かは Phase 1 完了後に設計)
- **Q7 (canddy route の有効化)**: **ccmsg 側 (統括) が canddy の `Caddyfile` を直接編集し reload する** (ccmsg docs への runbook 転記は不要) → §10 Phase 1

## 10. 実装フェーズ分割

### Phase 1 — HTML プレビューが動く最小 (発端の解消)

1. `sandbox_origin_template` config + `hello` `sandbox_available`
2. `sandbox_grant` / `sandbox_revoke` op (protocol + daemon)。`scopeRoot` は親ディレクトリ (§4.1.1)、`gid` は `(sid, scopeRoot)` 再利用 (§4.1.2)、`exp` 30 分固定 (§4.3)
3. 既存 8642 リスナへの Host 早期分岐 + sandbox ハンドラ (§3.2)。**「sandbox ホスト宛が `/ws` に到達しない」ことをテストで固定する**
4. preview / download の 2 モード配信 (§6)
5. FileViewer の「HTML として開く」/「生ダウンロード」ボタン (capability gate 付き)
6. **canddy 側 route の有効化**: canddy リポの `Caddyfile` で `ccmsg-files` ブロックのコメントを解除し、upstream を `127.0.0.1:8643` → `127.0.0.1:8642` に修正して Caddy を reload する (ccmsg 側統括が直接実施)

### Phase 2 — TL 長大出力の別タブ表示

対象バイトが transcript 内にありディスク上に独立ファイルが無いため、TMPDIR への materialize (`attachment` 方式) か transcript ストリーム専用 kind かを Phase 2 入口で設計する (Q6 裁定)。後者は §5 の「`fs_read` 系 3 op と同一境界」から外れるため、採るなら認可面追加の根拠を別途示す必要がある。

### Phase 3 — attachment 配信の sandbox origin 移行

**方向は確定** (kawaz: 「直接 dl は全部別 site に揃えるのが良いのでは」)。現在 `/attachment/<uuid.ext>` は same-origin で `text/html` / `.js` / `.svg` を含む MIME を返しており (`attachment.ts` の `MIME_BY_EXT`)、`/fs-serve` が画像限定にしている理由がそのまま当てはまる。**直接ダウンロード系配信を sandbox origin に統一し、same-origin の `/attachment` 配信は廃止方向**とする。

なお移行前も same-origin の `/attachment` と `/fs-serve` は DR-0004 §3 の応答ヘッダ (`Content-Security-Policy: sandbox` と `X-Content-Type-Options: nosniff`、`audio/*`・`video/*` は `nosniff` のみ) で配信しているため、HTML / SVG が webui origin のスクリプトとして動作することはない (preview タブがこれら URL へ自タブ遷移しても同ヘッダで防げる)。したがって本フェーズは脆弱性修正ではなく配信経路の統一を目的とする。

本フェーズの検討事項:

- **TL 内画像の cross-origin 化**: `<img src>` は cross-origin でも表示できるが、canddy が sandbox に付与する `Cross-Origin-Resource-Policy: cross-origin` が前提となる (`same-origin` だと TL 画像がすべて壊れる)。`fetch` 経由の読み取りがあるなら CORS (`Access-Control-Allow-Origin`) の要否も判断する
- **mint のタイミング**: 添付は upload 時点で grant を持たないため、composer 貼り付け時か TL 描画時かを設計する
- **既存 `/attachment` URL の互換**: 過去メッセージに含まれる URL について廃止時の移行期間をどう扱うか
