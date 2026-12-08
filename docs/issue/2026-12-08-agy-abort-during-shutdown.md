---
title: "agy の受付済みの abort と daemon の終了の処理が重なった場合の扱い (aborting の記録、shutdown の待機、DR-0066 §10)"
status: open
category: design
created: 2026-12-08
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
