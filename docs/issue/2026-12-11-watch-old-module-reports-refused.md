---
title: protocol 2.46 の daemon は、2.45 以前の module が実行している watch の登録の報告を断り、その登録は status と abort から外れる
status: open
category: bug
created: 2026-12-11
---

# protocol 2.46 の daemon は、2.45 以前の module が実行している watch の登録の報告を断り、その登録は status と abort から外れる

## 現象 (worker が schema を当てて実測、2026-12-11)

`watch` の `message.match` / `buffer` を入れた版 (protocol 2.46) の daemon は、古い形 (`message.notify` 等) の登録の写しを読めない。daemon を 2.46 に上げた時点で 2.45 以前の module が実行していた登録は、次のようになる。

- `watch_report` が丸ごと断られ、daemon の写しに戻らない。`status` と Web UI に出ず、`abort` も Web UI の停止も届かない
- 実行と通知は、そのプロセスが終わるまで続く
- 終わりだけの報告は通る

古い module に新しい形の写しを渡す経路は、版の判定 (`WATCH_MODULE_PROTOCOL`) で塞いである。逆向き (古い module が古い形を報告する) は、古い module の振る舞いを変えられないので版の判定では塞げない。

## 影響

版の境目で古い module のセッションに watch の登録があった時だけ起きる。そのセッションを再起動すれば解消する (`owner: "session_proc"` の登録は消え、`"session_id"` / `"cwd"` の保存された古い形の登録は daemon の起動時に読めない項目として除かれる)。

## 次に行うこと

- 2.45 以前の module のセッションが無くなったら、この issue を閉じる (直す対象は残らない)
- それまでに起きた場合の案内 (セッションの再起動) を、必要なら daemon.log か Web UI で出すかを決める
