---
title: "ccmsg daemon stop は退去待ちを打ち切った後も stopped: true を出力し、ccmsg daemon start は終了の処理中の daemon を running・started: false と報告する"
status: resolved
category: bug
created: 2026-12-09
close_reason: implemented
---

# ccmsg daemon stop は退去待ちを打ち切った後も stopped: true を出力し、ccmsg daemon start は終了の処理中の daemon を running・started: false と報告する

## 概要

daemon の終了の処理は、受付済みの launch や agy の `run` の待機で、クライアントの退去待ち (`waitDaemonGone`、約 6 秒) より長くなりうる ([DR-0002](../../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」)。この場合の `ccmsg daemon stop` と `ccmsg daemon start` の出力が実態と一致しない (`packages/cli/src/index.ts` のコードで確認、未実測)。

- **`ccmsg daemon stop`** (`runDaemonStop`): `shutdown` を送り、`waitDaemonGone` の後に `{ ok: true, stopped: true }` を出力する。`waitDaemonGone` は打ち切った場合も結果を返さないため、daemon が終了の処理中で UDS に接続できる場合も `stopped: true` になる
- **`ccmsg daemon start`** (`runDaemonStart`): `connectIfRunning` で接続できると、`ping` の結果を `running: true`・`started: false` として出力する。`ping` は終了の処理中も応答するため、まもなく終了する daemon を稼働中と報告し、後継を起動しない

## 未確認

- 実機で終了の処理が退去待ちを超えた場合の各コマンドの出力
- `ccmsg status` の出力 (`ping` による。終了の処理中かを含まない)

## 対処の選択肢 (未検討)

- `stop`: 退去待ちの打ち切りを結果として返し、終了の処理中であることと次の行動を出力する
- `start`: 稼働中の daemon が終了の処理中かを判定し (`hello` の拒否など)、終了を待機してから起動する

## 再現の結果

受付済みの launch の待機で終了の処理を長引かせ (launch コマンドが FIFO の読み取りで止まり、テストが書き込むまで終わらない)、CLI を別プロセスで実行した (`packages/cli/test/daemon-handover-wait.test.ts` の `daemon stop and daemon start against a daemon whose shutdown outlasts the client's wait`)。修正前のコードでの結果:

```text
- "ccmsg: the daemon is shutting down; waiting up to 120 s for it to exit (see <state dir>/daemon.log)
+ "exited 0 without a line on standard error, printing {"ok":true,"stopped":true}
(fail) ... daemon stop waits for the daemon to exit and says stopped only then [6384.00ms]
+ "exited 0 without a line on standard error, printi... (981 bytes truncated) ...","started":false}
(fail) ... daemon start waits for a daemon shutting down and starts the next one [209.79ms]
```

- `daemon stop` は約 6 秒の退去待ちの後、daemon が終了の処理中 (launch の完了を待機中) のまま `{"ok":true,"stopped":true}` を出力して終了コード 0 で終わった
- `daemon start` は終了の処理中の daemon の `ping` の結果を `running: true`・`started: false` として即座に出力し、後継を起動しなかった

概要の 2 点を実測で確認した。

## 修正

対処の選択肢の 2 点で修正した ([DR-0002](../../decisions/DR-0002-daemon-supervision.md) §4 の「終了の処理中の `hello` の拒否と待機」に `ccmsg daemon stop` と `ccmsg daemon start` の項を追記)。

- `daemon stop` (`packages/cli/src/client.ts` の `stopRunningDaemon`): 退去待ち (`waitDaemonGone`、退去を確認できたかを返すように変更) を打ち切った場合は `hello` を送り、`daemon_shutting_down` の拒否を受けたら `ensureDaemon` と同じく接続を保持して終了を待機する (待機の開始を標準エラー出力に 1 行で通知し、上限は最初の拒否から 120 秒)。`stopped: true` は UDS への接続の失敗か、終了の処理中でない daemon の `hello` の受理を確認した場合のみ出力する。上限を超えた場合は `{"ok":false,"stopped":false,"error":{"code":"daemon_shutting_down","msg":...}}` を標準エラー出力に書き、終了コード 1 で終わる (`msg` は終了の処理中であること・待機の上限・`daemon.log` の場所・`daemon stop` の再実行で待機を継続できること・終了しない場合に `ccmsg status` で pid を確認できること)
- `daemon start` (`packages/cli/src/index.ts` の `runDaemonStart`): 接続できた daemon に `hello` を送り、`daemon_shutting_down` で拒否された場合 (応答の前に接続が切断された場合も同じ) は `ensureDaemon` で終了を待機して後継に接続し (応答が無ければ起動する)、`started: true` を出力する。終了の処理中であることを返して終わる案は採らなかった。`daemon start` は ensure-daemon を通るコマンド (DR-0002 §2) で、要求は「daemon が稼働している状態にする」ことであるため
- `ccmsg --help-full` の `daemon start` と `daemon stop` の説明を合わせた。CLI に completion の定義は無い

`ccmsg status` は従来どおり `ping` の結果を出力し、終了の処理中かを含まない (本 issue の修正の対象外)。

## 修正後の検証

- 追加したテスト (`packages/cli/test/daemon-handover-wait.test.ts`): `daemon stop` の待機の通知と終了の後の `stopped: true`、待機の上限を超えた場合の `stopRunningDaemon` の結果 (上限を 300 ms にして関数を直接呼ぶ)、`daemon start` の待機の通知と後継の起動 (`started: true`、別の pid)
- 変異の注入 (それぞれ追加したテストが失敗することを確認):
  - `stopRunningDaemon` が退去待ちの打ち切りの後に待機しない: 2 件が失敗
  - 待機の上限を超えた場合に `stopped: true` を返す: 上限のテストが失敗
  - `daemon start` が `hello` の拒否を判定しない: `daemon start` のテストが失敗
  - `daemon stop` が待機の開始を通知しない: 2 件が失敗
  - `hello` の拒否を退去として扱う: 2 件が失敗
- 一時的なテストで、launch を終わらせないまま CLI の `daemon stop` を実行した: daemon は launch の待機の上限 (launch コマンドの終了を含め約 50 秒) で launch を終わらせて終了し、`daemon stop` は待機の通知の後、49.7 秒で `{"ok":true,"stopped":true}` を出力して終了コード 0 で終わった (この時点で daemon のプロセスは終了コード 0 で終了済み)
- 未検証: CLI としての上限超過の出力。launch の待機だけでは終了の処理が 120 秒を超えないため、テストは上限を 300 ms にした `stopRunningDaemon` の結果を確認する (CLI は結果を `output` に渡すのみ)
