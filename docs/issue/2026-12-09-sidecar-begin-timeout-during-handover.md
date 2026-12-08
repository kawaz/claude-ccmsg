---
title: "sidecar begin が hooks の BEGIN_TIMEOUT_MS (25 秒) で打ち切られると、begin 自身が開始した daemon の入れ替わりで後継を起動する者が居ない"
status: open
category: bug
created: 2026-12-09
---

# sidecar begin が hooks の BEGIN_TIMEOUT_MS (25 秒) で打ち切られると、begin 自身が開始した daemon の入れ替わりで後継を起動する者が居ない

## 概要

hooks module はセッションの開始・`/clear`・`/resume` で `ccmsg sidecar begin` を `$.process.run` の `timeoutMs: BEGIN_TIMEOUT_MS` (25 秒、`hooks/session-lifecycle.ts`) で実行する。`sidecar begin` は `ensureDaemon` を通り、稼働中の daemon が古い版 (または別のログイン) であれば `shutdown` を送って入れ替えを開始する。

`ensureDaemon` は旧 daemon の退去を待機する。退去待ち (`waitDaemonGone`、約 6 秒) の後に旧 daemon が終了の処理中であれば、`hello` の拒否 (`daemon_shutting_down`) を受けて旧 daemon の終了まで最長 120 秒待機する ([DR-0002](../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」)。この待機は 25 秒を超えうる。

begin が待機の途中で打ち切られると、入れ替えを開始した begin 自身が後継の daemon を起動しない。module の中継プロセスは daemon を起動しない (DR-0002 §2) ため、後継の起動は次の CLI の接触 (次のセッションの開始、ユーザの CLI の実行) まで遅れる (コードで確認、未実測)。

## コメントとの不一致

`hooks/session-lifecycle.ts` の `BEGIN_TIMEOUT_MS` のコメントは、予算を「新しい daemon の待機は最大約 10 秒、別の版の daemon を入れ替える場合はその 2 倍」とし、「打ち切られた begin も daemon の起動を残す (detached)」とする。実際の入れ替えは、退去待ち 約 6 秒・終了の処理中の待機 最長 120 秒・起動の後の接続の再試行 約 10 秒からなり、打ち切りが起動の前であれば daemon の起動は残らない。

## 未確認

- `$.process.run` の `timeoutMs` の超過で、子プロセス (`ccmsg sidecar begin`) が終了させられるか (終了させられない場合、begin は待機を続けて後継を起動する)
- 実際の入れ替わりで終了の処理が 25 秒を超える頻度

## 対処の選択肢 (未検討)

- `BEGIN_TIMEOUT_MS` を待機の上限に合わせて延ばす (begin は待たれずに実行されるため、セッションは止まらない)
- begin の打ち切りの後に、後継の起動を別の経路で保証する
