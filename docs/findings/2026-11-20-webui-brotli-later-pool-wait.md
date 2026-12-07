# webui の brotli 圧縮を gzip 後に逐次実行すると HTTP daemon 起動直後の非同期 fs 待ちが解消する

- Date: 2026-11-20
- 対象: `packages/webui/src/index.ts` (アセット読み込みと brotli)、`packages/webui/src/encoded-asset.ts`、`packages/daemon/src/server.ts` (fallback の prepare)、bun v1.4.4、手元の macOS (10 core)
- 動機: [issue](../issue/archive/2026-11-12-http-daemon-webui-prepare-holds-fs-pool.md)。HTTP を提供する daemon は起動直後に webui の bundle 構築と br / gzip 圧縮を開始しており、その間 daemon の非同期 fs 読み込みがスレッドプール待ちになっていた。kawaz 裁定 (2026-11-20) は「起動直後は gzip のみで配信し、brotli は生成完了後に切り替える」

## 判明した事実

- 起動直後の待ち時間の主因は brotli 圧縮だった。処理段階ごとに分けて 5ms 間隔で非同期 `stat` を計測したところ (`UV_THREADPOOL_SIZE=3`)、`Bun.build` 中の最大待ちは 3〜4ms、gzip (19 ファイルを並列実行) 中は 2〜3ms に対し、brotli (19 ファイルを並列実行) 中は 156〜336ms に達した
- brotli を 1 ファイルずつ逐次実行に変更すると、同条件での最大待ちは 0〜8ms に低減した。圧縮完了までの総時間は並列時の約 1.05 秒から約 1.75〜2.1 秒へ延びた
- Worker 内で同期 brotli を実行した場合も最大待ちは 2〜5ms であり、スレッドプール上の逐次実行と差はなかった
- bun 1.4.4 の `CompressionStream("brotli")` は動作し、bundle entry (733,411 bytes) を 992ms で 183,747 bytes に圧縮した。`node:zlib` の quality 11 (TEXT mode、size hint 付き) と同サイズであり、その間の 5ms タイマー遅延は最大 1ms (event loop は停止しない)。ただし品質指定の API は存在しない (options を渡しても例外にはならないが、反映されるかは未確認)。なお Bun 独自の API (`Bun.*`) に brotli は無い (`deflateSync` / `gzipSync` / `zstd*` のみ)
- 修正後の daemon では、初回 `GET /` (gzip) がリスナー起動後 65〜100ms で応答し、修正前 (`br`、1106〜2038ms、外れ値 4161ms) より約 1 秒高速化した。brotli 圧縮は prepare から約 2.4 秒後に完了し、以降の `GET /` は `br` で応答する
- 修正後の daemon における起動 4 秒間の非同期 `stat` 最大待ちは、pool 3 本で 3〜9ms、既定 (10 本) で 3〜9ms となった。修正前は pool 3 本で 177〜372ms、既定で 11〜294ms だった

## 未確認・推測のまま残っていること

- `UV_THREADPOOL_SIZE=1` で 19 ファイル並列の brotli を実行しても、総時間は約 1.04 秒と 3 本時と変わらず、最大待ちも 19ms と 3 本時 (232〜336ms) より小さかった。zlib の非同期圧縮が `UV_THREADPOOL_SIZE` で決まるプールと同一かどうかはこの挙動と整合せず、Bun ソース上での確認は未実施。待ちがスレッドプールの競合か CPU 競合かも切り分けていない
- 本計測は 10 core マシンでスレッドプール数のみを絞った条件である。CI の 3 core runner では CPU 自体が 3 コアしかなく、逐次 brotli が 1 コアを約 2 秒占有し続けるため、その間の待ちは別途未計測
- 計測中、同一マシン上で別 worker のテストが並行稼働していた。修正前・既定の 1 回 (初回 `GET /` 4161ms、最大待ち 294ms) はその負荷影響とみられるが未確認

## 実用的な示唆 / ベストプラクティス

- プロセス共有スレッドプールを使う重い処理を並列投入すると、スレッドが占有されて同一プールの非同期 fs 読み込みが待たされる。急がないバックグラウンド処理は逐次実行にすることで占有を 1 スレッドに抑えられる
- 圧縮のように「あれば望ましいが無くても応答可能」な処理は、初期応答に必要な分 (gzip) を先に用意して配信を開始し、重い形式 (brotli) は後から生成して切り替える。切り替え前後で展開後のバイト列 (identity) は同一に保ち、ETag は Content-Encoding ごとに分離する

## 検証の詳細

### 計測方法

- 隔離 daemon (`packages/daemon/test/helpers.ts` の `startTestDaemon`、一時 state dir) を `CCMSG_HTTP_BIND=127.0.0.1:0`、`CCMSG_TEST_FS_PROBE=4000:0` で起動した。fs プローブ (`packages/daemon/src/fs-probe.ts`) が起動後 4 秒間、20ms ごとに非同期 `stat` の所要時間を `daemon.log` へ記録する (slow 閾値 0ms で全回出力)
- リスナー起動後 (daemon が `ping` に応答した直後) に `GET /` (`Accept-Encoding: gzip, deflate, br`) を送り、応答時間と `Content-Encoding` を記録した。プローブ終了後にもう一度 `GET /` を送り `Content-Encoding` を確認した
- 修正後は `daemon.log` の `http: the fallback has prepared (N ms)` から brotli 完了までの経過時間も採取した
- スレッドプール数は `UV_THREADPOOL_SIZE=3` と未指定 (既定、10 core) の 2 条件を各 5 回計測した

### 修正前後比較 (daemon、起動後 4 秒間の非同期 `stat` 待ち、ms)

| 版 | pool | 回 | 計測回数 | 最大 | p50 | p90 | p99 | 100ms 以上 | 20ms 以上 | 初回 `GET /` | 初回 coding | 完了後 coding | 全完了まで |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 前 | 3 | 0 | 160 | 372 | 0 | 0 | 150 | 2 | 2 | 1182 | br | br | - |
| 前 | 3 | 1 | 162 | 217 | 0 | 0 | 182 | 2 | 4 | 1224 | br | br | - |
| 前 | 3 | 2 | 154 | 271 | 0 | 0 | 240 | 2 | 2 | 1247 | br | br | - |
| 前 | 3 | 3 | 129 | 266 | 0 | 8 | 205 | 5 | 7 | 2038 | br | br | - |
| 前 | 3 | 4 | 159 | 177 | 0 | 2 | 103 | 2 | 5 | 1188 | br | br | - |
| 前 | 既定 | 0 | 187 | 11 | 0 | 0 | 11 | 0 | 0 | 1156 | br | br | - |
| 前 | 既定 | 1 | 185 | 21 | 0 | 0 | 4 | 0 | 1 | 1106 | br | br | - |
| 前 | 既定 | 2 | 187 | 27 | 0 | 0 | 11 | 0 | 1 | 1124 | br | br | - |
| 前 | 既定 | 3 | 173 | 29 | 0 | 4 | 12 | 0 | 1 | 1125 | br | br | - |
| 前 | 既定 | 4 | 148 | 294 | 1 | 6 | 40 | 1 | 4 | 4161 | br | br | - |
| 後 | 3 | 0 | 189 | 3 | 0 | 0 | 3 | 0 | 0 | 77 | gzip | br | 2454 |
| 後 | 3 | 1 | 190 | 3 | 0 | 0 | 2 | 0 | 0 | 79 | gzip | br | 2391 |
| 後 | 3 | 2 | 189 | 5 | 0 | 0 | 3 | 0 | 0 | 74 | gzip | br | 2469 |
| 後 | 3 | 3 | 189 | 7 | 0 | 0 | 7 | 0 | 0 | 94 | gzip | br | 2519 |
| 後 | 3 | 4 | 188 | 9 | 0 | 0 | 3 | 0 | 0 | 81 | gzip | br | 2443 |
| 後 | 既定 | 0 | 187 | 9 | 0 | 1 | 6 | 0 | 0 | 66 | gzip | br | 2455 |
| 後 | 既定 | 1 | 189 | 5 | 0 | 0 | 4 | 0 | 0 | 100 | gzip | br | 2447 |
| 後 | 既定 | 2 | 190 | 5 | 0 | 0 | 3 | 0 | 0 | 86 | gzip | br | 2432 |
| 後 | 既定 | 3 | 189 | 3 | 0 | 0 | 2 | 0 | 0 | 65 | gzip | br | 2439 |
| 後 | 既定 | 4 | 190 | 3 | 0 | 0 | 1 | 0 | 0 | 95 | gzip | br | 2434 |

- 「計測回数」は 4 秒間にプローブが実行された回数。待ち時間が長いほど回数が減る (修正前 pool 3 の回 3 では 129 回)
- 「初回 `GET /`」はリスナー起動直後に送った `GET /` の応答時間。修正前は bundle + gzip + brotli の全完了を待ち、修正後は bundle + gzip のみを待つ
- 「全完了まで」は prepare 開始から brotli 全完了までの経過時間 (修正後のみ、`daemon.log` の `the fallback has prepared`)

### 処理段階ごとの待ち時間 (daemon 外の単独プロセス)

`Bun.build` (daemon と同設定)、19 ファイルの gzip (並列)、brotli (並列 / 逐次 / Worker 内同期) を順に実行し、各段階中に 5ms 間隔で非同期 `stat` を計測した。出力は 19 ファイル、合計 1,635,598 bytes、最大 733,411 bytes。

| `UV_THREADPOOL_SIZE` | 段階 | 所要時間 (ms) | 非同期 `stat` 最大待ち (ms) |
|---|---|---|---|
| 3 | `Bun.build` | 46〜60 | 3〜4 |
| 3 | gzip (並列) | 16〜18 | 2〜3 |
| 3 | brotli (並列) | 1042〜1082 | 156〜336 |
| 3 | brotli (逐次) | 1747〜2079 | 0〜8 |
| 3 | brotli (Worker 内同期) | 1763 | 2 |
| 2 | brotli (並列) | 1138 | 232 |
| 1 | brotli (並列) | 1035 | 19 |
| 1 | brotli (逐次) | 1795 | 1 |
| 1 | brotli (Worker 内同期) | 2551 | 5 |
| 既定 (10) | brotli (並列) | 1062 | 33 |

### 切り替え挙動のテスト

`packages/webui/test/brotli-later.fixture.ts` は `node:zlib` の `brotliCompress` を解放するまで待機するスタブへ差し替えた上で app を読み込む。brotli 待機中の GET (shell、bundle entry、スタイルシート) は `gzip`、解放して prepare が完了した後は `br` で応答し、いずれも展開後のバイト列が identity と同一の SHA-256 になることを確認した。shell の gzip ETag は待機中 304 を返し、`br` 切り替え後は 200 (`br` 本体と別 ETag) を返す。`gzip` のみ受け付けるクライアントには切り替え後も `gzip` で応答する (`packages/webui/test/app.test.ts` の「brotli after gzip」)。
