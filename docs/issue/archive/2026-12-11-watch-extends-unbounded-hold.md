---
title: watch の extends.before / after を大きくすると、子プロセスと module が保持する message の数に上限が無い
status: discarded
category: design
created: 2026-12-11
close_reason: discarded
close_ref: kawaz 2026-12-12 不要
---

# watch の extends.before / after を大きくすると、子プロセスと module が保持する message の数に上限が無い

## 現象 (レビューの指摘、2026-12-11)

tool `watch` の `message.match.extends` の `before` と `after` は 0 以上の整数で、上限が無い (DR-0077 §1)。

- `before` を大きくすると、子プロセスは同じ実行の中の直前の message を最大 `before` 個、本文ごと保持する
- `after` を大きくし、`buffer.debounce.wait` を長くし、`max_wait` を省くと、出力が途切れない間、1 つの通知に message が足され続け、module がそれを全部保持する。`buffer.queue` が数えるのは通知の数で、1 つの通知の中の message の数には効かない
- 1 つの message の判定は先頭 5 MiB (DR-0077 W23) だが、保持する数には効かない

通知の本文は全部が会話に入るので、大きな通知はメモリに加えてコンテキストも消費する。

## 決めること (kawaz の裁定が要る)

- `before` / `after` に上限を設けるか (登録の時点で断る)
- 1 つの通知の大きさ (message の数かバイト数) に上限を設け、超えたら打ち切って送るか
- どちらも設けず、tool の説明で注意するだけにするか
