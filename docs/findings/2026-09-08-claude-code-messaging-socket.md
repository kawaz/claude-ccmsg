# Claude Code の cross-session messaging socket (ccmsg の配送経路候補)

- 日付: 2026-09-08
- 対象: Claude Code 2.1.263（`peerProtocol: 1`）の bundle 静的解析 + `sessions/<pid>.json` の実測
- 目的: ccmsg daemon からセッションへの配送経路を、`ccmsg subscribe` の Monitor 経由注入から、Claude Code 本体が cross-session メッセージ（`ListAgents` / `SendMessage`）に使うセッションごとの UDS 直接配送へ置き換えられるかの判定材料を得る
- 方法: codex（gpt-5.6-sol）による bundle の文字列 / 制御フロー解析。**実機送信は未実施**（隔離用の使い捨て `claude` 起動が permission で止まった）。本番 socket には接続していない

結論として、同一 UID で `<config home>/sessions/<pid>.json` と 0600 key file の `peerToken` を読み取れるため、技術的には daemon から直接 UDS 配送できる見込み。ただし非公式プロトコル依存であり、`peerProtocol === 1` による gate と Monitor 経由へのフォールバック、および実機での permission parity gate 検証が前提となる。

```mermaid
sequenceDiagram
    participant D as "ccmsg daemon (同一 UID)"
    participant FS as "config home (sessions/)"
    participant S as "Claude Code UDS (cc-socks/<pid>.sock)"

    Note over D,S: "bundle の静的解析による想定経路。実機送信は未実施"

    D->>FS: "sessions/<pid>.json を読取 (messagingSocketPath)"
    D->>FS: "<pid>.<sha256(path)>.key を読取 (peerToken, mode 0600)"
    D->>S: "UDS 接続 + {\"type\":\"auth\",\"token\":\"<32 hex>\"}"
    Note right of S: "Bun.ant.getPeerPid(fd) で PID 検証"
    D->>S: "{\"type\":\"user\",\"message\":{\"content\":\"...\"},\"priority\":\"now\"}"
    Note right of S: "prompt queue へ投入 (isMeta: true, origin: peer)"
```

## 判明した事実

1. **socket**: `net.Server.listen(path)` の Unix domain socket。既定パスは `XDG_RUNTIME_DIR` / `CLAUDE_CODE_TMPDIR` 系の `cc-socks/<pid>.sock`（長すぎれば `/tmp/cc-socks-<uid>/<pid>.sock`）。実測では `sessions/54509.json` の `messagingSocketPath` が `/tmp/cc-socks/54509.sock`、`peerProtocol: 1`、`peerFeatures: [notify_idle, reply_across_default_dirs, artifact_yield]` だった。
2. **framing**: UTF-8 の改行区切り JSON。1 行の上限 1,048,576 文字。最初の完全な行までのタイムアウトは 30 秒。
3. **認証必須**: 最初の frame は `{"type":"auth","token":"<32 hex>"}`。token は `<config home>/sessions/<pid>.<sha256(socket path)>.key`（mode 0600）の `peerToken`。認証前の user / control / 空行 / 不正 JSON は接続を destroy する。peer の pid は `Bun.ant.getPeerPid(fd)` で検証され、受信 origin に `verifiedPeerPid` が付く。
4. **user frame の最低形**: `{"type":"user","message":{"content":"<非空 string>"}}`。任意フィールドとして `session_id`（指定時は受信セッションと完全一致必須）、`uuid`、`msg_id`、`from`、`priority`（`now` / `next` / `later`、既定 `next`）、`file_attachments` を取れる。`skipSlashCommands: true`、`isMeta: true` として prompt queue に入る（queue origin は `kind: "peer"`、`from` は frame の値または `unknown`）。
5. **busy でも queue に積まれる**: `priority: "now"` は処理中の chain を待たず非同期に処理され、それ以外は chain 順（「次の tool round」で見える設計）。
6. **流量制御**: token bucket（容量 30、0.5/秒）、同一本文の 30 秒 dedup、hop 上限 10、chain 上限 28、queue 上限 256。drop 理由は `rate-limited` / `duplicate` / `hop-loop` / `hop-runaway` / `queue-full`。
7. **socket 不在**: connect が `ENOENT` / `ECONNREFUSED` を返す。受信側の終了時に socket と key file は unlink される。
8. **経路の安全検査**: socket path の全祖先ディレクトリの owner / sticky / world-writable / symlink を検査する。permission-mode の parity gate（held / denied / expired …）があり、正規の `SendMessage` は受信側の mode 差で held になり得る。raw な外部 client がこの gate をどう通過するかは未確認。
9. **`from` は暗号的な identity ではない**: 任意の user frame で表示名を文字列指定できる。正規の peer reply / control 用 `from` は `uds:<socket address>` 形式で、同一 socket namespace・owner uid・verified peer pid で検査される。

## 実用的な示唆 (ccmsg への適用)

- **技術的には daemon から直接配送できる見込み**: registry（`sessions/<pid>.json`）から socket path を読み、対応する key file の `peerToken` で認証し、同一接続に user frame を書き込めば queue に入る。
- **認証境界**: 「同一 uid で config home の 0600 key を読めること」。instance = config home の設計（DR-0032 §2.3）と一致し、別 uid や別マシンからは届かない。
- **非公式プロトコル依存への防御**: `peerProtocol === 1` と feature で gate し、失敗時は Monitor 経由へフォールバックする。1 行 1Mi 文字未満の上限と応答 timeout を設ける。
- **`from` の固定**: 利用者入力にせず ccmsg 固定の origin とする（spoof 防止）。
- **reply / idle 通知のコスト**: 正規の reply や `notify_idle` 等の意味論を使うには、送信側も受信 socket と key を公開して「verified な live session」相当になる必要があり、単方向注入より重い。

## 未確認 (実機で確認すること)

- 外部 client から 1 通送ったときの受信側 transcript（jsonl）の形（`<cross-session-message from=…>` として user turn に入るか）。
- raw な user frame が permission parity gate を通過する条件。
- ack / status frame の完全な schema と、正規 `SendMessage` との返信相関。
- **隔離手順（案）**: `CLAUDE_CONFIG_DIR=/private/tmp/cc-spike-<x>` の使い捨て `claude` を 2 つ起動し、片方の socket へ bun スクリプトから `auth` → `user` を送る。最小 wire: `{"type":"auth","token":"<peerToken>"}` / `{"type":"user","from":"ccmsg","message":{"content":"…"}, "priority":"now","session_id":"<sid>","msg_id":"<uuid>"}`。

## 検証の詳細

bundle 内の該当箇所（byte offset、`~/.local/share/claude/versions/2.1.263`）: socket path 決定 ~128,023,000、framing ~128,021,000、上限定義 ~110,613,338、auth token 生成 ~109,759,240、key file / peer 検査 ~109,763,031、user frame 受付 ~128,013,000〜128,015,500、流量制御 ~110,613,338 以降、peer pid 検証 ~110,613,000 / ~128,011,000。
