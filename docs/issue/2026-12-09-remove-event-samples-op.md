---
title: 古い版の module のための op event_samples の受け口を、古い版のセッションが居なくなったことを確認してから削除する
status: open
category: task
created: 2026-12-09
origin: "DR-0070 の保存の主体の変更 (kawaz 2026-12-09)"
---

# 古い版の module のための op event_samples の受け口を、古い版のセッションが居なくなったことを確認してから削除する

## 概要

[DR-0070](../decisions/DR-0070-mods-event-samples.md) §5 により、hooks module はイベントの見本を自ら `<stateDir>/sessions/<sid>.event-samples/` に保存し、op `event_samples` を送らなくなった。daemon には、それより前の版の module を動かすセッションのために、op `event_samples` の受け口 (§6) が残っている。古い版の module のセッションが居なくなったことを確認してから、受け口を削除する。

旧い形式のファイル (`<sid>.event-samples.json`) の新しい形式への移行は、daemon が起動の後に行う (§6)。この issue の対象は受け口の削除のみ。

## 背景

- kawaz (2026-12-09): 受け口は古い版の module のセッションが残っている間は残し、数日後にプロセスが入れ替わったことを確認してから削除する
- 古い版の module は、見本を `$TMPDIR/ccmsg-event-samples-<sid>.json` に書き、op `event_samples` でそのパスを daemon に通知する。受け口を削除すると、その module のセッションの見本は保存されなくなる (op は未知の op として拒否され、module は debug log に記録して続行する)

## 古い版の module のセッションが居ないことの確認

op `event_samples` を送る module は、DR-0070 §5 を含む版 (CHANGELOG の該当の版) より前の plugin から読み込まれた module である。次のいずれでも確認できる。

- 中継プロセス: `ps -axo command | grep 'sidecar pipe'` の各行のパス (`plugins/cache/ccmsg-v1/ccmsg-v1/<版>/bin/...`) に、該当の版より前の版が無いこと。`--plugin-dir` で起動したセッションはパスに版を含まないため、作業コピーの更新の時期で判断する
- protocol の版: module の名乗り (`module_hello`) は protocol の版を運び、DR-0070 §5 を含む版の module は 2.39 以上を名乗る。webui で ccmsg の版が黄色 (`△ ... (protocol 2.38)` 等) で表示されるセッションが無いこと。ただし `PeerInfo.protocol` は同じ sid の最後に受理した hello の版であり、`ccmsg sidecar begin` 等の CLI の hello でも上書きされるため、中継プロセスの確認と併用する
- daemon.log: 受け口が受理した op は `event_samples: session_id=<sid> taken from an older module` として記録される (拒否した op は `... not taken`)。古い版の module は 1 時間ごとと `session.end` に送るため、最後の受信からの日数 (`grep -h 'taken from an older module' daemon.log.1 daemon.log | tail -1` の日時から数える。daemon.log は大きくなると `daemon.log.1` に移されるため両方を見る) が数日以上あれば、古い版の module のセッションは居ないとみなせる

## 受け入れ条件

- [ ] 古い版の module のセッションが存在しないことを上の手順で確認する (確認した日時と結果をこの issue に追記する)
- [ ] daemon から op `event_samples` の受け口を削除する: `packages/daemon/src/server.ts` の `event_samples` の case と op の一覧、`packages/daemon/src/event-samples.ts` の `takeEventSamples`、`DaemonHost.eventSamplesQueue` (旧い形式の移行が使い続ける場合は残す)
- [ ] protocol から `EventSamplesRequestSchema`・`EventSamplesResponseSchema` と request / response の対応を削除し、`PROTOCOL_VERSION` の minor を上げる (op の削除、DR-0002 §4)
- [ ] 関連するテスト (`packages/daemon/test/event-samples.test.ts` の op の節、`packages/protocol/test/request.test.ts`・`response.test.ts` の `event_samples`) を削除する
- [ ] DR-0070 §6 と Status を更新し、削除した版と「それより前の版の module のセッションは見本が保存されないため再起動が必要」の旨を DR-0070 と CHANGELOG に記載する (DR-0002 §4 の意図的な互換切断の記録)
- [ ] 旧い形式の移行 (§6) を残すかを判断する: 受け口の削除の時点で旧い形式のファイルが state dir に無いことを確認できれば、移行の処理も削除してよい (古い版の daemon は動いておらず、旧い形式のファイルを書く者が居ないため)
