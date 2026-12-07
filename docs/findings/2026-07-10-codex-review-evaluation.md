# codex レビュー (2026-07-10) の実物検証と評価

一次資料: `subagents/aa6b41b6e4178b94f.output`（context に貼付済み、要点は本文に転記）。kawaz の依頼「方向性のスジ / 実装・設計の良し悪し / 考慮漏れ」に対する codex レビュー結果を実物コードと突き合わせ、重大度と対応方針を確定させた記録。

## 判明した事実

### Critical 1 件、Major 4 件、Minor 3 件すべて実物成立

指摘された 7 件すべてについて対象ファイルの当該行を確認し、すべて指摘どおりの実装であることを確認した。codex の推測ミスや誤読はゼロ。ただし重大度と対応判断は分けて扱う。

| 重大度 | 項目 | 対象箇所 | 対応方針 |
|---|---|---|---|
| Critical | HTTP/WS が悪意 Web ページから操作可能 | `protocol/src/index.ts:29,35` / `http.ts:41-83` / `server.ts:284` | 最優先（Major 2, 3 と一括修正） |
| Major 1 | u1 真正性が同 UID 内で成立していない | `cli/src/index.ts` / `server.ts:312-329` | 個人環境前提で受容し DR に明記（議論余地あり） |
| Major 2 | plain HTTP 既定のまま（webui-https close 残タスク） | `CCMSG_HTTP_BIND` / allowlist | Critical と同時解決 |
| Major 3 | source-IP allowlist が tailnet 認証境界の代替 | `DEFAULT_HTTP_ALLOW` | Critical と同時解決 |
| Major 4 | storage 永続化前の in-memory 更新 | `storage.ts:207` | 中対応（順序反転） |
| Minor 1 | `ln -sfn` の shell quoting 欠落 | `hooks/session-start.ts:167` | 軽対応（quote 追加） |
| Minor 2 | DR-0002 の crash loop 警告仕様が未実装 | `client.ts:132-144` | 軽対応（DR を簡略化） |
| Minor 3 | webui pending resolver が close 時に flush されない | `webui/src/client/ws.ts:58,115` | 中対応（`onClose` で flush） |

### Critical: HTTP/WS が悪意 Web ページから操作可能

- **成立条件がすべて揃っている**:
  - `DEFAULT_HTTP_BIND = "0.0.0.0:8642"`（`protocol/src/index.ts:29`）
  - `DEFAULT_HTTP_ALLOW = "127.0.0.0/8,::1,100.64.0.0/10,fd7a:115c:a1e0::/48"`（同 :35）
  - `fetch(req, srv)` で Origin ヘッダを検証しない（`http.ts:64-83`）
  - `pinHelloToUser` で hello を強制的に `role: "user"` に固定する（同 :41-51）
  - `IDENTITY_OPS = ["post", "create_room", "next_room", "subscribe", "notify", "leave"]`（`server.ts:284`） — **`read` / `rooms` / `peers` / `ping` / `shutdown` は hello 不要**
- **実悪用シナリオ**: kawaz がブラウザで悪意あるページ `evil.com` を開いた瞬間、そのページの JS から以下が可能になる。
  1. `new WebSocket("ws://127.0.0.1:8642/ws")` で接続する（SOP は WebSocket に効かない、Fetch spec）。source IP は `127.0.0.1` で allowlist を通過し、Origin は `evil.com` だが daemon が無視する。
  2. hello なしで `{"op":"shutdown"}` を送信すると、daemon が `gracefulShutdown` → `process.exit(0)` を実行し、任意の kawaz マシンで**リモート DoS** が成立する。
  3. `{"op":"rooms"}` で全 room 一覧、`{"op":"read","room":"r1","mids":"1-9999"}` で全メッセージが漏洩する。
  4. hello（自動で `role: "user"` に pin）の後に `{"op":"post","room":"r1","msg":"..."}` を送ると、u1 として peer session へ**偽メッセージ注入**ができる（受信側 AI が「kawaz の指示」と誤認する恐れ）。
- **根本原因**: DR-0004 §2 の trust model「reachable == user」が、Web ブラウザからの cross-origin WebSocket 接続を想定していない。ネットワーク到達性だけで trust を判定する設計を取る限り、Web の origin 越境で穴が開く。

### Major 1: u1 真正性が同 UID 内で成立していない

- `cli/src/index.ts` の `--as-user` で誰でも `identity.role="user"` を作れる。
- daemon 側の hello 処理（`server.ts:312-329`）は role を検証せず受理し、UID trust のみに依存している。
- Claude Code セッション自身も kawaz と同 UID で動くため、別エージェントがその気になれば UDS 経由で `u1` を偽装できる。
- ただし攻撃前提が「同 UID で任意プロセスを実行できる」＝ローカル侵入済み前提のため、personal スケールでは受容可能。**DR に「同 UID 内は信頼」と明記する対応で足りる**。

### Major 2: plain HTTP 既定のまま (webui-https close 判断の残タスク)

- `webui-https` issue の受け入れ条件「採用方式に応じて `CCMSG_HTTP_BIND` の既定値・source-IP allowlist の要否を見直す」が未実施のまま resolved close されていた。
- 先行セッションで「tailscale serve で解決」を根拠に close したが、実装調整（bind を `127.0.0.1` に戻す等）が残っていた。close 判断が不十分だった。
- Critical の修正と併せて実装調整すれば同時に解決する。

### Major 3: source-IP allowlist が tailnet 認証境界の代替

- `100.64.0.0/10` 全体を u1 admin として扱うため、tailnet 内の他 device 全員が u1 権限を持つ。
- kawaz の個人単独 tailnet では実害がないが、**shared tailnet では脆弱**。
- Critical 修正で tailnet レンジを allowlist から外せば同時解決する（kawaz は tailscale serve を採用するため、tailscale serve が `localhost:8642` に proxy し、daemon 側は `127.0.0.1` bind のみで足りる）。

### Major 4: storage 永続化前の in-memory 更新 (順序問題)

- `storage.ts:207` `appendEvent`:
  ```
  room.events.push(ev);            // ① in-memory 更新
  if (msg) room.lastMid = ev.mid;  // ② lastMid 更新
  ...
  fs.writeSync(room.fd, line);     // ③ 永続化 (失敗しうる)
  ```
- ③ が例外（disk full / EIO）を投げると ①② が先行した状態になる。次回 daemon 再起動時は jsonl から再構築するため in-memory 状態が消え、**同じ mid の重複割当も起こり得る**。
- 発生率は低いが設計として正しくない。
- 修正方針: `writeSync` を先に実行し、成功後に `push` / `lastMid` を更新するよう順序を反転する（エラー時は throw が伝播し、`handleRequest` 内の `try/catch` が捕捉して `sendErr` を返す）。

### Minor 1: `ln -sfn` の shell quoting 欠落

- `hooks/session-start.ts:167` — `ln -sfn ${bin} ${candidate.binPath}` が unquoted。
- ホームディレクトリに空白やメタ文字を含む環境（macOS の "Yoshiaki Kawazu" 系ユーザ名や日本語パス）で AI がそのままシェル実行すると壊れる。
- 修正方針: `ln -sfn '${bin}' '${candidate.binPath}'` のように single quote で囲む。

### Minor 2: DR-0002 の crash loop 警告仕様が未実装

- DR-0002 では「spawn 失敗の backoff + 5 回連続失敗警告」を仕様としている。
- 実装では `connectWithSpawn` が 12 回試行して throw する形になっている（`client.ts:132-144`）。
- session-start hook は `try/catch` で握り潰している（best-effort warm-up としては妥当）。
- **仕様と実装の乖離**があるが、実害は限定的（daemon 起動失敗時にセッションが理由を知らないだけ）。
- 対応候補: (a) DR-0002 を実装に合わせて簡略化、(b) 警告実装を追加。

### Minor 3: webui pending resolver が close 時に flush されない

- `webui/src/client/ws.ts:58` — `pending: Array<(v: Response) => void>` に resolver を積む。
- `onClose`（:115）で pending array を flush / reject していない。
- `onOpen` 済み → `send` 直後に切断という稀なタイミングで、Composer が永久に pending 状態になる。
- 修正方針: `onClose` で `pending.forEach(r => r({ ok: false, error: {code: "connection_closed", msg: "..."} }))` を実行してから `pending = []` にする。

## 実用的な示唆・対応方針

### 最優先 (Critical + Major 2 + Major 3 セット)

DR-0004 §2 の trust model を実質的に見直す。実装変更は次の 3 点。

1. `DEFAULT_HTTP_BIND` を `"127.0.0.1:8642,[::1]:8642"` に戻す（tailscale serve が localhost に proxy する前提。kawaz の HTTPS 化裁定と整合）。
2. `DEFAULT_HTTP_ALLOW` から `100.64.0.0/10` と `fd7a:115c:a1e0::/48` を削除する。
3. `fetch` に Origin 検証を追加する。`null`（`file://`、non-browser）と、`origin === "http://127.0.0.1:8642"` / `http://[::1]:8642` などの許可オリジンのみ通す。tailscale serve 越しは Origin が `https://<machine>.<tailnet>.ts.net` になるため、`CCMSG_HTTP_ALLOW_ORIGIN` 環境変数で明示的に追加できるようにする。

これにより DoS・情報漏洩・偽メッセージ発行の 3 経路がすべて塞がる。DR-0004 追補として記録する。

### 中対応 (Major 4 + Minor 3)

- storage 順序反転（`storage.ts:207`）
- webui pending resolver flush（`webui/src/client/ws.ts:onClose`）

いずれも実害は小さいが設計上正しくないため、個別に修正 issue を立てる。

### 軽対応 (Minor 1 + Minor 2)

- `ln -sfn` の quoting（`hooks/session-start.ts:167`） — 1 行の quote 追加。
- DR-0002 crash loop 警告仕様と実装の乖離 — 実害が小さいため DR 側を実装に合わせて簡略化する。

### 議論余地あり (Major 1)

- u1 真正性は現行の personal スケール前提で受容可能。
- DR-0004（または新 DR）に「UDS 上の trust は同 UID 内を信頼する」と明記して閉じる。

## 検証の詳細

各指摘の該当行を Read で確認し、コード上の実装と codex の主張が一致することを検証した。read-only レビューの評価のため実装テストは実行していない。
