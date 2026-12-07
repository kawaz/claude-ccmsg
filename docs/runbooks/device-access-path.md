# Runbook: 端末ごとの webui 接続先 (IPv4 / IPv6)

## 目的と接続先

前段 Caddy の HTTP/3 環境で iPhone / iPad の Safari が再読み込み時に固まる現象 ([2026-10-25-safari-reload-freeze.md](../findings/2026-10-25-safari-reload-freeze.md)、原因未確定) に対する運用上の回避策である。端末ごとに接続先ホスト名を分ける。

| 端末 | 接続先 | 経路・理由 |
|---|---|---|
| Mac (PC) | `ccmsg.kawaz-mbp.kawaz.jp` (= `ccmsg_url`、A レコードのみ) または `ccmsg.v4-kawaz-mbp.kawaz.jp` | Tailscale IPv4。Mac 自身から自分の Tailscale IPv6 宛ては TCP 接続できない (下記) ため IPv4 を使う |
| iPhone / iPad | `ccmsg.v6-kawaz-mbp.kawaz.jp` (AAAA レコードのみ、A は置かない) | Tailscale IPv6。カーネルの IPv6 では DF が効き、quic-go のパケットがインタフェース MTU (1280) に収まるため、Tailscale MTU と QUIC フラグメントの問題を回避できる可能性がある (要経過観察) |

## 背景と観測

### Mac から自分の Tailscale IPv6 宛てに接続できない (観測 2026-10-26)

ホスト自身の Mac から自分の tailnet IPv6 宛てへの TCP はタイムアウトする。他の tailnet 端末 (iPhone / iPad) からは同じ IPv6 へ到達する (前段 Caddy のアクセスログに h2 / h3 の 200 を確認)。

| 宛先・コマンド | 結果 |
|---|---|
| `nc -6 -z <自分の Tailscale IPv6> 443` | Operation timed out |
| `curl -6 https://ccmsg.v6-kawaz-mbp.kawaz.jp/` | 8 秒でタイムアウト (2/2) |
| 同じホスト名を `--resolve ...:443:127.0.0.1` / `::1` に向ける | 200 |
| 自分の Tailscale IPv4 の 443 | 200 |
| `ping6 <自分の Tailscale IPv6>` | 通る |

`route -n get` 上では自分の IPv6 は `lo0` (flags `LOCAL`) になっている。推測 (未確定) としては、macOS の Tailscale (network extension) が自身の tailnet IPv6 宛てを折り返していない可能性がある。

### 経過観察

- **観測結果 (2026-10-28、kawaz、iPhone)**: `ccmsg.v6-kawaz-mbp.kawaz.jp` に切り替えて以降、青い再読み込みボタンでほとんど待たされなくなった。IPv4 経路でのみ固まるという観測が 1 端末で積み上がっており、findings の候補 1 (IPv4 経路での QUIC パケットのフラグメント) が最有力になっている
- **今後の確認事項**:
  - iPhone / iPad で `ccmsg.v6-kawaz-mbp.kawaz.jp` を使い続け、daemon 更新直後の青いボタン (再読み込み) で固まるかどうかを追う
  - 固まらなければ候補 1 (フラグメント) がさらに有力になる。再現する場合は候補 1 だけでは説明できない
  - 再現時は findings の「切り分けの実験」手順 (pcap / qlog / Tailscale metrics) で観測する

## 注意

- 通知やメッセージに含まれる `ccmsg_url` は IPv4 側のホスト名 (`ccmsg.kawaz-mbp.kawaz.jp`)。webui 内で描画されるリンクは現在の origin に差し替わる ([DR-0043](../decisions/DR-0043-sidebar-folds-and-globals.md) §7) が、通知アプリ等から直接開くと IPv4 経路になる
- 3 つのホスト名は daemon の `allowed-origins.json` に登録され、先頭が `ccmsg_url` になる ([DR-0043](../decisions/DR-0043-sidebar-folds-and-globals.md) §7)。GLOBALS の endpoint セレクタから切り替えられる
