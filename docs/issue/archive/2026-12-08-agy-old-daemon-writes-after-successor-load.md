---
title: "daemon の入れ替わりで、旧 daemon の agy の記録の書き込みが後継の daemon の load の後に起きうる"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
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

## DR から特定した、終了の処理の後の旧 daemon の責務 (2026-12-08)

DR-0066 §10 の記述は次のとおり。

- 終了側 daemon: 「全 `agy` プロセスの stdin を閉じる。シグナルは送らず、プロセス終了も待たない」「記録を書き終えてから daemon lock を解放する」
- 起動側 daemon: `process` を持つ会話について生存を確認し、終了済みなら「出力ファイルを未読 offset から末尾まで読み、未処理の `result` を配送、残った未完依頼へ「応答せずに終わった」を配送して `process` をクリアする」。生存中なら継続して読み取り、5 秒周期で生存を監視する
- 終了コードの制約: 「入れ替わり後や daemon 停止中に終了したプロセスは「終了コード不明」と記録する」。「入れ替わりによる損失は「待機中プロセスの再起動約 4 秒」と「終了コード」のみ」

ここから、終了側 daemon の責務は「stdin を閉じる」「その時点までの記録を保存してから lock を解放する」の 2 点であり、プロセスの終了の検出・出力の読み取り・配送は起動側 daemon の責務と読める。終了側がプロセスの終了を待機しない以上、終了の処理の後に終了したプロセスの記録を終了側が lock の解放の前に完了する方法は無く、終了側が書けば lock の解放の後の書き込みになりうる。したがって、終了の処理を開始した後の旧 daemon は、プロセスの出力の読み取り・終了の記録・配送を新たに開始してはならない。開始済みのものは、lock の解放の前に記録の保存を完了する必要がある。

`agy.ts` の `writeFile` と `load` のコメント (旧 daemon が終了を記録する間に次の daemon が読み継ぐ) は、この重なりを前提にしており、DR の「記録を書き終えてから daemon lock を解放する」と矛盾していた。DR の決定を優先し、コメントを修正した。

## 再現 (同一プロセス内の 2 つのインスタンス)

`packages/daemon/test/agy.test.ts` の `the daemon's end and the next daemon (§10)` に次の 2 件のテストを追加した。固定時間の待機は使わず、配送・記録・プロセスの終了 (`waitGone`)・`endsRecorded()` の完了を待機する。

- `after its shutdown, a daemon neither delivers nor records its processes' output and ends: the record of the next daemon, which reads on, stays the file's`: `first` がターン中 (`sleep:300`) に `shutdown()` し、`second` が生存中として読み継ぐ。`first` の配送は `second` の記録の保存の完了まで保留する。`first` の `shutdown()` の後の配送と保存が無いこと、`conversation.json` に `second` が保存した `process` が残ることを検証する
- `a response being delivered at shutdown is recorded, and the read past it, before the shutdown ends (§10: the records written before the lock goes)`: 配送中に `shutdown()` を開始し、`shutdown()` の完了の時点で依頼の記録が配送済みであり、会話の記録の読み取り位置が `result` の行の後であることを検証する

修正前のコードでは、2 件とも 20 回中 20 回失敗した (1 回ごとに別プロセスで実行、負荷なし)。1 件目の失敗の出力:

```
error: expect(received).toEqual(expected)

- []
+ [
+   "{"seq":1,"at":"...","status":"SUCCESS","response":"echo:sleep:300:a"}",
+ ]
```

1 件目の検証の前に記録を出力した計測では、`first` は `shutdown()` の後に 2 回保存し (`process` あり、`process` なしの順)、最後の `conversation.json` は `process` を持たず `ended_runs` にその run を持っていた。`second` は同じプロセスを生存中として保持しており、記録の上書きと配送の重複の両方が起きた。2 件目は `Expected: "yes"`・`Received: undefined` (`shutdown()` の完了の時点で配送の記録が未保存) だった。

本番の daemon の入れ替わりでの発生は、引き続き確認していない (「未確認」の節のとおり)。

## 修正

方向: 終了の処理を開始した後は、旧インスタンスがプロセスの出力の読み取り・終了の記録・配送を新たに開始せず、開始済みのものの完了を `shutdown()` が待機してから戻る。`server.ts` は `daemon.agy.shutdown()` の完了の後に lock を解放するため、旧 daemon の記録は lock の解放の前に保存を完了し、その後は書かない。

選んだ理由:

- DR-0066 §10 の「プロセス終了も待たない」「記録を書き終えてから daemon lock を解放する」「起動側 daemon が読み継ぐ」と整合する。`shutdown()` が終了の記録を待機する方向は、ターン中のプロセス (数分〜数十分) の終了を待機することになり、「プロセス終了も待たない」に反する。後継の daemon が旧 daemon のプロセスの終了を待機する方向は、旧 daemon の終了の処理の遅延がそのまま後継の起動を遅らせ、§10 の手順 (起動側が読み継ぐ) にも無い
- 失うものは DR が損失として挙げる「終了コード」のみ。stdin を閉じて即終了する待機中プロセスの終了も後継の daemon が「終了コード不明」として記録する。待機中プロセスには未完の依頼が無いため、終了コードは配送の本文に現れない

実装 (`packages/daemon/src/agy.ts`):

- `runTrackedUnlessShuttingDown(act)`: 終了の処理中でなければ `act` を実行し、完了まで `recording` に保持する。終了の処理の開始後は `act` を実行しない
- `watchExit` のプロセスの終了の後の処理 (出力の残りの読み取り・`ended`) と `dropGone` (前の daemon のプロセスの確認と終了の記録) を `runTrackedUnlessShuttingDown` で実行する
- `shutdown()`: `shuttingDown` の設定と同じ同期区間で全会話の tail の定期の読み取りを停止し、全プロセスの stdin を閉じた後、読み取り中の tail と `recording` の完了を待機し、その後に稼働中のプロセスを持つ会話の記録を保存する
- `livePids()`: 終了済みのプロセスを除外する (終了の処理の後に終了したプロセスの `Live` は会話に残るため)
- `writeFile`・`load` のコメントを、旧 daemon が終了を記録する前提を含まない記述に修正した

DR-0066 §10 に、終了の処理の開始の後は読み取り・記録・配送を新たに開始しないこと、開始済みのものの完了を待機してから lock を解放することを追記し、終了コードの制約に「終了側 daemon の終了の処理の開始後に終了したプロセス」を追加した。

既存のテスト `a request recorded but not known to be written ends as unconfirmed, neither done nor not done` は、準備の段階で、`first` が `shutdown()` の後に記録した `ended_runs` から run の名前を取得していた。修正により `first` は終了を記録しないため、run の名前を `first` の記録の `process.run` から取得するように準備を変更した。検証 (配送の本文に「agy に書けたか確かめられなかった」を含むこと) は変更していない。

レビューの後に、次のテストを追加・変更した。

- 追加 `the end of a process that ended before the shutdown, being delivered, is recorded before the shutdown ends: ...`: abort で 2 件目の依頼を未着手のまま残してプロセスを終了させ、2 件目の終了の配送を保留した状態で `shutdown()` を開始する。保留の解除の前に `shutdown()` が完了していないこと、完了の時点で `request-2.json` の `end` が `aborted_unstarted`・`delivered` が `yes` であり、会話の記録が `process` を持たないことを検証する
- 追加 `after its shutdown, a status asked of a daemon records nothing, even when the earlier daemon's process is seen gone`: 前の daemon のプロセスを読み継ぐインスタンスを `shutdown()` した後に `status` を呼び、生存確認が gone を返しても記録が保存されず、`process: "running"` を返すことを検証する
- `a turn under way at shutdown goes on, ...`・`is read on while it runs, ...`・`abort: the recorded process's group gets SIGINT, ...` から、`first` の `deliver` の差し替え (配送先の分離) を削除し、`first` と後継の両方の完了を待機した後の配送の件数を検証に追加した (終了の処理の後に `first` が配送しないことの固定)

変異の注入で、各テストが修正の構成要素を固定していることを確認した。

| 変異 | 失敗したテスト |
|---|---|
| `shutdown()` の `recording` の待機を削除 | `the end of a process that ended before the shutdown, being delivered, ...` (会話の記録に `process` が残る) |
| `dropGone` を `runTrackedUnlessShuttingDown` を経由せずに実行 | `after its shutdown, a status asked of a daemon records nothing, ...` (`process: "none"`) |

保留の解除の前の「`shutdown()` が未完了」の検証は、`recording` の待機を削除した変異でも通過した (変異でも、その時点では `shutdown()` の非同期の処理が完了していない)。変異の検出は、完了の時点の記録の検証が担う。

## 修正後の検証

- `just test`: 7860 pass、5 skip、0 fail (レビューの後の変更を含めた実行では 7862 pass、5 skip、0 fail)
- 追加した 2 件と準備を変更した 1 件を、1 回ごとに別プロセスで、`yes` を負荷に実行した (10 CPU のマシン)

| 条件 | 各テストの回数 | 失敗 |
|---|---|---|
| `yes` 8 本 + 4 並列 | 100 | 0 |
| `yes` 12 本 + 4 並列 | 200 | 0 |

- レビューの後に追加・変更した 5 件 (追加 2 件、`deliver` の差し替えを削除した 3 件) を、同じ方法で `yes` 8 本 + 4 並列で各 100 回実行し、失敗は 0 件

## 未対応: 終了の処理の途中の `run`

受付済みの `run` の経路 (`init` の待機・依頼の書き込み・その後の読み取り) は本 issue の修正の対象外とし、`2026-12-08-agy-run-during-shutdown-writes-after-lock-release.md` で扱う。
