---
title: DR-0071 段 6 — 古い版の module のための口を、古い版のセッションが居なくなったのを確かめてから消す
status: open
category: task
created: 2026-12-07
origin: 自リポ TODO (DR-0071 段 5 の後)
---

# DR-0071 段 6 — 古い版の module のための口を、古い版のセッションが居なくなったのを確かめてから消す

## 概要

[DR-0071](../decisions/DR-0071-module-pipe-connection.md) 段 1〜5 (v0.476.0〜v0.480.0) で、hooks module と daemon の通信はすべて中継プロセス接続へ移行完了した。現在 daemon には旧版 module 向けの互換口 (`http.sock` の `POST /op`、sidecar 受け口、名乗り時の `takes_requests` 分岐) が残っている。旧版 module を動かすセッションがいなくなったことを確認してから、これらの口を削除する。

## 背景

- kawaz (2026-12-07): 「いなくなったのを確認したら消すで良いんじゃね。別に急がんし。数日後に再確認してその時で良いだろ」
- 2026-12-07 時点で、v0.459〜v0.474 の sidecar (`plugins/cache/ccmsg-v1/ccmsg-v1/<版>/... sidecar --sid`) が personal と emrd の config dir を合わせて約 20 プロセス稼働していた。

- 2026-12-09 の再確認: 旧版の sidecar (`sidecar --sid`) のプロセスは 19 (v0.459.0 が 5、v0.470.0 が 2、v0.473.0 が 1、v0.474.0 が 11)。条件を満たしていないため削除しない

## 受け入れ条件

- [ ] 旧版 module のセッションが存在しないことを確認する (確認手順は DR-0071 Q10。少なくとも sidecar プロセス数および sidecar 経由で名乗っている run 数が 0)
- [ ] daemon から旧互換口を削除し、DR-0071 を実装済みへ更新する (削除バージョンと、それ以前の module セッションは再起動が必要になる旨を DR と CHANGELOG に記載)
