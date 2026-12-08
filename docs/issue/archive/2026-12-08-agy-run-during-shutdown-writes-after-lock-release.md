---
title: "agy の run の処理中に daemon の終了の処理が始まると、旧 daemon が lock の解放の後に記録・配送を行い、起動したプロセスの stdin を閉じない"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# agy の run の処理中に daemon の終了の処理が始まると、旧 daemon が lock の解放の後に記録・配送を行い、起動したプロセスの stdin を閉じない

## 概要

`AgyConversations.run()` は、受付の時点でのみ終了の処理中か (`shuttingDown`) を確認する。`init` の待機 (最大 15 秒) や依頼の書き込みの途中で `shutdown()` が始まって完了しても、`run` はそのまま進み、会話の記録の保存・依頼の書き込み・応答の読み取りと配送を行う。これらは `shutdown()` の待機の対象ではないため、`server.ts` の lock の解放の後に起きうる。

`2026-12-08-agy-old-daemon-writes-after-successor-load.md` (archive) の修正は、プロセスの出力の読み取り・終了の記録・配送のうち `watchExit` と `dropGone` の経路を対象とし、`run` の経路は対象外とした。

## 実測 (同一プロセス内の 1 つのインスタンス)

`packages/daemon/test/agy.test.ts` に一時的なテストを追加して実行した (コミットしていない)。`FAKE_AGY_INIT_DELAY_MS=300` の fake の agy で新しい会話の `run` を開始し、fake が起動した直後 (`init` の前) に `shutdown()` を実行して完了させた。

```
28 log agy: started pid 96928 (1 live)
45 shutdown done
498 save process=true
499 save process=true
499 log agy_run: sid-1 fake-96928-1796730913291 seq 1 prompt 1 bytes, 0 ahead
499 run answered ok
700 delivered 1, alive true
700 log agy: fake-96928-1796730913291 seq 1 SUCCESS to sid-1: delivered
701 save process=true
30002 process gone
```

(単位は ms、テストの開始からの経過。`save` は `AgyDeps.recorded` の呼び出し、`process gone` はテストの timeout の後の afterEach の SIGKILL によるもの)

- `shutdown()` の完了の後に、同じインスタンスが会話の記録を 3 回保存し、応答を 1 件配送した
- 起動したプロセスの stdin は閉じられず、応答の後も 30 秒間プロセスが終了しなかった。`shutdown()` は、その時点の `conversations` の `c.live` の stdin のみを閉じる。`run` が `init` の後に `c.live` を設定するのは `shutdown()` の後になる
- レビューでも同じ条件で、完了後の 3 回の保存と 1 件の配送、stdin が閉じられていないことを実測している

## 帰結 (コードを読んだ範囲。上の実測以外は未確認)

- `init` の後に `start()` が開始した tail (`runNew` では会話の tail、`adoptRunDir` で作り直す tail を含む) は `shutdown()` の待機の対象外で、旧インスタンスが `result` の読み取り・配送・記録を続ける
- `write()` の途中の保存 (依頼の記録・書き込み完了の記録・会話の記録) も待機の対象外
- `runMore` では既存の会話の `conversation.json` を書くため、後継の daemon の同じ会話の記録を上書きしうる
- 受付の後に `serially` の待ちに入った `run` が終了の処理と重なると、`runMore` の `dropGone` が終了の処理中は何もしないため、前の daemon のプロセスが終了済みでも、`agy_shutting_down` ではなく `agy_conversation_busy` で拒否される
- 同じ区間の `status` は、`dropGone` が何もしないため、終了済みのプロセスを `process: "running"` と返す
- abort の SIGINT の送信からプロセスの終了までの間に終了の処理が始まると、旧インスタンスは終了を記録せず、後継の daemon は `aborting` を知らない。後継は未着手の依頼へ「応答せずに終わった (終了コード不明)」を配送し、abort の返答の文言 (未着手の依頼には「abort で処理されなかった」が届く) と一致しない (未実測)

`server.ts` の `shutdownDaemon` は、終了の処理の開始の時点で tool の待機 (8 秒) を超えている `run` (`toolNotices`) の完了のみを待機する。それ以外の処理中の `run` は待機しない。

## 対処の選択肢

DR-0066 §10 は終了側 daemon について「新規 `run` / `abort` を拒否し」「記録を書き終えてから daemon lock を解放する」と定める。受付済みの `run` の扱いは明記していない。

| 案 | 内容 | §10 との関係 | 評価 |
|---|---|---|---|
| A | 受付済みの `run` の完了 (受付または拒否の確定まで) を `shutdown()` が待機してから stdin を閉じ、lock を解放する | 「新規 `run` を拒否」と整合 (受付済みは新規ではない)。受付済みの依頼が失われない | lock の解放が最大で `init` の待機 (15 秒) と依頼の書き込みの分遅れる。待機の後に起動したプロセスの stdin も閉じる必要がある |
| B | 終了の処理の開始時に、受付済みでまだ依頼を書き込んでいない `run` を中断して拒否する (`agy_shutting_down`)。起動済みのプロセスは stdin を閉じる | 「新規 `run` を拒否」を受付済みの未書き込みの `run` まで広げる解釈。DR の補足が必要 | lock の解放は遅れない。呼び出し元には拒否が届く (tool の待機を超えた `run` は通知の経路で届ける必要がある)。依頼を書き込み済みの `run` は A と同じく完了を待機する |
| C | 現状のまま (旧インスタンスの `run` は lock の解放の後も進む) | 「記録を書き終えてから daemon lock を解放する」に反する | 記録の上書きと stdin の閉じ漏れが残る |

推し: A。DR の文面 (新規の拒否、記録の保存の後の lock の解放) を変えずに満たせる。`shutdownDaemon` は既に tool の待機を超えた `run` を待機しており、待機の範囲を受付済みの `run` 全体に広げる形になる。lock の解放の遅れ (最大 15 秒程度) が入れ替わりの頻度に対して許容できない場合は B を検討する。

## 修正 (案 A)

統括の判断で案 A を採用した。DR-0066 §10 の「新規 `run` / `abort` を拒否し」「記録を書き終えてから daemon lock を解放する」は変えず、受付済みの `run` の扱いを §10 に追記した。

- `AgyConversations.run()` は、終了の処理中かの確認を通過した `run` (受付済みの `run`) を、受付または拒否の確定まで `taking` に保持する
- `shutdown()` は、フラグの設定と tail の停止 (同期区間) の後に `taking` の完了を待機し、その後に全プロセスの stdin を閉じる。待機の間に `run` が起動したプロセスも `conversations` の `c.live` にあるため、同じ箇所で stdin を閉じる
- 待機の間の `run` が `adoptRunDir` で作り直す会話の tail は開始しない。終了の処理の開始の後に読み取りを新たに開始しない点は `runTrackedUnlessShuttingDown` と同じで、フラグも同じ `shuttingDown` を使う。出力の読み取り・配送・記録は後継の daemon が行う
- `taking` は `recording` と別に持つ。`recording` (開始済みの読み取り・記録・配送) は stdin を閉じた後に待機し、`taking` は stdin を閉じる前に待機する必要があるため (`run` が書き込むプロセスの stdin を先に閉じると、受付済みの依頼を書き込めない)。`recording` の待機の位置は変えていない
- `server.ts` の `shutdownDaemon` は、`daemon.agy.shutdown()` を `toolNotices` の待機の前 (launch の待機の後) で実行する。tool の待機を超えて `running` を返した `run` は、`agy.shutdown()` が `run` の完了を待機し、`toolNotices` の待機が結果の通知の送信を待機する。`run` 自体を 2 か所で待機しない。`agy.shutdown()` が `toolNotices` の待機の後にあると、終了の処理の開始の後に tool の待機を超えた `run` の通知は `toolNotices` の待機の対象にならず、lock の解放の前に送信を完了しない (変異の注入で確認した。下記)

## 帰結ごとの解消と残存

| 帰結 | 結果 | 根拠 |
|---|---|---|
| `init` の後に開始した tail (会話の tail、`adoptRunDir` で作り直す tail) が待機の対象外で、旧インスタンスが読み取り・配送・記録を続ける | 解消 | 終了の処理の開始の後は `adoptRunDir` が tail を開始しない。`run` の完了の後に stdin を閉じる。テストで固定した (`agy.test.ts` の §10 の 2 件が、`shutdown()` の完了の直後に `readingConversations()` が空であること、完了の後に保存・配送が無いこと、起動したプロセスが stdin の EOF で終了することを検証する) |
| `write()` の途中の保存 (依頼の記録・書き込み完了の記録・会話の記録) が待機の対象外 | 解消 | `shutdown()` が `run` の完了を待機してから lock の解放に進む。テストで固定した (同じ 2 件が、`shutdown()` の完了の時点で `run` の応答が確定し、依頼の記録が `written: "yes"` であることを検証する) |
| `runMore` が既存の会話の `conversation.json` を書き、後継の daemon の記録を上書きしうる | 解消 | 同上。`run` の記録の保存は lock の解放の前に完了する。テストで固定した (プロセスの無い既存の会話への `run` の 1 件) |
| 受付の後に `serially` の待ちに入った `run` が終了の処理と重なると、前の daemon のプロセスが終了済みでも `agy_conversation_busy` で拒否される | 解消 (レビューの後の修正) | 終了の処理中は `dropGone` が生存確認を行わないため、記録上のプロセスが残る会話への `run` を `agy_shutting_down` で拒否する。テストで固定した |
| 同じ区間の `status` が終了済みのプロセスを `process: "running"` と返す | 残る (仕様とした) | `status` は `run` ではなく待機の対象外。終了の処理の後の `status` が記録せず `running` を返すことは、既存のテスト「after its shutdown, a status asked of a daemon records nothing ...」が固定している。DR-0066 §10 に現状の扱いを記載した |
| abort の SIGINT の送信からプロセスの終了までの間に終了の処理が始まると、後継の daemon が `aborting` を知らず、未着手の依頼へ「応答せずに終わった」を配送する | 一部解消 (レビューの後の修正)、残りは別 issue | 同じ区間で同じ会話の `run` が順番待ちの場合、レビューの実測では `run` が `{"ok":true,"seq":2}` で受付され、終了済みのプロセスの stdin に書かれ、後継が「応答せずに終わった」を配送した。終了の処理中に終了済みのプロセスへの書き込みを `agy_shutting_down` で拒否するよう修正し、テストで固定した。`aborting` を記録しないことと、受付済みの abort が待機の対象外であることは `2026-12-08-agy-abort-during-shutdown.md` で扱う |

案 A により新たに生じるもの: lock の解放が受付済みの `run` の完了まで遅れる (上限は DR-0066 §10 に記載した)。

## 修正後の検証

- 追加したテスト: `agy.test.ts` の §10 に 2 件 (新しい会話の `run`、プロセスの無い既存の会話への `run`。どちらも `FAKE_AGY_INIT_DELAY_MS=300` の fake の起動のログを待機してから `shutdown()` を実行する)、`tool-wait.test.ts` に 1 件 (`FAKE_AGY_INIT_DELAY_MS=1500`、tool の待機 700 ms で、起動のログを待機してから `shutdownDaemon` を実行する)
- 修正前のコードでは、§10 の 2 件が `shutdown()` の完了の時点で `run` の応答が確定していないことで失敗した
- 変異の注入 (構成要素を外す):
  - `taking` の待機を削除する: §10 の 2 件が失敗した
  - stdin を閉じる処理を `taking` の待機の前に移す: §10 の 2 件が失敗した (起動したプロセスが終了せず timeout)
  - `adoptRunDir` で終了の処理中も tail を開始する: この時点の追加したテストは失敗しなかった (レビューの後に観測口を追加して固定した。下記)。旧インスタンスの tail が結果の行を読むのは fs.watch の通知または 200 ms 周期の読み取りの後で、テストが観測できる条件として待機できないため。テストの検証の前に一時的に 600 ms の待機を追加した場合は、§10 の 2 件が `shutdown()` の完了の後の保存と配送で失敗し、修正後のコードでは成功した (一時的な変更で、コミットしていない)
  - `server.ts` で `agy.shutdown()` を `toolNotices` の待機の後に戻す: `tool-wait.test.ts` の 1 件が 3 回とも失敗した (`shutdownDaemon` の完了の時点で通知の送信のログが無い)
- 負荷下 (`yes` 8 本 + 4 並列、1 回ごとに別プロセス) で、§10 の 2 件と `tool-wait.test.ts` の 1 件をそれぞれ 100 回実行し、失敗は 0 件。終了後の `pgrep -x yes` は 0 件

## レビューの後の修正

- テスト用の読み取り専用の観測口 `AgyConversations.readingConversations()` (記録・配送を伴う読み取り中の会話の agyid。`Tail.started` から導出する) を追加し、§10 の 2 件で `shutdown()` の完了の直後に空であることを検証する。同じ観測口で、`shutdown()` の呼び出しと同じターンで読み取りが停止すること (同期区間での tail の停止) も固定した
- 終了の処理中に、会話のプロセスが終了済みでその終了を記録しない場合の `run` を `agy_shutting_down` で拒否する。自身が起動したプロセスは `write()` が `live.gone` を確認し、前の daemon が起動したプロセスは `runMore` が終了の処理中に生存確認を行わない場合に拒否する。依頼は記録しない
- 新しいプロセスの記録の読み取り位置を `tail.consumed()` (行の途中を除く) にした。終了の処理中の `run` は 1 行も読まずに後継へ渡すため、`init` 用の読み取りが行の断片を読んでいた場合に後継の最初の行が欠けていた。fake に `FAKE_AGY_PARTIAL_AFTER_INIT` を追加してテストで固定した
- `shutdownDaemon` で `agy.shutdown()` が例外で終わった場合、ログに記録して以降の停止処理を続行する
- `tool-wait.test.ts` の追加テストで、`shutdownDaemon` の呼び出しの直前に `run` の受付も拒否も確定していないこと (前提) を検証する
- DR-0066 §10 の lock の解放の遅れに、上限を持たない要素 (先行する abort、順番待ちの `run` の件数、依頼の書き込み、通知の送信) を記載した
- 新しい issue: `2026-12-08-agy-abort-during-shutdown.md` (受付済みの abort と終了の処理の重なり)、`2026-12-08-daemon-handover-longer-than-client-wait.md` (daemon の入れ替わりの遅れがクライアントの退去待ちを超える場合)

### レビューの後の修正の検証

- 変異の注入 (構成要素を外す) で、それぞれ対応するテストが失敗した:
  - `adoptRunDir` で終了の処理中も tail を開始する: §10 の 2 件が `readingConversations()` の検証で失敗した
  - tail の停止を `taking` の待機の後に移す: 同じターンでの停止のテストが失敗した
  - `write()` の `live.gone` の確認を削除する: abort の後の `run` のテストが失敗した (`run` が seq 2 で受付された)
  - `runMore` の終了の処理中の拒否を削除する: 前の daemon のプロセスの会話への `run` のテストが失敗した (`agy_conversation_busy`)
  - 読み取り位置を `tail.offset` に戻す: 行の断片のテストが失敗した
  - `shutdownDaemon` の `agy.shutdown()` の例外の捕捉を削除する: `daemon-shutdown-release.test.ts` の追加の 1 件が失敗した
  - `agy.shutdown()` を `toolNotices` の待機の後に戻す、`taking` の待機を削除する: 対応するテストが失敗した
- 負荷下 (`yes` 8 本 + 4 並列、1 回ごとに別プロセス) で、`agy.test.ts` の追加・変更した 6 件 (同じ絞り込みで既存の 2 件も実行)、`tool-wait.test.ts` の 1 件、`daemon-shutdown-release.test.ts` の 1 件をそれぞれ 100 回実行し、失敗は 0 件。終了後の `pgrep -x yes` は 0 件
