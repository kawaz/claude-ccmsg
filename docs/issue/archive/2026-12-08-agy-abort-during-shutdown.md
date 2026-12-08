---
title: "agy の受付済みの abort と daemon の終了の処理が重なった場合の扱い (aborting の記録、shutdown の待機、DR-0066 §10)"
status: resolved
category: design
created: 2026-12-08
close_reason: implemented
---

# agy の受付済みの abort と daemon の終了の処理が重なった場合の扱い (aborting の記録、shutdown の待機、DR-0066 §10)

## 概要

`AgyConversations.abort()` は、受付の時点でのみ終了の処理中か (`shuttingDown`) を確認する。受付済みの abort は会話の順番 (`serially`) で SIGINT を送り、プロセスの終了を最大 `AGY_ABORT_WAIT_MS` (5 秒) 待機する。この abort は `shutdown()` の待機の対象ではなく、abort 中であること (`aborting`) は会話の記録に保存しない。DR-0066 §10 は受付済みの abort の扱いを定めていない。

受付済みの `run` の扱いは `archive/2026-12-08-agy-run-during-shutdown-writes-after-lock-release.md` で決めた (完了を待機し、終了済みのプロセスへの `run` は `agy_shutting_down` で拒否する)。

## 現状 (コードで確認した範囲)

- abort の SIGINT の送信からプロセスの終了までの間に終了の処理が始まると、旧 daemon は終了を記録しない (`watchExit` は終了の処理中は何もしない)。後継の daemon は `aborting` を知らないため、未着手の依頼へ「応答せずに終わった (終了コード不明)」を配送する。abort の返答は、未着手の依頼に「abort で処理されなかった」が届くと案内しており、一致しない (未実測)
- 受付済みの abort は `shutdown()` の待機の対象外のため、`shutdown()` の完了 (daemon lock の解放) の後に、旧 daemon が `ps` による照合を経て SIGINT を送りうる (未実測)。その時点でプロセスは後継の daemon が読み継いでいる
- 同じ会話で abort の後に順番待ちの `run` は、`shutdown()` が `run` を待機するため、間接的に abort の完了まで待機される。会話に順番待ちの `run` が無い abort は待機されない

## 決めるべき点

1. 受付済みの abort を `shutdown()` が待機するか
2. abort 中であることを記録に保存し、後継の daemon が「abort で処理されなかった」を配送できるようにするか (会話の記録の項目の追加になる)
3. DR-0066 §10 に受付済みの abort の扱いを追記する内容

## 選択肢

| 案 | 内容 | 評価 |
|---|---|---|
| A | 受付済みの abort を `run` と同じく `shutdown()` が完了まで待機する。SIGINT の送信の前に `aborting` を会話の記録に保存し、後継の daemon は記録にある `aborting` で未着手の依頼の終了の種類を決める | 受付済みの abort の返答と後継の配送が一致する。lock の解放が abort 1 件あたり `ps` (最大 5 秒) と `AGY_ABORT_WAIT_MS` (5 秒) 遅れうる。記録の項目と起動側 daemon の読み取りの変更が必要 |
| B | 終了の処理の開始の時点で SIGINT を未送信の abort は中断して `agy_shutting_down` で拒否し、送信済みの abort は待機する。`aborting` の保存は A と同じ | 拒否された abort は後継の daemon への再実行で扱える。送信済みかの区別を状態として持つ必要がある |
| C | 現状のまま。DR §10 に「受付済みの abort は待機せず、後継の daemon は abort を知らない」と記載する | 変更が無い。lock の解放の後の SIGINT と配送の文言の不一致が残る |

推し: A。受付済みの `run` と同じ扱いにでき、DR §10 の「記録を書き終えてから daemon lock を解放する」を abort にも適用できる。遅れは上限を持つ (1 件あたり約 10 秒)。

## 確認の手順

- ターン中の会話に abort を実行し、同じターンで `shutdown()` を実行する (`agy.test.ts` の §10 の abort のテストの組み立てを流用する)。`shutdown()` の完了と SIGINT の送信の順序、後継の daemon が配送する未着手の依頼の文言を観測する

## 修正 (案 A)

統括の判断で案 A を採用した。

- 受付済みの abort を、受付済みの `run` と同じ集合 `taking` で保持する。`taking` の要素を完了の通知のみの `Promise<void>` にし、`run` と `abort` の両方が `untilAnswered()` を経由して登録・削除する。`shutdown()` の `taking` の待機は変えていない (stdin を閉じる前に、受付済みの `run` と `abort` の返答の確定を待機する)
- `aborting` を会話の記録の `process` の項目にした (`ProcessRecordSchema` の `aborting: v.optional(v.literal(true))`)。メモリ上の `Conversation.aborting` は削除し、記録の値のみを使う。プロセスの記録の一部のため、新しいプロセスの記録には無く、終了の記録 (`process` の削除) と同時に削除される。項目の無い記録は従来どおり読める (optional。既存のテストが手書きの項目の無い記録を読んでいる)
- abort は SIGINT の送信の前に `aborting` を付けて会話の記録を保存する。`ended()` は記録の `process.aborting` で未着手の依頼の終了の種類 (`aborted_unstarted` / `no_response`) を決める。後継の daemon は `load()` の生存確認 (`followSurvivor`) と周期の確認 (`dropGone`) で同じ `ended()` を使うため、記録の `aborting` を読んで「abort で処理されなかった」を配送する
- シグナルを送信しなかった abort は、先行する abort が `aborting` を付けていた場合はそのまま残す (付けていなかった場合のみ削除する)。従来は無条件に削除していたため、先行する abort の SIGINT が送信済みでも、後の abort の送信の失敗で「応答せずに終わった」になっていた
- 終了の処理中に順番が来た abort のうち、終了側 daemon がプロセスの終了を記録しない会話 (自身が起動したプロセスが終了の処理の開始の後に終了した場合、前 daemon が起動したプロセスが記録に残る場合) への abort は、`run` と同じく `agy_shutting_down` で拒否し、SIGINT を送信しない。前者は送信の対象が無く、従来のままでは「中断の信号を送っていない。ターンは止めていない」と事実と異なる返答になる。後者は終了の処理中は出力を読まないため、送信しても停止を確認できず、`AGY_ABORT_WAIT_MS` の待機の後に必ず `unconfirmed` になる
- `taking` と `recording` の関係は変えていない。`recording` (開始済みの読み取り・記録・配送) は stdin を閉じた後に待機する。abort の SIGINT で終了したプロセスの終了の処理 (`watchExit`) は、終了の処理の開始の後は `runTrackedUnlessShuttingDown` により実行しない (後継の daemon が記録する)
- DR-0066 §4 (会話レコードの `process` に `aborting`)、§9 (`aborting` の保存)、§10 (受付済みの abort の待機・拒否の条件・lock の解放の遅れ、起動側 daemon の終了済みの場合の配送の文言) を更新した。lock の解放の遅れは、abort 1 件あたり `ps` (1 回あたり最大 5 秒) と `AGY_ABORT_WAIT_MS` (5 秒) の上限を持ち、同じ会話の順番待ちの `run` と `abort` の件数は上限を持たない要素として記載した

## 修正後の検証

- 追加したテスト (`packages/daemon/test/agy.test.ts`):
  - §9: 先行する abort の SIGINT が送信済み (遅れて到達) で、後の abort の送信が失敗した場合に、記録の `aborting` が残り、未着手の依頼に「abort で処理されなかった」が届く
  - §10: ターン中の会話への abort と同じターンの `shutdown()`。`shutdown()` の完了の時点で abort の返答が確定していること、SIGINT の送信が `shutdown()` の完了の前であること、SIGINT の送信の時点で記録に `aborting` があること、旧 daemon が配送しないこと、後継の daemon が seq 1 に `interrupted`、seq 2 に「abort で処理されなかった」を配送すること
  - §10: 同じターンの 2 件の abort と `shutdown()`。後の abort (プロセスが終了の処理の開始の後に終了済み) が `agy_shutting_down` で拒否され、後継の daemon が seq 2 に「abort で処理されなかった」を配送すること
  - §10: 前 daemon が起動したプロセスの会話への abort と同じターンの `shutdown()`。`agy_shutting_down` で拒否され、SIGINT を送信せず、ターンが続いて次の daemon が応答を配送すること
- 修正前のコードでは 4 件とも失敗した: 返答の未確定 (`answeredAtShutdownEnd: false`)、順序 (`["shutdown ended", "signal"]`)、送信の時点の記録に `aborting` が無いこと、後継の配送が「応答せずに終わった」、後の abort が `unconfirmed`、前 daemon のプロセスへの SIGINT の送信 (seq 1 が `interrupted`)
- 変異の注入 (構成要素を外す) で、それぞれ対応するテストが失敗した:
  - abort を `taking` に登録しない: §10 の同じターンのテストが失敗した (返答の未確定、`["shutdown ended", "signal"]`)
  - `aborting` を保存しない (メモリのみ更新する): §9 のテストと §10 の同じターンのテストが失敗した
  - `aborting` の保存を SIGINT の送信の後に移す: §10 の同じターンのテストが失敗した (送信の時点の記録に無い)
  - `ended()` で記録の `aborting` を読まない: 追加した 4 件の絞り込みでは 3 件、`agy.test.ts` の全件の実行では既存のテストを含む 6 件が失敗した (レビューの実測)
  - 終了済みの自プロセスへの abort の拒否を外す: 2 件の abort のテストが失敗した (`unconfirmed`)
  - 前 daemon のプロセスへの abort の拒否を外す: 前 daemon のプロセスのテストが失敗した
  - 送信しなかった abort が先行する abort の `aborting` を削除する: §9 のテストが失敗した
- 負荷下 (`yes` 8 本 + 4 並列、1 回ごとに別プロセス) で、追加した 4 件を同じ絞り込みで 100 回実行し、失敗は 0 件。終了後の `pgrep -x yes` は 0 件

## レビューの後の修正

- `aborting` を付ける保存に失敗した場合 (会話のディレクトリが書込不可で rename が EACCES になる等)、メモリ上の印を保存の前の状態に戻し、SIGINT を送信せず `unconfirmed` (「会話の記録を保存できなかった」) を返す。修正前は印がメモリにのみ残り、次の abort が保存を省略して、ディスクに印が無いまま SIGINT を送っていた。印を外す保存に失敗した場合は、ディスクと同じく印を残し、daemon.log に記録する
- 終了の処理中の abort の拒否の判定を、`runMore()` と同じく自プロセスの終了の記録の待機 (`live.recorded`) の後に移した。終了の処理の開始の前に終了し、終了を記録している最中の会話は、記録の完了の後に `no_turn` になる (修正前は `agy_shutting_down` で拒否していた)
- テスト用の観測口 `AgyConversations.unansweredCount()` (返答が未確定の受付済みの `run` と `abort` の件数、`taking` の大きさ) を追加した
- DR-0066 §4 の `aborting` の説明を「SIGINT を送信する、または送信したプロセスに付ける」とし (保存から送信までの間に daemon が落ちた場合を含む)、§9 に保存の失敗の扱いを追記した。§10 の冒頭を「終了の処理自体は」シグナルを送らない、と限定し受付済みの abort を例外として参照した。§10 に、終了を記録している最中の会話の扱いと、終了の処理中に順番が来た abort のターン中の判定が読み取りの停止の時点の記録の値で行われること (待機中の自プロセスへ SIGINT を送りうるが、直後に stdin を閉じられて終了するため実害が無いこと) を追記した

### レビューの後の修正の検証

- 追加したテスト (`agy.test.ts`):
  - §9: 送信しなかった abort が自分の付けた印を外し、ディスクの記録に `aborting` が無く、SIGINT 以外 (SIGTERM) で終了したプロセスの未完の依頼が seq 1・seq 2 とも「応答せずに終わった」になる
  - §9: 会話のディレクトリを書込不可 (0500) にして abort を実行すると、SIGINT を送信せず「中断の信号を送っていない」を返し、書込可に戻した後の abort が送信の前に印を保存する (送信の時点のディスクの記録が `aborting: true`)、seq 2 に「abort で処理されなかった」が届く
  - §9: `interrupt` を保留した間に `unansweredCount()` が 1 (受付の直後と保留中)、返答の後に 0
  - §10: 終了の処理の開始の前に終了し、終了の配送を保留して記録している最中の会話への abort と同じターンの `shutdown()`。abort は記録の完了の後に `no_turn` を返す
  - §10: 前 daemon が起動したプロセスへの abort で、`interrupt` の中で `shutdown()` を開始し読み取りの完了を待機してから SIGINT を送る。abort は `unconfirmed` (「中断の信号 (SIGINT) は送ったが」) を返し、2 番目の daemon は配送せず、次の daemon が seq 1 に `interrupted`、seq 2 に「abort で処理されなかった」を配送する
- 変更したテスト: 前 daemon のプロセスの会話への abort の拒否のテストで、ターンを 1000 ms にし、2 番目の daemon の `shutdown()` の完了の時点の配送が 0 件、全体の配送が 1 件 (次の daemon による) であることを確認する
- 変異の注入 (構成要素を外す、`agy.test.ts` の全件を実行) で、それぞれ対応するテストが失敗した:
  - abort を `taking` に登録しない: 2 件 (観測口のテスト、§10 の同じターンのテスト)
  - `aborting` を保存しない (メモリのみ更新する): 4 件
  - `aborting` の保存を SIGINT の送信の後に移す: 2 件 (保存の失敗のテスト、§10 の同じターンのテスト)
  - `ended()` で記録の `aborting` を読まない: 8 件 (既存のテストを含む)
  - 終了済みの自プロセスへの abort の拒否を外す: 1 件 (2 件の abort のテスト)
  - 前 daemon のプロセスへの abort の拒否を外す: 1 件
  - 送信しなかった abort が先行する abort の印も外す: 1 件
  - 送信しなかった abort が自分の付けた印を外さない: 1 件 (SIGTERM のテスト)
  - 保存の失敗でメモリの印を戻さない: 1 件 (保存の失敗のテスト)
  - 保存の失敗でも SIGINT を送る: 1 件 (保存の失敗のテスト)
  - 拒否の判定を終了の記録の待機の前に戻す: 1 件 (記録している最中の会話のテスト)
- 負荷下 (`yes` 8 本 + 4 並列、1 回ごとに別プロセス) で、abort の追加・変更したテスト 9 件を同じ絞り込みで 100 回実行し、失敗は 0 件。終了後の `pgrep -x yes` は 0 件
