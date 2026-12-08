---
title: "daemon の入れ替わりで、旧 daemon の agy の記録の書き込みが後継の daemon の load の後に起きうる"
status: open
category: bug
created: 2026-12-08
---

# daemon の入れ替わりで、旧 daemon の agy の記録の書き込みが後継の daemon の load の後に起きうる

## 概要

旧 daemon は `AgyConversations.shutdown()` の後も、プロセスが終了するまで、agy のプロセスの終了の監視・出力の読み取り・配送・記録の書き込みを継続する。後継の daemon が `AgyConversations.load()` を開始する時点で旧 daemon のプロセスがまだ動作していると、旧 daemon が保持する古い記録が、後継の daemon の記録を上書きしうる。

本番での発生は確認していない。発生を否定する同期も実装に存在しないため、起票する。発端は `2026-12-08-agy-earlier-daemon-process-test-intermittent-failure.md` の調査 (同一プロセス内の 2 つのインスタンスで同じ上書きを再現した)。

## 成立する順序

1. 旧 daemon が `daemon.agy.shutdown()` を実行し、各プロセスの stdin を閉じて記録を保存する (`packages/daemon/src/server.ts:5766`、`packages/daemon/src/agy.ts:1693-1708`)。`shutdown()` は `watchExit` の連鎖 (`agy.ts:1243-1263`) を取り消さず、その完了も待機しない
2. 旧 daemon が lock を解放し、続いて UDS を停止する (`server.ts:5778` の `releaseDaemonResources`、順序は `packages/daemon/src/daemon-shutdown.ts` の `releaseDaemonResources`: `stopHttp` → `removePid` → `releaseLock` → `stopUds`)
3. クライアントは UDS へ接続できないことを旧 daemon の退去と判定し (`packages/cli/src/client.ts` の `waitDaemonGone`)、後継の daemon を起動する (同 `connectWithSpawn`)
4. 後継の daemon が lock を取得し (`server.ts` の `startDaemon` 内の `tryAcquireLock`)、旧 daemon のプロセスの終了を待機せずに `daemon.agy.load()` を実行する (`server.ts:6093`)
5. 旧 daemon は UDS の停止の後、`await daemon.trace.close()` と `daemon.log.close()` を経て `process.exit(0)` に至る (`server.ts:5804-5806`、`server.ts:6009`)。手順 4 がこれより先に進むと、両方の daemon が同じ `conversation.json` を書く区間が生じる
6. その区間に、旧 daemon の `watchExit` が終了したプロセスの結果を読むと、`onResult` が旧 daemon のメモリ上の記録 (`process` を含む) を保存し (`agy.ts:1377-1378`)、続いて `ended` が `process` を除いた記録を保存する (`agy.ts:1319`)。書き込みの直列化はインスタンスごとのため (`agy.ts:533-564`)、後継の daemon の書き込みとの順序は保証されない

旧 daemon の書き込みが後継の daemon の書き込みより後に起きた場合に想定される結果は次のとおり (いずれも未確認)。

- 後継の daemon が新しいプロセスを起動して保存した `process` を、旧 daemon の `ended` の記録 (`process` なし) が上書きする。後継の daemon は次の保存で記録を戻すが、それまでに後継の daemon が落ちると、次の daemon は稼働中のプロセスを把握できない
- 旧 daemon の配送 (接続の停止後のため、未配送になりうる) と依頼の記録 (`agy.ts:1449-1469`) が、後継の daemon の同じ依頼の記録を上書きする
- 同じ結果を旧 daemon と後継の daemon の両方が配送する

## 根拠

- 実装のコメントが、この重なりを想定している
  - `agy.ts:536-540` (`writeFile`): 「a write of another instance (the next daemon reading on while this one records an end)」
  - `agy.ts:607-610` (`load`): 「A write of a daemon that still runs (the one this one takes over from, recording an end) is its own to rename」
- DR-0066 §10 は終了側 daemon について「記録を書き終えてから daemon lock を解放する」と定める。`shutdown()` 自身の保存はこれを満たすが、`shutdown()` の後に終了したプロセスの記録 (`watchExit`) は lock の解放の前に完了する保証がない
- 同一プロセス内の 2 つのインスタンスでは、旧側の `onResult` の保存が新側の `ended` の保存の後に入る順序を実測した (`2026-12-08-agy-earlier-daemon-process-test-intermittent-failure.md`)

## 確認できている事実

- 本番の daemon.log では、旧 daemon の `graceful shutdown (upgrade)` から後継の daemon の最初のログ (`webhook llm-gateway: enabled`、`createDaemon` の直後) まで約 100〜130 ms、`listening` まで約 580〜600 ms だった (2026-12-08 の 3 回の入れ替わり)。後継の daemon の `agy.load()` は `listening` の前に実行される
- 同じ 3 回で、旧 daemon の最後のログは `graceful shutdown` の 8〜23 ms 後だった。旧 daemon のプロセスの終了時刻はログに無い

## 未確認

- 旧 daemon の `process.exit` が、後継の daemon の `agy.load()` より後になる場合があるか (旧 daemon の終了時刻の記録が無い)
- `trace.close()` (`packages/daemon/src/trace.ts:120-123`、書き込み中の trace の完了を待機する) が長くなる条件
- 上記の結果 (記録の上書き、配送の重複) が実際に起きるか

## 次に確認すること

- 入れ替わりの時に、旧 daemon の `process.exit` の直前と、後継の daemon の `agy.load()` の開始の時刻を記録して比較する
- 旧 daemon の `shutdown()` の後に `watchExit` が記録を書く件数と時刻を観測する (stdin を閉じると即終了する待機中のプロセス、DR-0066 §10)
- 対処が必要な場合の方向 (旧 daemon が `shutdown()` の後に記録・配送を止める、`shutdown()` が終了の記録を待機してから lock を解放する、後継の daemon が旧 daemon のプロセスの終了を待機する等) は、DR-0066 §10 の「記録を書き終えてから daemon lock を解放する」と `agy.ts` の上記コメントとの整合を当事者が判断する
