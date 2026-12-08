---
title: "agy の run の処理中に daemon の終了の処理が始まると、旧 daemon が lock の解放の後に記録・配送を行い、起動したプロセスの stdin を閉じない"
status: open
category: bug
created: 2026-12-08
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

実装はしていない。
