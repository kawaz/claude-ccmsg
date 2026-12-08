---
title: "daemon の入れ替わりの終了の処理がクライアントの退去待ち (約 6 秒) を超えると、クライアントが終了の処理中の旧 daemon に接続する"
status: open
category: bug
created: 2026-12-08
---

# daemon の入れ替わりの終了の処理がクライアントの退去待ち (約 6 秒) を超えると、クライアントが終了の処理中の旧 daemon に接続する

## 概要

クライアント (`packages/cli/src/client.ts` の `ensureDaemon`) は、版の更新またはログインの入れ替えのため旧 daemon に `shutdown` を送った後、`waitDaemonGone` で UDS への接続が拒否されるまで待機する。待機は 10・25・50・100・200・400・800・1500・3000 ms の間隔の 9 回の接続の試行 (合計約 6 秒) で打ち切り、続く `connectWithSpawn` は接続できた daemon をそのまま使う。

旧 daemon は終了の処理 (`shutdownDaemon`) の最後に UDS を停止する。`hello` は終了の処理中かを確認しない。このため、旧 daemon の終了の処理が約 6 秒を超えると、クライアントは終了の処理中の旧 daemon に接続し、`hello` が受理される (コードで確認、未実測)。

## 終了の処理が長くなる経路 (コードで確認)

- 実行中の launch の待機 (`daemon.launches`。launch ごとの `launch_timeout_seconds` まで)
- 受付済みの agy の `run` の待機 (`init` の待機 最大 15 秒、モデルの一覧の読み込み、`ps`。上限を持たない要素もある。DR-0066 §10)
- tool の待機を超えた request の結果の通知の送信 (`toolNotices`)
- 進行中の agy の応答の配送 (1 件あたり最大 5 秒)

launch の待機の経路は agy の `run` の待機の追加より前から存在する。

## 帰結 (未実測)

- 版の更新の場合、クライアントは古い版の daemon と `hello` を交わし、その接続で request を送る。旧 daemon のプロセスの終了で接続が閉じられ、request が失敗するか、応答が届かない
- クライアントは `waitDaemonGone` を打ち切った後に新しい daemon を起動しない (接続できたため)。新しい daemon の起動は次の接続まで遅れる

## 確認の手順

1. agy の fake (`packages/daemon/test/fake-agy.ts`) を `agy.command` に設定し、`FAKE_AGY_INIT_DELAY_MS` を 10000 にした daemon を起動する
2. agy の `run` を送り、daemon のログに `agy: started pid` が出た後に、版の古い daemon を想定して `ensureDaemon` 相当の手順 (`shutdown` の送信、`waitDaemonGone`、`connectWithSpawn`、`hello`) を実行する
3. `hello` を受理した daemon の pid と、その接続の request の結果を観測する

## 対処の選択肢 (未検討)

- 終了の処理中の daemon は `hello` を専用のエラーで拒否し、クライアントは拒否を「まだ退去していない」として待機を続ける (待機の上限は終了の処理の上限に合わせる)
- クライアントの `waitDaemonGone` の上限を、終了の処理の上限に合わせて延ばす
