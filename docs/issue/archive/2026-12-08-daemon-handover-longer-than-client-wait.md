---
title: "daemon の入れ替わりの終了の処理がクライアントの退去待ち (約 6 秒) を超えると、クライアントが終了の処理中の旧 daemon に接続する"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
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

## 再現の結果

確認の手順の agy の `run` の代わりに、受付済みの launch の待機で終了の処理を長引かせた (launch コマンドが FIFO の読み取りで止まり、テストが書き込むまで終わらない。時間で長さを決めないため負荷に左右されない)。`packages/cli/test/daemon-handover-wait.test.ts` の 1 件目で、旧い版を名乗る daemon (`CCMSG_VERSION_OVERRIDE`) を起動して launch を受け付けさせ、新しい版のクライアントとして `ensureDaemon` を呼ぶ。修正前のコードでの結果:

```text
Expected: "the stopping daemon refused the hello"
Received: "connected to the daemon of pid 44176, version 0.0.0-old-for-test"
(fail) ... the client waits for the old daemon to exit and connects to a new one [6283.18ms]
```

`ensureDaemon` は約 6 秒の退去待ちの後、終了の処理中の旧 daemon (旧い版、同じ pid) と `hello` を交わして完了した。続けて launch を終わらせ旧 daemon が終了した後に、その接続で `peers` を送ると `connection closed before response` で失敗し、UDS への接続は拒否された (新しい daemon は起動していない)。帰結の 2 点を実測で確認した。

## 修正

対処の選択肢の 1 つ目で修正した ([DR-0002](../../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」)。

- daemon (`packages/daemon/src/server.ts`): 終了の処理を開始した後の `hello` を、新しいエラーの種類 `daemon_shutting_down` (`packages/protocol/src/index.ts` の `ErrorCode`) で拒否し、`daemon.log` に `hello from <user|sid> refused: the daemon is shutting down` を記録する。`ping` と、終了の処理の開始の前に `hello` を済ませた接続への応答は続ける
- クライアント (`packages/cli/src/client.ts` の `connectAndHello`): `ensureDaemon` の 3 か所の接続と `hello` をこの関数に集約した。拒否を受けた場合は接続を保持して daemon のプロセスの終了 (接続の切断) を待機し、接続 (応答が無ければ起動) をやり直す。待機の上限は最初の拒否から 120 秒 (`DAEMON_SHUTDOWN_WAIT_MS`。根拠は DR-0002 §4)。上限を超えた場合は、終了の処理中であること・`daemon.log` の場所・終了後の再実行・`ccmsg status` で pid を確認できることを示すエラーで終わる
- `PROTOCOL_VERSION` は上げない。hooks の bundle は `just build-hooks` の後も変わらない (`hello` を送るのは CLI・webui・`POST /op` の要求ごとの内部の `hello` で、module の中継プロセスは `module_hello` で名乗る)

版の組み合わせ: 修正前の daemon からの入れ替わりでは、従来どおり終了の処理中の旧 daemon と `hello` を交わしうる (拒否は修正を含む daemon のみが行う)。修正前のクライアントは修正後の daemon の拒否を受けると `ccmsg: hello handshake failed: the daemon is shutting down; run the command again once it has exited` で終わる (修正前のクライアントの `client.ts` に差し替えて実測)。

## 修正後の検証

- 追加したテスト: `packages/cli/test/daemon-handover-wait.test.ts` (入れ替わりの完走、待機の上限を超えた場合のエラー) と `packages/daemon/test/hello-during-shutdown.test.ts` (利用者とセッションの `hello` の拒否と記録、`ping` と終了の処理の前に `hello` を済ませた接続への応答)
- 負荷下 (`yes` 8 本、4 並列、1 回ごとに別プロセス) で各 50 回: すべて成功
- 変異の注入 (それぞれ追加したテストが失敗することを確認):
  - daemon の拒否を外す: 3 件が失敗 (旧 daemon への接続、上限のエラーが出ない、拒否されない)
  - クライアントが拒否を待機の理由として扱わない: 2 件が失敗 (`hello handshake failed`)
  - 接続の切断を待機しない: 2 件が失敗
  - 待機の上限を外す: 上限のテストが timeout で失敗
  - 版の入れ替えの後の接続のみ修正前の形に戻す: 入れ替わりのテストが失敗

## レビューの後の修正

- protocol の major が違う `hello` は major の判定 (`bad_request`) が先に応答し、終了の処理中でも拒否されず、major を上げる入れ替わりで待機が働かなかった。終了の処理中かを major の判定より先に判定する。major が違う旧 daemon の入れ替え (`ping` で版を読む) と終了の待機の両立をテストで固定した
- `POST /op` が要求ごとに内部で通す `hello` を拒否の対象から外した (1 要求 1 接続で、待機も後継の起動も行わない)。拒否は開いたままの接続 (`daemon.sock`、webui の WebSocket) の `hello` に限る
- webui は拒否を受けると接続の状態を `restarting` にし、以降の要求を送らずに切断を待ち、既存の再接続に任せる
- `ensureDaemon` は最初の拒否の時点で、呼び出し側が指定する出力先に待機の開始を 1 行で通知する。CLI のコマンドは標準エラー出力に書き、標準出力の JSON は変えない
- 上限を超えた場合のエラーの文言を断定しない形 (「may be waiting for ...」) にした
- `sid` の無いセッションの `hello` の拒否の記録を `hello from a session that named no sid refused: ...` にした
- 関連して起票した issue: [sidecar begin の打ち切り](../2026-12-09-sidecar-begin-timeout-during-handover.md)、[daemon stop / start の報告](../2026-12-09-daemon-stop-start-report-during-shutdown.md)
