# launch-tool.test.ts の 5000ms timeout の真因

- Date: 2026-11-02
- 対象: ccmsg v0.211.0 (`main@origin` = d564bc64)、bun 1.4.2、macOS (Darwin 25.5.0)
- 動機: [issue 2026-11-02-launch-tool-test-first-run-timeout](../issue/archive/2026-11-02-launch-tool-test-first-run-timeout.md)。`packages/daemon/test/launch-tool.test.ts` の「a subagent's launch past the wait is told to it, and logged when it cannot be」が `just test` / `just coverage` で `timed out after 5000ms` になる原因を特定する
- 方法:
  - テストに一時的な計装（各段の時刻と、`releaseGates` 実行時のディレクトリ内容を stderr に出力）を入れて単独で繰り返し実行した（計装は未 commit）
  - 起動コマンドと同じモックを daemon と同じ `Bun.spawn`（stdin に Blob、`detached: true`）で起動し、50ms 後に FIFO が存在するかを数えるスクリプトを実行した
  - bun の `setDefaultTimeout` が preload からどのファイルに効くかを、6 秒待機するだけのテスト 3 ファイルで確認した

## 真因

| 層 | 起きている現象 | 証拠 |
|---|---|---|
| 症状 | テストが `timed out after 5000ms` で失敗する | 下の「再現」 |
| 1 | テストは `await Promise.all(ctx.daemon.launches)` で、起動コマンドが `launch_timeout_seconds`（既定 10 秒）で打ち切られるまで待っていた | 計装: `releaseGates found 0` の後、`launches done` まで 9952ms |
| 2 | `releaseGates` が FIFO を 1 つも検出できず、起動コマンドを解放していなかった。FIFO は起動コマンド自身が起動後に `mkfifo` で作成する。テストは daemon が `running` を返した直後（`launchToolWaitMs` = 50ms 後）にディレクトリを読むが、50ms 以内に起動コマンドが `mkfifo` に到達する保証はない | 計装: `releaseGates found 0: gated,gated.script`。起動から 50ms 後に FIFO がなかったのは 30 回中 2 回（3 回の計測とも同じ）、起動から FIFO 作成まで最大 280ms |
| 3 | timeout が 15 秒ではなく 5 秒になるのは、preload（`packages/testkit/src/test-env.ts`）の `setDefaultTimeout(15_000)` が bun 1.4.2 では最初に実行されるテストファイルにしか効かないため。`launch-tool.test.ts` は単独実行なら最初のファイルなので 15 秒が適用され、10 秒待った後に pass する | 下の「preload の timeout」 |

同じ構造の待ちは「a launch past the wait is answered running, and its outcome is told when it ends」にもある。FIFO を見逃すと起動コマンドは 10 秒で打ち切られ、`h.nextUser()` に `exit_code` 143 の通知が届く。その結果、単独実行では 10 秒後の assert で、全体実行では 5000ms の timeout で失敗する（単独実行で 1 回観測、10280ms で fail）。

「1 回目だけ失敗する」という規則性は観測されなかった。修正前は単独実行でも 30 回中 11 回が 5 秒を超えた（FIFO を見逃した回）。起動コマンドの立ち上がりが 50ms を超える割合が 1 回目で高いかどうかは未特定（未検証）。

## 再現

| 条件 | 結果 |
|---|---|
| 修正前、テストファイル単独で 30 回 | 11 回が 5 秒超（10〜20 秒）、うち 1 回 fail。最大 20440ms |
| 修正前、起動コマンド先頭に `sleep 0.3` を追加して単独実行（50ms 以内に FIFO ができない状態を再現） | 「…outcome is told when it ends」が 10286ms で fail、全体 20.55s |
| 同じく `sleep 0.3` を追加し、別テストファイルの後に実行（`bun test agent-transcripts.test.ts launch-tool.test.ts`） | 2 つのテストがいずれも `timed out after 5000ms`（5012ms / 5004ms）。issue の症状と一致 |
| 修正後、テストファイル単独で 30 回 | 0 fail、最大 642ms |
| 修正後、起動コマンド先頭に `sleep 0.3` を追加して単独実行 | 4 pass、1193ms |
| 修正後、全体の `bun test` を別プロセスで並走させながら、`agent-transcripts.test.ts` の後に実行（5000ms 制限下）を 15 回 | 0 fail、最大 1115ms |
| 修正後、`just test` を 3 回連続（別作業コピーの `just push` の test 段と重複する時間帯を含む、load average 7〜11） | 3 回とも 4613 pass / 0 fail（83.33s / 81.98s / 81.64s） |

`just test` 3 回の実行前に bun キャッシュは消去していない。修正前の失敗はキャッシュ状態ではなく起動コマンドの立ち上がり時間に依存し、キャッシュが温まった単独実行でも再現したためである。

## preload の timeout

`setDefaultTimeout(15_000)` のみを含む preload と、6 秒待機するテストを 1 つずつ持つ `a` / `b` / `c` の 3 ファイルで確認した。

| 実行 | a | b | c |
|---|---|---|---|
| `bun test` | pass | 5000ms で timeout | 5000ms で timeout |
| `bun test c b a`（実行順は a → b → c のまま） | pass | 5000ms で timeout | 5000ms で timeout |
| `bun test --timeout 15000` | pass | pass | pass |

preload のコメント（「One timeout for every test」）と実挙動が食い違っている。今回の修正はこれに依存しない（修正後のテストは 1 秒未満で完了する）ため、[issue 2026-11-02-bun-preload-default-timeout-first-file-only](../issue/archive/2026-11-02-bun-preload-default-timeout-first-file-only.md) に分離した。

## 修正内容

FIFO をテスト側が起動前に作成し、起動コマンドはその FIFO を読むだけに変更した。テスト側の書き込みは FIFO を開く際に読み手（起動コマンド）が open するまでブロックされるため、起動コマンドの立ち上がりがどれだけ遅くても解放漏れが起きない。各テストでの起動は 1 回なので FIFO も 1 つで足りる（起動コマンドごとに FIFO を作成する方式は、複数同時起動を行う `session-launcher-integration.test.ts` 側の事情）。テストの意図と assert は変更していない。

## 未検証

- 修正前に「1 回目の `just test` で失敗しやすい」理由（起動コマンドの立ち上がりが 50ms を超えやすい状況が 1 回目に偏るか）
