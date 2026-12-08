---
title: "ccmsg daemon stop は退去待ちを打ち切った後も stopped: true を出力し、ccmsg daemon start は終了の処理中の daemon を running・started: false と報告する"
status: open
category: bug
created: 2026-12-09
---

# ccmsg daemon stop は退去待ちを打ち切った後も stopped: true を出力し、ccmsg daemon start は終了の処理中の daemon を running・started: false と報告する

## 概要

daemon の終了の処理は、受付済みの launch や agy の `run` の待機で、クライアントの退去待ち (`waitDaemonGone`、約 6 秒) より長くなりうる ([DR-0002](../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」)。この場合の `ccmsg daemon stop` と `ccmsg daemon start` の出力が実態と一致しない (`packages/cli/src/index.ts` のコードで確認、未実測)。

- **`ccmsg daemon stop`** (`runDaemonStop`): `shutdown` を送り、`waitDaemonGone` の後に `{ ok: true, stopped: true }` を出力する。`waitDaemonGone` は打ち切った場合も結果を返さないため、daemon が終了の処理中で UDS に接続できる場合も `stopped: true` になる
- **`ccmsg daemon start`** (`runDaemonStart`): `connectIfRunning` で接続できると、`ping` の結果を `running: true`・`started: false` として出力する。`ping` は終了の処理中も応答するため、まもなく終了する daemon を稼働中と報告し、後継を起動しない

## 未確認

- 実機で終了の処理が退去待ちを超えた場合の各コマンドの出力
- `ccmsg status` の出力 (`ping` による。終了の処理中かを含まない)

## 対処の選択肢 (未検討)

- `stop`: 退去待ちの打ち切りを結果として返し、終了の処理中であることと次の行動を出力する
- `start`: 稼働中の daemon が終了の処理中かを判定し (`hello` の拒否など)、終了を待機してから起動する
