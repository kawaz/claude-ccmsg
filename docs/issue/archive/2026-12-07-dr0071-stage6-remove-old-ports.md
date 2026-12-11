---
title: DR-0071 段 6 — 古い版の module のための口を、古い版のセッションが居なくなったのを確かめてから消す
status: resolved
category: task
created: 2026-12-07
origin: 自リポ TODO (DR-0071 段 5 の後)
close_reason: implemented
---

# DR-0071 段 6 — 古い版の module のための口を、古い版のセッションが居なくなったのを確かめてから消す

## 概要

[DR-0071](../../decisions/DR-0071-module-pipe-connection.md) 段 1〜5 (v0.476.0〜v0.480.0) で、hooks module と daemon の通信はすべて中継プロセス接続へ移行完了した。現在 daemon には旧版 module 向けの互換口 (`http.sock` の `POST /op`、sidecar 受け口、名乗り時の `takes_requests` 分岐) が残っている。旧版 module を動かすセッションがいなくなったことを確認してから、これらの口を削除する。

## 背景

- kawaz (2026-12-07): 「いなくなったのを確認したら消すで良いんじゃね。別に急がんし。数日後に再確認してその時で良いだろ」
- 2026-12-07 時点で、v0.459〜v0.474 の sidecar (`plugins/cache/ccmsg-v1/ccmsg-v1/<版>/... sidecar --sid`) が personal と emrd の config dir を合わせて約 20 プロセス稼働していた。

- 2026-12-09 の再確認: 旧版の sidecar (`sidecar --sid`) のプロセスは 19 (v0.459.0 が 5、v0.470.0 が 2、v0.473.0 が 1、v0.474.0 が 11)。条件を満たしていないため削除しない
- 2026-12-10 の再確認: 旧版の sidecar のプロセスは 16 (v0.459.0 が 5、v0.470.0 が 2、v0.473.0 が 1、v0.474.0 が 8)。条件を満たしていないため削除しない。次の再確認は 2026-12-14
- kawaz (2026-12-11): 「もう進めて良い」。古い版のセッションが居なくなったことの確認を省いて削除する。その時点で残っていた古い版の module のセッションは再起動が必要

## 結果

- daemon の `http.sock` の `POST /op` (`op-http.ts`・`http1.ts`)、`sidecar_hello` とサイドカー socket への書き込み、run とプロセスの推定の対応付け、名乗りの `takes_requests` を削除した (v0.517.0、protocol 2.43)。DR-0071 を実装済みにし、DR-0046 を一部 Superseded にした
- v0.478.0 以前の plugin の module のセッションには daemon からの依頼 (web UI からの入力等) が届かず、v0.477.0 以前の module は module からの依頼 (tool の `send` 等) も daemon に届かない。再起動で今の版の module になる
- 古い版の sidecar は `sidecar_hello` を断られると 5 秒ごとに接続し直して名乗り直す (v0.478.0 の `packages/cli/src/sidecar.ts` の `keepNamed`)。sidecar の残っているセッションを再起動するまで、daemon.log に断った名乗りの行が続く (未検証: コードからの推定)

## 受け入れ条件

- [x] 旧版 module のセッションが存在しないことを確認する (kawaz 2026-12-11 の指示で省いた)
- [x] daemon から旧互換口を削除し、DR-0071 を実装済みへ更新する (削除バージョンと、それ以前の module セッションは再起動が必要になる旨を DR と CHANGELOG に記載)
