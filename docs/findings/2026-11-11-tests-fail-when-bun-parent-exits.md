# `bun test` の親プロセス終了時に `process.ppid` 依存のテストが失敗する

## 判明した事実

- `bun test` を起動した親プロセス（シェル）が先に終了すると、daemon の 4 ファイル（`agents` / `send-message` / `op-http`、および同構造の `network-wake-integration`）のテストが失敗する。原因は 2 プロセス並走ではなかった。単独実行でも親が先に終了すれば失敗し、親が生存していれば 2 プロセス並走でも成功する（修正後に並走 ×3 で確認）
- 親終了後の bun の `process.ppid` は `1`（launchd）を返す。`isProcessAlive`（`packages/daemon/src/sidecar-call.ts` の `process.kill(pid, 0)`）は pid 1 に対して `EPERM` を受けて `false` を返す（自ユーザ所有でないプロセスは非生存扱い）
- 失敗したテストはいずれも 2 つ目のセッション / run の state file の pid に `process.ppid` を書いていた。daemon は state file を `readSessionsDir`（`packages/daemon/src/session-runs.ts` の `isAlive(read.value.pid)`）で読み、非生存 pid のファイルを除外するため、2 つ目の run が daemon から見えなくなる:
  - `agents` の config dir 検出: `~/.claude-b` のセッションが一覧に出ない
  - `send_message` の「1 セッションの全 run に届く」: 2 つ目の run に届かず `nextUser()` が 15 秒でタイムアウトする
  - `op-http` の `send_message` / `peer_list`: `to` が `BARE` のセッションが `ended` になる
- `network-wake-integration` の「API エラー停止中のセッションだけが起こされる」は親が先に終了しても pass していた。しかし B の pid が非生存扱いで daemon から除外されていたため、「B は停止していないから起こされない」という検証が B の不在によって見かけ上通っていた（失敗しないが検証が空洞化していた）
- `session-runs` は `liveRuns` に生死判定を注入しているため `process.ppid === 1` でも通過する
- 修正内容: テスト自身が起動して終了まで保持する子プロセスの pid を使うよう変更した（`perTestLivePid()`、`packages/testkit/src/live-pid.ts`）。子プロセスは stdin が閉じられるまで読み続ける `cat` であり、各テストの `afterEach` で終了させる。テストプロセスが異常終了してもカーネルが pipe を閉じるため子プロセスは終了する。テストの期待値・タイムアウト・assert は変更していない
- 未確認: Linux で親プロセスが先に終了した際の `process.ppid`（`1` か subreaper の pid か）と `kill(pid, 0)` の結果（観測は macOS Darwin 25.5.0、bun 1.4.2 の 1 台のみ）

## 実用的な示唆 / ベストプラクティス

- テストで「生存している別プロセス」が必要な場合は、`process.ppid`・`1`・固定値を使わない。いずれもテスト外の事情（起動形態、OS、偶然稼働中のプロセス）で生死が変わる。テスト自身が起動した子プロセスの pid を使う
- 非生存 pid によって「起きないこと」を主張するテストが素通りする場合がある（`network-wake` の B）。テスト通過は pid 生存の証拠にならない
- 並走時に失敗したように見えた場合、「並走そのもの」と「並走させる起動形態（`&` で親シェルが即終了する）」を切り分けて検証する

## 検証の詳細

### 起動形態と結果（修正前、4 ファイル）

| 起動形態 | 結果 |
|---|---|
| `sh -c "bun test <4 ファイル> 2>&1 &" \| cat > log`（親 sh が即終了） | 61 pass / 5 fail |
| `sh -c "bun test <4 ファイル> 2>&1" > log`（親が生存） | 66 pass / 0 fail |

対象 4 ファイルは `packages/daemon/test/` の `agents.test.ts`・`session-runs.test.ts`・`send-message.test.ts`・`op-http.test.ts`。issue に記載されていた元の再現手順 `(bun test > bg.log 2>&1 &)` も subshell が即終了して bun の親がいなくなる形態だった。

### `process.ppid` と `isProcessAlive` の観測

`process.ppid` を読み取り、その pid に `process.kill(pid, 0)` と `isProcessAlive` を適用するスクリプトを bun で実行した。

| 起動形態 | `process.ppid` | `kill(ppid, 0)` | `isProcessAlive(ppid)` |
|---|---|---|---|
| `sh -c "bun probe.ts"`（親が生存） | sh の pid | 成功 | `true` |
| `sh -c "bun probe.ts &" \| cat`（親が即終了） | `1` | EPERM | `false` |

親が即終了する形態では、スクリプト冒頭で読み取った時点で既に `1` だった。

### 子プロセス `cat` が親より長く生存しないことの確認

`Bun.spawn(["cat"], { stdin: "pipe" })` で子プロセスを起動した bun に SIGKILL を送ると、子は stdin の EOF で終了した（`kill -0` は SIGKILL 前に成功、`caffeinate -w <子の pid>` 完了後は失敗）。

### 修正前後の比較（5 ファイル: 上の 4 ファイル + `network-wake-integration.test.ts`）

| 起動形態 | 修正前 | 修正後 |
|---|---|---|
| 親が先に終了 | 62 pass / 5 fail | 67 pass / 0 fail |
| 親が生存 | （未実行） | 67 pass / 0 fail |
| 2 プロセス並走（片方を `&`）、3 回 | （未実行） | 6 run とも 67 pass / 0 fail |

修正前に失敗した 5 件:

- `agents`: 「$HOME/.claude* のうちディレクトリのみ読み、regular file の ~/.claude は除外される」
- `send-message`: 「a session id reaches every run of the session」（15 秒タイムアウト）
- `send-message`: 「a result spells the session's directory as a realpath; the sender's own id is not sent to」
- `send-message`: 「a run refusing while another takes it is delivered; every run refusing is refused」
- `op-http`: 「sends to the session `to` names, as the asking process's session, and lists them」
