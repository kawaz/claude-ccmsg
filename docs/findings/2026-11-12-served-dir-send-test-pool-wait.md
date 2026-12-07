# served dir への send テストが macOS CI で `ended` / `scan_timed_out` になった原因: test daemon の webui バンドル・圧縮が bun thread pool を占有

- Date: 2026-11-12
- 対象: `packages/daemon/test/send-message.test.ts` の `send_message through the daemon > a session in a dir another session announced is not reached; one in a dir CCMSG_CLAUDE_CONFIG_DIRS names is`、GitHub Actions の `ci (macos-latest)`（3 core）、bun v1.4.4
- 動機: 本テストが macOS CI のみで約 4%（97 本中 4 本）失敗し、`ended` または `no_peer_socket: scan_timed_out` を返していた（`docs/issue/archive/2026-10-18-send-message-served-dir-test-flaky-macos-ci.md`）。修正（commit `0897723c`）の根拠となった観測を、CI ログ消滅前に原文で保全する
- 方法: 調査用計装を入れた版の CI ログ（`gh run view <id> --log`）を解析し、修正前後の macOS でのテスト所要時間を集計した。ローカル再現の数値は commit message から引用

## 判明した事実

- テストが起動する daemon は HTTP を配信しない（`CCMSG_HTTP_BIND=off`、`packages/daemon/test/helpers.ts` の `spawnDaemonProc` / `startTestDaemon`）。それでも修正前は daemon 起動時（`run.ts` → `createWebuiApp()`）に webui client の `Bun.build` と br / gzip 圧縮を無条件に開始していた
- 圧縮は `node:zlib` の非同期 API（`packages/webui/src/encoded-asset.ts`、brotli は quality 11）で、出力ファイルごとに `Promise.all` で並列実行される
- CI の macOS runner では bun の thread pool は 3 本だった（fs probe の初行 `pool threads 3 (the cores)`）
- 修正前の run 43045653045 では、HTTP 非配信の 2 daemon 双方で起動 75〜80ms 後の非同期 `stat` が 1,046〜1,104ms 待たされた一方、直後の同期 `stat` は 0ms だった。同時刻の sample では `Bun Pool 0/1/2` がほぼ全サンプルで bun 内で計算中だった（待機ではない）
- 同 run の serving daemon の hello は所在導出に 1,066ms 要したが、hello 開始時に設定した 0ms タイマーの遅延は 3ms のみだった。event loop は稼働しており、非同期 I/O のみが待たされていた
- 修正前の run 43040718384 では、isolated daemon の send 走査が `1005 ms into a 1000 ms budget (its timers fired 5 ms late in all)` で期限切れになった。失敗時と同一メカニズムだが、期待値がもともと `ended` だったため検証不完全のまま pass していた
- 同 run で別プロセスが `/private/tmp` 直下を 50ms 間隔で参照した 3,073 回のうち 100ms 以上掛かった回は 0 回（最長 40ms）だった。遅延はファイルシステム全体ではなく daemon プロセス内部に閉じていた
- `withinBudget`（`packages/daemon/src/time-budget.ts`）はタイマーが予定より遅れて発火した場合のみ予算を延長する。タイマーが遅れず I/O だけ待たされると 1 秒予算（`RUNS_SCAN_MS` / `INJECT_SCAN_MS`）がそのまま切れ、送信元には `ended`（`liveRuns`）または `no_peer_socket: scan_timed_out`（`PeerInjector`）が返る
- 修正 `0897723c` により、HTTP listener が 1 つ以上立った場合のみ webui の `prepare` を呼ぶように変更した。HTTP 非配信 daemon はバンドルも圧縮も行わない
- 修正後 10 本の run で macOS における本テストの所要時間は 389〜789ms、失敗 0 本となった。修正前に取得した 38 本では 29 本が 1,000ms を超えていた（前後とも bun v1.4.4）
- 修正直前版（`18daa96b`、v0.252.0）から修正後初回版（`ac7b33ca`、v0.253.0）までの daemon 変更は `0897723c` と secret 受け渡し追加（`secret-store.ts` ほか）のみ

## 推測にとどまる点

- 修正前に失敗した 4 本（40256865972、40667786519、41413717708、42721104070）はいずれも fs probe・sample 導入前の run であり、失敗時の pool 状態自体は直接捕捉していない。「失敗 ← pool 待ち」は以下の 3 点からの推論:
  - 同一メカニズム: タイマー遅延なしで走査が 1 秒を超過（40667786519 では sidecar 登録から peer-inject まで 1,041ms、43040718384 では 1,005ms）
  - 失敗 run の所要時間（1,330〜2,294ms）が遅い側の山に属する
  - 修正後に遅い側の山が消失した
- CI の pool 3 本が実行していた処理が `Bun.build` と brotli / gzip であることは、sample にシンボルがない（`??? (in bun)`）ため直接証明はできない。根拠は以下の 2 点:
  - 修正前後比較: ローカルの `UV_THREADPOOL_SIZE=3` 再現と CI 所要時間の変化
  - HTTP 非配信 daemon の sample に `Bundler` スレッドが存在していた点（`Bun.build` 呼び出し時のみ立つかは未検証）
- `Bun.build` 自体がこの pool を使うかは bun ソースで未確認。pool サイズ決定ロジック（`UV_THREADPOOL_SIZE` またはコア数）は commit `44784603` の message にある bun 1.4.4 ソース読解（`src/threading/work_pool.rs`、`src/bun_core/util.rs` の `get_thread_count`）に基づく
- ローカル再現の待ち時間（159〜223ms、441ms）が CI の約 1 秒より短い理由（コア性能差や他負荷）は未計測

## 実用的な示唆 / ベストプラクティス

- プロセス共有の thread pool を占有する重い処理（バンドル、圧縮）は、それを実際に利用する経路（HTTP listener）が存在する場合のみ開始する。非同期 fs 読み込みは同一 pool で待たされるため、event loop が正常でも予算付き読み込みがタイムアウトする
- 予算切れを「不在」と同一結果（`ended`）に倒す箇所では必ず予算切れログを出す。出さないと期待値 `ended` のテストが実質未検証のまま通過してしまう（43040718384）
- 「非同期読み込みが遅い」現象は、(1) 直後の同期読み込み、(2) event loop のタイマー遅延、(3) 別プロセスからの同一パス参照、の 3 点と比較することで「pool 待ち / event loop 停止 / ファイルシステム遅延」を切り分けられる
- HTTP を配信する本番既定 daemon では起動直後の約 1 秒に同様の待ちが残るため、`docs/issue/archive/2026-11-12-http-daemon-webui-prepare-holds-fs-pool.md` で別途扱う

## 残した計測と再発時の診断材料

| 計測 | 場所 | 稼働条件 | 再発時に分かること |
|---|---|---|---|
| 段階時計と遅延時の `daemon.log` 出力 | `packages/daemon/test/helpers.ts` の `stageClock`、served dir テスト | 本テストで常時（出力は 1,500ms 超時のみ） | どの段階（起動 / 登録 / hello / send / 後始末）に時間が乗ったか |
| fs probe（`CCMSG_TEST_FS_PROBE`） | `packages/daemon/src/fs-probe.ts`、served dir テストが env 付与 | env 指定時のみ（現在は本テストのみ） | 非同期 `stat` のみ遅延したか（同期は高速か）、pool スレッド数 |
| 遅延 hello の warn | `packages/daemon/src/server.ts` の `slowHelloText`（`HELLO_SLOW_MS` 500）、`repo-derive.ts` の `timedLocationIo` | 本番常時（500ms 以上時のみ出力） | hello のどの I/O が待ったか、0ms タイマーが遅れたか（event loop 停止有無） |
| 走査予算切れ・未読 record ログ | `server.ts` の `session runs: not read in time` / `not read whole`、`session-runs.ts` の `LeftOut`、`peer-inject.ts` の `scan_timed_out` 内訳 | 本番常時（漏れ発生時のみ出力） | `ended` / `no_peer_socket` が真の不在か予算切れか、既読件数、タイマー遅延 |
| 前半 send 走査の漏れゼロ assert | `helpers.ts` の `reportLeftOutReads`、served dir テスト | 本テストで常時 | 前半が予算切れのまま見かけ上 pass するケースを失敗として検出 |
| 配送失敗時の `daemon.log` 出力 | served dir テスト | 失敗時のみ | serving・isolated 両 daemon のログ |

## 削除した計測

- sample（`packages/testkit/src/sample.ts`）: macOS で両 daemon の全スレッドを 5ms 間隔で最大 30 秒サンプリングした。pool 3 本が計算中であることは判明したがシンボルがなく中身まで特定できない上、3 core runner で 5ms ごとに daemon を一時停止して計測値を歪めるため削除した
- `/private/tmp` 監視（`packages/testkit/src/tmp-lookup-monitor.ts`、`tmp-lookup-probe.ts`）: macOS test run 中に別プロセスから `/private/tmp` 直下を 50ms 間隔で参照した。遅延がファイルシステムではなく daemon プロセス内にあることが確認できたため（43040718384・43045653045 で 100ms 超 0 回）不要となり削除した

## 検証の詳細

### 原因の連鎖

1. テスト用 daemon は HTTP 非配信だが、修正前は起動時に webui の `Bun.build` と br / gzip 圧縮を開始していた
2. 圧縮（およびバンドル）が bun thread pool を消費し、macOS CI の 3 本すべてが起動から約 1 秒間占有される
3. その間、daemon の非同期 fs 読み込み（hello の所在導出 `stat`、send の state file 走査）が pool 空き待ちとなる（同期読み込みと event loop はブロックされない）
4. タイマー遅延がないため `withinBudget` は予算を延長せず、走査が 1 秒予算を超えて `ended` / `no_peer_socket: scan_timed_out` が返る

### run 43045653045（v0.252.0、修正前、テストは 2137.19ms で通過）

段階時計:

```
served dir test stages (ms): 2133 ms in all: harness made 1, isolated started 89, isolated run connected 0, isolated run hello 12, isolated run named 1, isolated sender hello 3, isolated send 2, serving started 191, serving run connected 0, serving run hello 1113, serving run named 1, serving sender hello 362, serving send 289, frame read 0, serving run closed 0, serving stopped 37, isolated run closed 0, isolated stopped 32, harness disposed 1
```

isolated の `daemon.log`:

```
2026-11-11T15:12:47.244Z [info] listening on /tmp/ccmsg-run-usirI2/ccmsg-t-VATCGo/s/daemon.sock (v0.252.0)
2026-11-11T15:12:47.245Z [info] fs probe: for 5000 ms from the start, a round each 20 ms, slow at 100 ms; pool threads 3 (the cores)
2026-11-11T15:12:47.245Z [info] op http listening on /tmp/ccmsg-run-usirI2/ccmsg-t-VATCGo/s/http.sock
2026-11-11T15:12:47.276Z [info] sidecar bbbbbbbb-2222-4333-8444-555555555555.run1 named no terminal
2026-11-11T15:12:48.423Z [warn] fs probe: an async stat of /tmp/ccmsg-run-usirI2/ccmsg-t-VATCGo/s/.fs-probe took 1104 ms (a sync one right after, 0 ms), 75 ms into the probe
2026-11-11T15:12:48.718Z [warn] fs probe: an async stat of /tmp/ccmsg-run-usirI2/ccmsg-t-VATCGo/s/.fs-probe took 274 ms (a sync one right after, 0 ms), 1199 ms into the probe
2026-11-11T15:12:48.895Z [warn] fs probe: an async stat of /tmp/ccmsg-run-usirI2/ccmsg-t-VATCGo/s/.fs-probe took 155 ms (a sync one right after, 0 ms), 1494 ms into the probe
```

serving の `daemon.log`:

```
2026-11-11T15:12:47.459Z [info] listening on /tmp/ccmsg-run-usirI2/ccmsg-t-3LCltV/s/daemon.sock (v0.252.0)
2026-11-11T15:12:47.459Z [info] fs probe: for 5000 ms from the start, a round each 20 ms, slow at 100 ms; pool threads 3 (the cores)
2026-11-11T15:12:47.459Z [info] op http listening on /tmp/ccmsg-run-usirI2/ccmsg-t-3LCltV/s/http.sock
2026-11-11T15:12:48.585Z [warn] hello bbbbbbbb-2222-4333-8444-555555555555 took 1070 ms: transcript search 3 ms, cwd 0 ms, repo root 0 ms, location 1066 ms (stat /private/tmp/.jj 1 ms, stat /private/tmp/.git 4 ms, stat /private/.jj 1 ms, stat /private/.git 7 ms, stat /.jj 318 ms, stat /.git 735 ms); a 0 ms timer set as it began fired 3 ms late
2026-11-11T15:12:48.586Z [warn] fs probe: an async stat of /tmp/ccmsg-run-usirI2/ccmsg-t-3LCltV/s/.fs-probe took 1046 ms (a sync one right after, 0 ms), 80 ms into the probe
2026-11-11T15:12:48.587Z [info] sidecar bbbbbbbb-2222-4333-8444-555555555555.run1 named no terminal
2026-11-11T15:12:48.929Z [warn] fs probe: an async stat of /tmp/ccmsg-run-usirI2/ccmsg-t-3LCltV/s/.fs-probe took 323 ms (a sync one right after, 0 ms), 1146 ms into the probe
2026-11-11T15:12:49.238Z [info] peer-inject 187d32440855e7077d7a0b6d8fa4008e/1 -> bbbbbbbb-2222-4333-8444-555555555555.1465 (send_message): delivered
```

sample（スレッド別の頻出スタック先頭、括弧内はサンプル数）:

```
isolated DispatchQueue_1: com.apple.main-thread (serial) (245): kevent64 (in libsystem_kernel.dylib) 243, __psynch_cvwait (in libsystem_kernel.dylib) 1, ??? (in <unknown binary>) 1
isolated Bun Pool 0 (245): ??? (in bun) 218, __ulock_wait2 (in libsystem_kernel.dylib) 24, _platform_memset (in libsystem_platform.dylib) 2
isolated Bun Pool 1 (245): ??? (in bun) 245
isolated Bun Pool 2 (245): ??? (in bun) 219, __ulock_wait2 (in libsystem_kernel.dylib) 23, log2 (in libsystem_m.dylib) 2
isolated Bundler (245): kevent64 (in libsystem_kernel.dylib) 245
serving DispatchQueue_1: com.apple.main-thread (serial) (240): kevent64 (in libsystem_kernel.dylib) 236, ??? (in bun) 3, _platform_memmove (in libsystem_platform.dylib) 1
serving Bun Pool 0 (240): ??? (in bun) 239, _platform_memmove (in libsystem_platform.dylib) 1
serving Bun Pool 1 (240): ??? (in bun) 237, _platform_memset_pattern16 (in libsystem_platform.dylib) 2, _platform_memmove (in libsystem_platform.dylib) 1
serving Bun Pool 2 (240): ??? (in bun) 192, __ulock_wait2 (in libsystem_kernel.dylib) 45, log2 (in libsystem_m.dylib) 1
serving Bundler (240): kevent64 (in libsystem_kernel.dylib) 240
```

（その他スレッドは JIT / Heap / JSC helper と mi-scavenger で、ほぼ全サンプルが `__psynch_cvwait` / `__ulock_wait` 待機）

同 run の `/private/tmp` 監視:

```
/private/tmp lookups (every 50 ms; /private/tmp held 1 entries at the start, 2 at the end):
  0 of 2768 rounds took 100 ms or more; the longest: /private/tmp 15 ms async, 5 ms sync; /private 0 ms; the run dir 0 ms
```

考察:

- 両 daemon とも起動から約 1 秒間、非同期 `stat` のみが待たされていた（同期は 0ms）
- main thread は `kevent64` 待機（event loop は正常稼働）
- pool 3 本は計算中だった

### run 43040718384（commit `885d8068`、修正前、テストは 3097.15ms で通過）

```
isolated daemon.log: 2026-11-11T14:43:15.151Z [warn] session runs: not read in time, left out: /private/tmp/ccmsg-run-Dfsurl/pi-cfg-ohUAok/sessions: 0 of 1 files read, 1005 ms into a 1000 ms budget (its timers fired 5 ms late in all)
served dir test stages (ms): 3096 ms in all: harness made 1, isolated started 112, isolated run connected 0, isolated run hello 49, isolated run named 1, isolated sender hello 18, isolated send 1027, serving started 332, serving run connected 0, serving run hello 30, serving run named 1, serving sender hello 18, serving send 1486, frame read 0, serving run closed 0, serving stopped 12, isolated run closed 0, isolated stopped 7, harness disposed 1
```

```
/private/tmp lookups (every 50 ms; /private/tmp held 1 entries at the start, 1 at the end):
  0 of 3073 rounds took 100 ms or more; the longest: /private/tmp 40 ms async, 3 ms sync; /private 0 ms; the run dir 3 ms
```

考察:

- isolated の send は走査予算切れで `ended` を返し、期待値（`ended`）と偶然一致して通過した
- タイマー遅延は 5ms でプロセス自体は動いていた
- 同時間帯の別プロセスによる `/private/tmp` lookup は最長 40ms だった

### run 43032030563（commit `e6eceecb`、修正前、テストは 1911.47ms で通過）

```
served dir test stages (ms): 1911 ms in all: harness made 0, isolated started 81, isolated run named 8, isolated sender hello 2, isolated send 5, serving started 187, serving run named 1342, serving sender hello 2, serving send 254, frame read 0, serving run closed 0, serving stopped 15, isolated run closed 0, isolated stopped 12, harness disposed 1
```

考察: 遅い側の山の 1 秒超が `serving run named` 段（1,342ms）に乗っていた（isolated 側の同段は 8ms）。

### run 43038044547（v0.251.0、修正前、テストは 3102.21ms で通過）

```
served dir test stages (ms): 3101 ms in all: harness made 1, isolated started 137, isolated run connected 0, isolated run hello 77, isolated run named 0, isolated sender hello 6, isolated send 8, serving started 360, serving run connected 0, serving run hello 2025, serving run named 2, serving sender hello 201, serving send 260, frame read 0, serving run closed 1, serving stopped 9, isolated run closed 0, isolated stopped 11, harness disposed 2
2026-11-11T14:26:30.540Z [warn] hello bbbbbbbb-2222-4333-8444-555555555555 took 2003 ms: transcript search 1 ms, cwd 83 ms, repo root 0 ms, location 1918 ms (stat /private/tmp/.jj 1727 ms, stat /private/tmp/.git 175 ms, stat /private/.jj 7 ms, stat /private/.git 6 ms, stat /.jj 0 ms, stat /.git 2 ms); a 0 ms timer set as it began fired 88 ms late
```

考察:

- 遅延した読み込みは 43045653045 では `/.jj`・`/.git`、本 run では `/private/tmp/.jj` だった。特定パス固有ではなく、そのタイミングで pool 空き待ちに当たった読み込みが遅くなる
- タイマー遅延（88ms）は読み込み待ち（1,727ms）より 1 桁小さい

### run 40667786519（v0.208.0、修正前、テストは 1329.67ms で失敗）

serving の `daemon.log`（配送失敗時のダンプ）:

```
2026-10-28T09:56:11.069Z [info] listening on /tmp/ccmsg-run-wy3Slj/ccmsg-t-0xpj2n/s/daemon.sock (v0.208.0)
2026-10-28T09:56:11.069Z [info] op http listening on /tmp/ccmsg-run-wy3Slj/ccmsg-t-0xpj2n/s/http.sock
2026-10-28T09:56:11.103Z [info] sidecar bbbbbbbb-2222-4333-8444-555555555555.run1 named no terminal
2026-10-28T09:56:12.144Z [info] peer-inject a78fc9766c2e89f6d7a43c48286277b5/1 -> bbbbbbbb-2222-4333-8444-555555555555.1533 (send_message): unavailable (no_peer_socket: scan_timed_out)
```

```
(fail) send_message through the daemon > a session in a dir another session announced is not reached; one in a dir CCMSG_CLAUDE_CONFIG_DIRS names is [1329.67ms]
```

考察:

- run 登録から peer-inject 判定まで 1,041ms かかり `INJECT_SCAN_MS`（1,000ms）を超過した
- 本版には fs probe もタイマー遅延ログもないが、`withinBudget` はタイマー遅延 50ms 以上で予算を延長するため、1,000ms わずかに超過した時点で打ち切られていることからタイマー遅延は 50ms 未満だったと分かる
- 同 run の `agents.test.ts` 3 件の 5,000ms タイムアウトは別原因（`docs/findings/2026-11-11-macos-autofs-home-slows-bun-child.md`）

### ローカル再現（commit message より引用）

| commit | 条件 | 結果 |
|---|---|---|
| `44784603` | `UV_THREADPOOL_SIZE=3` とし FIFO 読み込み 3 本で pool を占有 | 非同期 `stat` が 1,003ms 待機、同期は 0.06ms |
| `0897723c`（修正前） | `UV_THREADPOOL_SIZE=3` で served dir テスト実行 | 両 daemon の fs probe が起動 65〜104ms 後に 159〜223ms 待機、sample の pool 3 本は bun 内で計算 |
| `0897723c`（修正後） | 同条件 | 待機 0、pool は待機状態 |

`docs/issue/archive/2026-11-12-http-daemon-webui-prepare-holds-fs-pool.md` によれば、`UV_THREADPOOL_SIZE=3` で webui app 生成直後の非同期 `stat` 最大待ち時間は bun 1.4.4 で 441ms、bun 1.4.2 で 174ms、既定（10 core）で 19〜23ms。

### 修正前後の所要時間（macOS、本テスト）

修正直前の 9 本（調査用計装あり）:

| run | 版 / commit | 所要 (ms) |
|---|---|---|
| 43023307090 | v0.246.0 | 2142.51 |
| 43025820072 | v0.247.0 | 1025.29 |
| 43029668277 | v0.248.0 | 2900.05 |
| 43030371736 | v0.249.0 | 2138.31 |
| 43032030563 | e6eceecb | 1911.47 |
| 43035897982 | v0.250.0 | 1755.15 |
| 43038044547 | v0.251.0 | 3102.21 |
| 43040718384 | 885d8068 | 3097.15 |
| 43045653045 | v0.252.0 | 2137.19 |

その前の 29 本（v0.226.2〜v0.245.0 の Release run、`gh run list` の新しい順）:

```
608.60 2175.32 998.46 2234.15 1934.92 2103.21 1830.56 2601.46 2543.15 726.36 544.58 2221.82 1982.82 696.65 2046.87 2295.90 783.42 2232.52 1329.04 2125.77 1907.61 1573.32(fail) 2203.27 1369.60 1785.04 697.30 973.43 457.04 2197.94
```

修正後の 10 本:

| run | 版 / commit | 所要 (ms) |
|---|---|---|
| 43115892950 | v0.253.0 | 601.14 |
| 43116620241 | v0.254.0 | 432.27 |
| 43119593073 | v0.255.0 | 789.20 |
| 43127858156 | v0.256.0 | 494.31 |
| 43192469415 | v0.257.0 | 510.02 |
| 43196514880 | v0.258.0 | 477.81 |
| 43200852862 | v0.259.0 | 529.08 |
| 43205737238 | v0.260.0 | 493.65 |
| 43207155597 | 23c10fd7 | 389.04 |
| 43207756784 | e09af62c | 675.40 |

集計:

| | 本数 | 1000ms 以下 | 800ms 以下 | 失敗本数 |
|---|---|---|---|---|
| 修正前（上記 38 本） | 38 | 9 | 7 (18%) | 1 (42721104070) |
| 修正後 | 10 | 10 | 10 | 0 |

- 修正後の ubuntu 所要時間は 378〜454ms
- 修正後 run のうち 43200852862（ubuntu）と 43205737238（macOS）は別テスト `the HTTP fallback's prepare > a daemon that listens for HTTP prepares it once, after the listener is up` で失敗した（`Expected: > 2` / `Received: -1`、`23c10fd7` で修正済み）
- bun は修正前後すべての run で v1.4.4（`bun-version: latest` が v1.4.4 を取得）

### 統計的な裏付けの強さ

- 通過本数のみで見ると弱い:
  - 修正前失敗率 4/97（4.1%）のまま 10 本連続通過する確率は `(1 − 4/97)^10 ≈ 0.66`
  - 0 失敗から導ける失敗率の 95% 上限は `1 − 0.05^(1/10) ≈ 26%`
  - 失敗率 4.1% を 5% 水準で棄却するには 72 本、1% 水準なら 110 本連続通過が必要
- 所要時間分布で見ると強い:
  - 修正前分布（800ms 以下が 38 本中 7 本）のまま 10 本連続で 800ms 以下になる確率は `(7/38)^10 ≈ 4×10⁻⁸`
  - 「約 6 割が遅い側の山」（commit `e6eceecb` message）と保守的に見積もっても `0.4^10 ≈ 1×10⁻⁴`
- 修正前の失敗 4 本（1,330〜2,294ms）はいずれも 1,000ms 超の遅い山に属しており、その山自体が修正後に消滅した
