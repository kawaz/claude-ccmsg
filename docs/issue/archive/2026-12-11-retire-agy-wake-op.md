---
title: 古い版の module のための op agy_wake の受け口を、古い版のセッションが居なくなったことを確認してから op の改名の扱いにする
status: resolved
category: task
created: 2026-12-11
origin: "DR-0077 段 3 (op agy_wake を conversation_wake に改名)"
close_reason: implemented
---

# 古い版の module のための op agy_wake の受け口を、古い版のセッションが居なくなったことを確認してから op の改名の扱いにする

## 概要

[DR-0077](../../decisions/DR-0077-watch-tool.md) 段 3 で、本体の会話の起床の op を `agy_wake` から `conversation_wake` に改めた (watch の通知の起床でも使うため)。daemon は、それより前の版の module を動かすセッションのために、旧名の `agy_wake` も同じ処理で受けている (`packages/protocol/src/conversation-wake.ts` の `AgyWakeRequestSchema`、`packages/daemon/src/server.ts` の `conversation_wake` / `agy_wake` の case)。古い版の module のセッションが居なくなったことを確認してから、旧名の受け口を削除し、`RETIRED_OPS` (`packages/protocol/src/request.ts`) に改名として載せる。

## 背景

- 旧名の受け口を残す理由: 旧名を受けないと、古い版の module のセッションでは、agy の応答を足した後に止まった本体が起きない (応答は会話に残り、次の入力の後に読まれる)。[DR-0071](../../decisions/DR-0071-module-pipe-connection.md) 段 6 の issue (`2026-12-07-dr0071-stage6-remove-old-ports`) と同じく、古い版の module のための口は、そのセッションが居なくなったことを確かめてから消す
- `RETIRED_OPS` の「改名した op は別名で受けず、改名を伝えて断る」は、旧名の受け口を削除した後の扱いとして使う

## 古い版の module のセッションが居ないことの確認

op `agy_wake` を送る module は、DR-0077 段 3 を含む版 (CHANGELOG の該当の版、protocol 2.40) より前の plugin から読み込まれた module である。

- 中継プロセス: `ps -axo command | grep 'sidecar pipe'` の各行のパス (`plugins/cache/ccmsg-v1/ccmsg-v1/<版>/bin/...`) に、該当の版より前の版が無いこと。`--plugin-dir` で起動したセッションはパスに版を含まないため、作業コピーの更新の時期で判断する
- protocol の版: webui で ccmsg の版が黄色 (`△ ... (protocol 2.39)` 以下) で表示されるセッションが無いこと (`PeerInfo.protocol` は CLI の hello でも上書きされるため、中継プロセスの確認と併用する)
- daemon.log: 受けた起床は `agy_wake: <sid> woken` / `not woken` として記録される。最後の記録からの日数 (`grep -h '^.*agy_wake: ' daemon.log.1 daemon.log | tail -1`) が数日以上あれば、古い版の module のセッションは居ないとみなせる

## 確認を省いた判断

- kawaz (2026-12-11): 「もう進めて良い」。上の確認を省いて削除する。その時点で残っていた古い版 (v0.511.0 以前の plugin) の module のセッションは、agy の応答や watch の通知の後に止まった本体が起きないため再起動が必要

## 受け入れ条件

- [x] 古い版の module のセッションが存在しないことを上の手順で確認する (kawaz 2026-12-11 の指示で省いた)
- [x] daemon と protocol から `agy_wake` の受け口を削除し (`AgyWakeRequestSchema`、request / response の対応、server.ts の case)、`RETIRED_OPS` に `["agy_wake", "conversation_wake"]` を加え、`PROTOCOL_VERSION` の minor を上げる (2.43)
- [x] 関連するテスト (`packages/daemon/test/agy-wake.test.ts` の旧名の試験、`packages/protocol/test/request.test.ts`・`response.test.ts` の `agy_wake`) を、改名を伝えて断ることの試験に替える (`packages/daemon/test/conversation-wake.test.ts`、`request.test.ts` の改名の試験)
- [x] DR-0077 の段 3 の記載と CHANGELOG に、削除した版と「それより前の版の module のセッションは、agy の応答で止まった本体が起きないため再起動が必要」の旨を記載する (DR-0077 Consequences、DR-0066 §7。CHANGELOG は統括が書く)
