# DR-0004: webui アーキテクチャ (HTTP/WS transport + UI)

- **Status**: Accepted (2026-07-10、kawaz レビュー裁定「何でも良い」= 一任により承認)。§4 のクライアント実装方式は [DR-0005](./DR-0005-webui-frontend-architecture.md) が、§5 の locator 記法は [docs/design/webui-url-grammar.md](../design/webui-url-grammar.md) が supersede。§4 の「webui のための protocol 拡張はしない」は実態と乖離しており (webui 専用 op が多数)、v2 では面の分離 ([protocol-v2](../design/protocol-v2.md) §2 の messaging / control) が同じ目的を担う。room の一覧・room view・post・`rooms` / `read` の op・`r<N>` / `m<N>` / `u<N>` の参照記法は [DR-0076](./DR-0076-remove-room-code.md) で削除した
- **Date**: 2026-07-09
- **Author**: AI agent (一次資料の kawaz 発言に基づく)
- **一次資料**: [docs/research/2026-06-29-kawaz-design-statements.md](../research/2026-06-29-kawaz-design-statements.md) §3, §4 回答 1・3, §7
- **前提 DR**: [DR-0001](./DR-0001-central-daemon-architecture.md) §7 (transport)・§8 (クライアント 3 種)、[DR-0003](./DR-0003-wire-protocol.md) (wire protocol)

## 記述規約 (attribution)

DR-0001 と同じ: **[kawaz]** = 一次資料に逐語あり / **[提案]** = エージェント由来 / **[保留]** = 意図的に未決。

## Context

DR-0001 §7 で [保留] とした「HTTP を daemon 内蔵にするか別 bridge プロセスにするか」を含め、webui phase の設計を確定する。DR-0001 で確定済みの制約は以下の通り:

- socket と web は「セキュリティに関しての層」を挟んで**同じプロトコル**を喋る [kawaz]
- bind は 127.0.0.1 + tailscale interface のみとし、認証は tailscale 側に委ねる [kawaz] (§3 で「tailscale 経由の到達は serve / reverse proxy が loopback に forward する」形に具体化)
- 言語は bun + hono [kawaz]
- webui は kawaz の直接 UI (問題 (5) kawaz 混入コスト解消の仕上げ)。スマホからは tailscale 経由で利用する [kawaz]

## Decision

```mermaid
flowchart LR
  subgraph Remote["ブラウザ / スマホ"]
    BR["Browser (local / Tailscale serve)"]
  end
  subgraph Local["同一ホスト (同 UID)"]
    CLI["CLI / sidecar"]
  end

  subgraph Daemon["ccmsg daemon (単一プロセス)"]
    subgraph HTTP["Bun.serve (127.0.0.1 / [::1])"]
      GUARD["source-IP allowlist + Origin 検証"]
      HONO["packages/webui (Hono app / GET 防護)"]
      WS["/ws (identity pinning: role = user / u1)"]
      GUARD --> HONO
      GUARD --> WS
    end
    UDS["UDS 0600 (role: session / user)"]
    CONN["Conn.write(line) 抽象 → 共通 dispatch / subscribe"]
    WS --> CONN
    UDS --> CONN
  end

  BR --> GUARD
  CLI --> UDS
```

### 1. HTTP は daemon 内蔵 (別 bridge プロセスにしない) [kawaz 発言に整合]

- 一次資料 §3「ユーザ ui はデーモンプロセスに web api 持たせて、ui 自体は別サブプロジェクトにしても良い」の通り、**web API は daemon プロセスが内蔵する**。DR-0001 §7 の [保留] はこれで解消する
- daemon 内蔵であれば supervision ([DR-0002](./DR-0002-daemon-supervision.md)) のライフサイクルをそのまま共有できる

### 2. WS で同一プロトコル、transport 差分は identity pinning に隔離 [提案]

- `Bun.serve` の WebSocket endpoint `/ws` は **UDS と同一の line protocol** (1 メッセージ = 1 JSON、op / イベント形状も同一) を喋る。REST 変換層による API surface の二重化は行わない
- **セキュリティ層 = identity pinning**: HTTP / WS 経由の接続は `hello` の申告内容にかかわらず **role を `user` (`u1`) に固定**する。AI セッション (`role: "session"`) は UDS 経由のみとする (daemon が `from` を刻印する DR-0003 原則の transport 版)
- pinning が成立する前提は「`/ws` に到達できる接続 = kawaz 本人のブラウザ」である。これを保証するのは §3 の `Origin` 検証であり、source IP ではない (source IP は自マシンまでしか絞れず、同一ブラウザ上の別サイトを区別できない)
- **daemon 内部の seam**: `Conn` の出力を socket 直書きから transport 非依存の `write(line)` へ抽象化し、dispatch / delivery / subscribe は transport を一切意識しない構成にする

### 3. HTTP/WS の trust boundary [提案]

**bind**: 既定は `127.0.0.1:8642,[::1]:8642` (loopback のみ)。環境変数 `CCMSG_HTTP_BIND` で上書き (カンマ区切りで複数 bind 可)、`off` で無効化する。外部 (tailscale 越しのスマホ等) からは `tailscale serve` や reverse proxy が loopback へ転送する。

**trust boundary = `Origin` 検証**: ブラウザの Same-Origin Policy は WebSocket 接続の確立を止めない (Fetch 仕様上 WS は SOP の対象外)。そのため任意の Web ページの JS が `ws://127.0.0.1:8642/ws` へ接続でき、接続元 IP も自マシンになる。ブラウザ由来の接続を「この daemon 自身の webui」に絞れる情報は `Origin` ヘッダのみである。許可する origin は以下の通り:

| origin | 根拠 |
|---|---|
| 各 bind の自己アドレス (`http://127.0.0.1:8642` / `http://[::1]:8642`) | この daemon が配信したページ |
| loopback bind 時、同一ポートの `localhost` / `127.0.0.1` / `[::1]` を相互許可 | いずれかで到達できる時点で接続元は自マシン。他マシンからの偽装には `/etc/hosts` や DNS の改ざんが必要で、その時点でホスト侵害済み |
| `CCMSG_HTTP_ALLOW_ORIGIN` (カンマ区切り) で明示追加した origin | reverse proxy 越しの `https://<machine>.<tailnet>.ts.net` 等、運用者の明示指定 |
| `tailscale serve` が**この daemon の bind ポート**へ proxy している ts.net hostname (起動時に `tailscale serve status --json` を best-effort 取得、timeout 1s、失敗時は空集合 + ログ 1 行) | tailscale 認証を経て自マシン自身が TLS 終端して配信したページに限定される。proxy 先が別ポートなら対象外 (同 UID 別プロセスによる偽装 serve 設定は下の「同 UID 内 trust」の範囲内) |
| `Origin` ヘッダ欠落 | 非ブラウザクライアント (curl・CLI ヘルスチェック・webhook 送信元・Bun の `WebSocket` / `fetch`)、またはブラウザの GET / HEAD 遷移および no-cors サブリソースとして許可 |

- **リテラル `"null"` の拒否**: `"null"` は `Origin` 欠落と**同等に扱わない**。ブラウザが opaque origin (`<iframe sandbox="allow-scripts">` / `file://` / `data:` URL) で送信する値であり、攻撃者ページによる検証回避と区別できない。必要なら `CCMSG_HTTP_ALLOW_ORIGIN` に明示追加する

**`Origin` 検証が守る範囲と GET エンドポイントの防護**: ブラウザは WS handshake・CORS 要求・GET/HEAD 以外の要求には必ず `Origin` を付与するが、GET / HEAD 遷移と no-cors サブリソース (`<img>`・`<script>`・no-cors `fetch`) にはどのサイトからでも `Origin` を付けない。そのため GET エンドポイントは外部ページからも到達しうる前提で以下を守る:

- **副作用なし**: GET エンドポイントは状態を変更しない (読み取り専用)
- **ファイル配信のサンドボックス化**: ユーザやエージェントが書いたファイルを webui の origin から返すエンドポイント (`/fs-serve`、`/attachment/<名前>`) は、応答に `Content-Security-Policy: sandbox` と `X-Content-Type-Options: nosniff` を付ける。文書として開かれても iframe に埋め込まれても opaque origin でスクリプトが実行されず、webui の storage や `/ws` にも届かない (`<img>` 描画には影響しない)。例外は `audio/*` と `video/*` で、`nosniff` のみ付与する (スクリプト実行可能な文書型ではなく、`sandbox` 下では Chromium がタブで開いた音声・動画を読み込まないため)
- **クリックジャッキング防止**: webui の HTML シェルには `Content-Security-Policy: frame-ancestors 'none'` を付け、他サイトの iframe への埋め込みを禁止する (他サイトの iframe 内でも webui は自身の `Origin` で `/ws` に繋がってしまうため)。webui 自身も自分のシェルを iframe に埋め込まない (内部の iframe は Terminal タブの gateway や sandbox origin の preview など別文書) ため、自己 origin や許可 origin (`CCMSG_HTTP_ALLOW_ORIGIN`、`tailscale serve`) も `frame-ancestors` に含めない

**source-IP allowlist**: 既定は `127.0.0.0/8,::1`、環境変数 `CCMSG_HTTP_ALLOW` で上書きできる (カンマ区切り CIDR / IP)。allowlist 外の source IP は fetch (WS upgrade 前を含む) で 403 とし、判定不能 (`requestIP` が null 等) も拒否側に倒す。これは `CCMSG_HTTP_BIND` を loopback 外に広げた誤設定への多層防御であり、主たる trust boundary ではない。

**hello 不要 op**: `shutdown` / `rooms` / `read` / `peers` は HTTP / WS でもそのまま到達できる。接続元が `Origin` 検証で本人に絞られている以上、hello 必須化に追加の防御効果はなく、`shutdown` は `ccmsg daemon stop` が hello なしで送る正当な経路でもある。

**責務外 — 同 UID 内 trust**: UDS のアクセス制御は OS のファイル権限 (`0o600`) が担う。同 UID の任意プロセスが `role: "user"` を名乗る、他セッションの sid を騙る、daemon ポート宛の `tailscale serve` を仕込むといった行為はローカル侵入済みを前提とするため、本 DR の対象外とする。本 DR の trust model はブラウザ由来の脅威 (HTTP / WS transport) のみを扱う。

`ccmsg status` および `ping` 応答には HTTP bind と allowlist 情報を出力する (observability、DR-0002 §7 の延長)。

### 4. UI は packages/webui、ビルドステップなし [提案]

- `packages/webui` が **hono** app を export し、daemon の HTTP handler が `/ws` 以外を mount する (UI の責務分離。kawaz の「ui 自体は別サブプロジェクトにしても良い」の monorepo 内実現)
- daemon が受け取るのは `fetch` と `prepare` を持つ app であり、HTTP listener 起動時に `prepare` を 1 度呼ぶ。`prepare` は準備完了時に解決する Promise を返し、daemon は完了・失敗をログ出力する。準備内容 (webui bundle、DR-0005 §3) は app 側が管理し、daemon (`server.ts` / `http.ts`) は UI の詳細を知らない (結合は `run.ts` のみ)
- クライアント実装方式 (フレームワーク・トランスパイル) は [DR-0005](./DR-0005-webui-frontend-architecture.md) で定める
- UI が使用する op は既存の `hello` / `rooms` / `subscribe` / `read` / `post` / `peers` に限定し、**webui のための protocol 拡張はしない** (必要性が観測されたら DR 追補)

### 5. ロケータ記法 [kawaz §7 メモの採用判断]

- room / メッセージ / member の参照記法として `r<N>` / `m<N>` / `u<N>`・`a<N>` を採用し、`#t` は不採用とする (kawaz 2026-07-09 回答: thread 想定だった可能性があり、room 系列は `r` で足りる)。webui の URL 形式は [webui-url-grammar.md](../design/webui-url-grammar.md) を正本とする
- member イベントの repo / ws / cwd から Finder / VSCode / gh を開く機能 [kawaz §7] は本 MVP では**表示のみ**とする (ブラウザからローカルアプリを起動する仕組みは tailscale 越しスマホでは意味を持たないため設計を分ける)

### 6. webui MVP スコープ

- **入れる**: room 一覧 (title / members / 最新 mid、live 更新) / room view (msg・member・leave・next/prev 描画、live 追記、メッセージ anchor、次スレ / 前スレ遷移) / post (`u1` として送信、`--to` 相当の mention 指定) / peers 表示
- **入れない** (後 phase): 検索 / room 作成 UI (AI 側が作る運用で、User は既存 room に post する) / reaction 等の専用機構 (DR-0001 §6 の通り作らない) / repo・ws・cwd からのアプリ起動 / 認証機構 (tailscale へ委譲)

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| 別 bridge プロセス (webui が UDS client として仲介) | 不採用。supervision (DR-0002) 対象が 2 プロセスに増え、ensure / version mismatch / lock とプロトコル変換層が二重化する |
| REST API 変換層 | 不採用。「同じプロトコル」[kawaz] に反し、op 追加のたびに二重メンテが発生する。WS で line protocol をそのまま通す方が薄い |
| SSE + POST | 非優先。WS 1 本で双方向通信が完結し、bun / hono の WS 実績も十分 |
| HTTP でも hello 申告を尊重 (`session` role 許可) | 不採用。tailscale 越しに AI セッションを繋ぐ要件がなく、pinning の方が threat model が単純 |
| `0.0.0.0` bind + source-IP allowlist (loopback + tailscale CGNAT `100.64.0.0/10`) を trust boundary にする | 不採用。source IP はブラウザ内の他サイトを区別できず (§3)、shared tailnet では他デバイス全員を `u1` 扱いする弱点がある。外部到達は reverse proxy → loopback に一本化する |
| `shutdown` / `rooms` / `read` / `peers` の hello 必須化 | 不採用。§3 の通り追加防御効果が薄く、UDS 側の trust boundary (ファイル権限) にも効かず、`ccmsg daemon stop` の hello なし `shutdown` を壊す |
| `Origin: null` を欠落と同等に許可 | 不採用。§3 の通り sandboxed iframe 等による回避と区別できない |
| `CCMSG_HTTP_ALLOW_ORIGIN` の手動設定のみで tailscale origin を許可 | 不採用 (自動検出を併存)。daemon は任意セッションの環境から respawn されうるため、env 付け忘れで ts.net アクセスが 403 になる ([docs/issue/archive/2026-07-11-tailscale-serve-origin-auto-allow.md](../issue/archive/2026-07-11-tailscale-serve-origin-auto-allow.md)) |
| `#t` (thread) ロケータ | 不採用 (§5) |

## Consequences

- kawaz はブラウザ (スマホ含む) から全 room を閲覧し、`u1` として直接 post できる (問題 (5) の仕上げ)
- daemon の依存に hono (webui 経由) が加わる。UDS のみで使う場合も import されるが、bind off 時の常駐コストは無視できる規模である
- HTTP 有効時の攻撃面は「`Origin` 検証を通過した接続 = 本人」の前提に依存する。前提が崩れる共用ホスト環境では `CCMSG_HTTP_BIND=off` とする
- テスト用シームとして `CCMSG_TAILSCALE_BIN` を設け、実 `tailscale` バイナリの代わりに fake script を注入できる (`CCMSG_DAEMON_ENTRY` と同じ流儀)

## Next steps

1. daemon: Conn write 抽象化 + `/ws` transport + identity pinning + bind 設定 + status 拡張 + テスト
2. packages/webui: hono app + client + テスト
3. SKILL.md / README にロケータ記法と webui の使い方を追記
4. dogfood: tailscale 経由スマホアクセスの実機確認 (kawaz)
