# upgrade で起動した daemon と launch_command の環境（trust ダイアログ自動承認が効かない件）

`launch` で新規 cwd にセッションを起動すると、launch command（kawaz の `~/bin/itumono-run-claude.sh`）の trust ダイアログ自動承認が効かずに停止することがある。停止したのは plugin 更新の upgrade（`graceful shutdown (upgrade)`）で起動した daemon のみで、`ccmsg daemon restart` で再起動した daemon では成功した。upgrade 経路で daemon が継承する環境が異なるのではないかという仮説を、隔離 daemon で検証した（2026-11-04、ccmsg v0.212.0、claude v2.1.318、hyoui 0.16.4、macOS）。

## 結果の要約

- upgrade 経路と restart 経路はどちらも同じ `spawnDaemon`（`packages/cli/src/client.ts`）を通る。daemon が継承するのは spawn した CLI の `process.env` であり、stdio は 3 本とも `/dev/null`、`detached: true` で独自の process group、制御端末なし。経路による差分は「どのプロセスが spawn したか」による env のみである
- 隔離 daemon を 3 経路（シェル / upgrade / `just` の upgrade レシピ）で起動し、launch を各 6 回（うち 3 回は業務面の sandbox-exec ラッパー経由の claude）実行した。起動 31 分後の (c) で実行した 6 回、daemon を介さない直接実行 12 回と合わせて全 36 回で自動承認が通った。仮説の差分（env / stdio / process group / tty）では失敗が再現しない
- 実 daemon の記録では、停止した daemon（11-04 05:00:30 の upgrade）と成功した daemon（11:33:19 の restart）はいずれも同じ Claude Code セッションの Bash tool から起動されていた（前者は `just push` の `_local-daemon-upgrade`、後者は `ccmsg daemon restart`）。`just` を挟んでも daemon の env キーは増えない（下の (c)）。「upgrade 経路だから env が違う」という仮説は観測と合わない
- 停止した launch はいずれも、罫線待ち（5 秒）ではなく最後の Yes 送信（`key:Down` → `wait:"❯ Yes, I trust"` を 2 秒）で抜けている。`key:Down` を送ってもカーソルが `No, exit` から動かなかった
- 罫線が描画された直後の `key:Down` は、claude が入力を受け付け始める前だと破棄される（後から処理されるのではなく、2 秒待っても `❯ No, exit` のまま）。罫線直後に送信すると、sandbox-exec ラッパー経由の claude では 15 回中 12 回、素の claude では 40 回中 3 回破棄された。50 ms 待つとすべて成功した（5 節）。停止した launch の画面（Down が効かず `❯ No, exit` のまま）と一致する
- `wait:"❯ No, exit"` を Down の前に挟んでも防げない（選択肢は罫線と同じ描画で出るため、15 回中 12 回破棄された）。Down を送って `❯` が Yes に移るのを短時間待ち、No のままなら再送する方式では 15 回すべて成功した
- 実 daemon で停止した回が毎回破棄された理由（罫線から送信まで 0.1〜0.2 秒あったのに、入力受付開始がそれより遅れた理由）は未特定。daemon の起動経路差は再現試験で現れていない。実データで失敗と成功を分けている要素は、現時点では daemon 起動からの経過時間（失敗は起動 31〜88 分後、成功は起動 30 秒以内）のみだが、標本数が少ない

## 1. daemon が継承するもの（隔離 daemon、3 経路）

隔離 daemon は `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` / `CCMSG_HTTP_BIND` を一時ディレクトリに向けて起動した。env は `ps -E`、stdio は `lsof -d 0,1,2`、process group / session / tty は `ps -o pid,ppid,pgid,sess,tty` で確認した。

| 経路 | 起動方法 | ppid | pgid | tty | fd 0 / 1 / 2 | env キー数 | `CLAUDE*` / `ANTHROPIC_*` / `AI_AGENT` |
|---|---|---|---|---|---|---|---|
| (a) シェル | `hyoui run --login` のログインシェル（PTY あり）から `bin/ccmsg daemon restart` | 1 | 自分 (= pid) | なし | `/dev/null` ×3 | 44 | 1 (`CLAUDE_CONFIG_DIR`) |
| (b) upgrade | v0.211.0 の daemon を立て、Claude Code の Bash tool（TTY なし、`CLAUDE_CODE_*` 付き）から v0.212.0 の `bin/ccmsg peers` | 1 | 自分 | なし | `/dev/null` ×3 | 94 | 23 |
| (c) upgrade (`just`) | (b) と同条件で `just _local-daemon-upgrade > file 2>&1`（plugin cache の v0.212.0 で `peers`） | 1 | 自分 | なし | `/dev/null` ×3 | 94 | 23 |

- (b) と (c) の env はキーが同一で、値の差は `PWD` と `SHLVL` のみ
- (a) と (b) の違いは env のみ。(b) にだけあるのは Claude Code セッション由来の変数（`CLAUDE_*` / `ANTHROPIC_*` / `AI_AGENT`、`DIRENV_*`、`GHOSTTY_*`、`TERMINFO`、`TERM_PROGRAM*`、`TMPDIR`、`GIT_EDITOR`、`JJ_EDITOR` ほか launchd 由来の変数）。(a) は `hyoui run --login` の最小 env から始まったログインシェルのため launchd 由来の変数を持たない
- 実 daemon（11:33:19 の restart）も同じ構成: ppid 1、独自の process group、tty なし、stdio は `/dev/null`、env に `CLAUDE_PID`（起動元セッションの pid）を含む Claude Code セッション由来の変数

## 2. launch command に渡る環境と結果

launch command には `~/bin/itumono-run-claude.sh` の計測用複製を使用した。元スクリプトとの違いは、(1) ROOT を一時ディレクトリに向ける、(2) remote / gh の信頼チェックを省略する、(3) `CLAUDE_CONFIG_DIR` を隔離 config dir（onboarding 済み、trust 未登録）に固定する、(4) 各段の結果（`hyoui input` の rc と stderr、screen dump、env、fd、tty）を記録して失敗しても抜けない、の 4 点。cwd は毎回新しい空の git repo（trust 未登録 = ダイアログが出る条件）。`clean_env` / `keep_env` は実 config と同じ。

| 経路 | claude | 回数 | 罫線（5 秒以内） | tail10 に `Quick safety check` | Yes 送信 |
|---|---|---|---|---|---|
| daemon なし（Bash tool から直接） | `claude` | 6 | 6 | 6 | 6 OK |
| daemon なし（Bash tool から直接） | sandbox-exec ラッパー | 6 | 6 | 6 | 6 OK |
| (a) シェル | `claude` | 3 | 3 | 3 | 3 OK |
| (a) シェル | sandbox-exec ラッパー | 3 | 3 | 3 | 3 OK |
| (b) upgrade | `claude` | 3 | 3 | 3 | 3 OK |
| (b) upgrade | sandbox-exec ラッパー | 3 | 3 | 3 | 3 OK |
| (c) upgrade (`just`) | `claude` | 3 | 3 | 3 | 3 OK |
| (c) upgrade (`just`) | sandbox-exec ラッパー | 3 | 3 | 3 | 3 OK |
| (c) を起動 31 分後に再実行（隔離 daemon は他セッションなし） | `claude` | 3 | 3 | 3 | 3 OK |
| 同上 | sandbox-exec ラッパー | 3 | 3 | 3 | 3 OK |

- launch command 自身: tty なし、独自の process group（daemon の `detached: true`）、stdin は daemon が JSON を書き込んだ unix socket、stdout / stderr は daemon への pipe。(a) と (b) で同一
- launch command の env は daemon の env から `clean_env` を除いたもの。(a) と (b) の差は 1 節の表の env 差分のうち `clean_env` に該当しないもの（`DIRENV_*`、`GHOSTTY_*`、`TERMINFO`、`TMPDIR` ほか）。いずれでも成功する
- (b) では daemon の env に `DIRENV_DIFF`（起動元セッションの cwd の `.envrc`）が残るため、`.envrc` のない cwd で `direnv exec .` するとその分が外れる。hyoui と claude の動作には影響しなかった
- `DIRENV_IN_ENVRC=1`（Claude Code セッションの env に含まれる）があっても `direnv exec .` は `.envrc` を読み込む（有無の両方で確認）
- 画面サイズは 80×24（`hyoui run --detached` の既定）。ダイアログの選択肢は `❯ No, exit` / `Yes, I trust this folder` の順で、`No` が初期選択。スクリプトは Down 1 回 → `❯ Yes, I trust` を待って Enter で通過する

## 3. 実 daemon で停止した launch の記録

`daemon.log` の `session_launch` 行と、launch を依頼したセッションの transcript にある tool 呼び出し・応答の時刻から整理した。

| 時刻 (UTC) | daemon | daemon 起動からの経過 | ダイアログ | launch 所要（呼出 → 応答） | stderr | 結果 |
|---|---|---|---|---|---|---|
| 11-04 05:31:40 | 05:00:31 の upgrade | 31 分 | 出る | 3.23 s | direnv の 2 行のみ (128 B) | 停止 |
| 11-04 06:27:19 | 同上 | 87 分 | 出る | 3.22 s | 同上 | 停止 |
| 11-04 06:28:20 | 同上 | 88 分 | 出る | 3.19 s | 同上 | 停止 |
| 11-04 09:09:30 | 同上 | 249 分 | 出ない (resume) | 1.77 s | 同上 (130 B) | 正常 |
| 11-04 11:32:49 | 11:32:35 の restart | 14 秒 | 出る | 1.66 s | 計測版の各段 (354 B) | 成功 |
| 11-04 11:33:37 | 11:33:19 の restart | 18 秒 | 出る | 1.36 s | direnv の 2 行のみ (128 B) | 成功 |

10-28 の 2 回（07:18:32 / 07:30:49）は 06:38:40 の upgrade で起動した daemon で、起動から 40 分 / 52 分後だった。この 2 回の所要時間は未確認。

どの段階で抜けたかの切り分け:

- 罫線待ち（`hyoui input --timeout 5s … "wait:────────" || exit 0`）がタイムアウトすると、hyoui は stderr に `hyoui: input: spec[0]: wait: timeout (pattern=…)` を出力する（実機で確認）。この行は stderr を捨てていないため、停止回の stderr が direnv の 2 行のみであれば罫線待ちは通過している
- tail10 に `Quick safety check` がない、または `❯` / `Yes` の行が取得できない分岐はその場で `exit 0` するため、所要時間は成功回と変わらない（resume の 1.77 s が近い）
- 停止した 3 回は成功回より 1.6〜1.9 秒長い。Yes 送信（`hyoui input --timeout 2s … key:Down wait:"❯ Yes, I trust" key:Enter 2>/dev/null || exit 0`）の待ちが 2 秒でタイムアウトした場合の所要時間と一致する
- 06:27 の回では、launch を依頼したセッションが 0.25 秒刻みで画面を監視していた。ダイアログは launch 呼び出しから 1.1 秒後には表示されており、その後 10 秒間カーソルは `No, exit` のまま動かなかった。06:28 の回では、応答の 4 秒後に同じ `key:Down wait:"❯ Yes, I trust" key:Enter` をそのセッションの Bash から送ると通過した

つまり停止した回は、ダイアログ描画後に送った `key:Down` が選択を動かさなかったことになる。送ったキーが claude に届かなかったのか、届いた上で破棄されたのかは判別できていない。

同じ時間帯（06:24〜06:31）に、同じスクリプトの複製を launch 依頼元セッションの Bash から直接実行したところ、ダイアログが出た 7 回はすべて通過した（env を daemon 経由の claude に揃えた回、`setsid` した回を含む）。停止したのは、その時点で稼働していた daemon 経由の実行のみだった。

## 4. 除外した候補

| 候補 | 確認内容 | 結果 |
|---|---|---|
| upgrade 経路の env / stdio / process group / tty | 1・2 節の表 | 経路差で失敗は再現しない。停止した daemon と成功した daemon は同じセッションの Bash から起動している |
| daemon が sandbox（sandbox-exec）内で起動した | `sandbox_check(pid)` で、停止した daemon が 05:04 に起動したセッションの claude を確認すると sandbox 外（子は sandbox を継承するため daemon も外） | 除外 |
| hyoui の state root が `hyoui run` と `hyoui input` で食い違う | hyoui 0.16.4 は `HYOUI_NAMESPACE` を読まず、root は `HYOUI_STATE_DIR` か `$XDG_STATE_HOME/hyoui`。スクリプトは両実行前に `HYOUI_*` を削除する | 除外（食い違うなら `hyoui input` が stderr に出力する） |
| 画面サイズにより tail10 からダイアログ見出しが外れる | `--detached` は既定 80×24、新規セッションに自動 attach して resize するクライアントはいない | 除外（所要時間とも合わない） |
| daemon が実行中に `process.env` を書き換える | `packages/` を検索、書き換えは testkit のみ | 除外 |
| Bun / nix の切り替え | 10-14 以降 nix profile の切り替えなし、bun は 1.4.2 | 除外 |

## 5. 罫線直後に送ったキーの取りこぼし

daemon を介さず、Bash tool から `hyoui run --detached` で claude（隔離 config dir、新規の空 git repo）を起動し、`hyoui input --timeout 5s <id> "wait:────────"` が返ってから指定時間後に `hyoui input --timeout 2s <id> key:Down "wait:❯ Yes, I trust"` を送信した。破棄された回は 2 秒後の画面でも `❯ No, exit` のままだった。

| claude | 罫線から Down までの待機 | 回数 | `❯` が Yes に移動 | 破棄された |
|---|---|---|---|---|
| `claude` | 0 | 40 | 37 | 3 |
| `claude` | 50 ms | 10 | 10 | 0 |
| `claude` | 100 ms | 10 | 10 | 0 |
| `claude` | 200 ms | 10 | 10 | 0 |
| sandbox-exec ラッパー | 0 | 15 | 3 | 12 |
| sandbox-exec ラッパー | 50 ms | 15 | 15 | 0 |

送信方法の比較（sandbox-exec ラッパー、罫線直後）:

| 送信方法 | 回数 | 成功 |
|---|---|---|
| `wait:"❯ No, exit"` → `key:Down` → `wait:"❯ Yes, I trust"`（2 秒） | 15 | 3 |
| `key:Down` → `wait:"❯ Yes, I trust"`（300 ms）、`❯ No, exit` のままなら再送（最大 10 回） | 15 | 15（送信は計 26 回） |

- 罫線と選択肢は同じ描画で出力されるため、`❯ No, exit` を待っても入力受付の開始は待てない
- 受付前のキーはキューされず破棄される。再送すれば 2 回目以降で通る
- launch command は罫線待ちの後に screen dump と grep を挟むため、この隔離環境では Down までに 50 ms 以上空き、2 節の launch は全件通過した。一方、実 daemon で停止した回は罫線から送信まで 0.1〜0.2 秒空いていたにもかかわらず破棄された（launch 依頼元セッションの観測）。実 config dir の claude では入力受付開始がそれ以上に遅れることがあるとは言えるが、なぜ該当 daemon 経由時だけ毎回遅れたのかは未特定

## 6. 次回の調査項目

停止した daemon を再起動する前に、その daemon 経由で以下を観測する。

- Yes 送信時の `hyoui input` の stderr と rc（現在は `2>/dev/null` で破棄している）、および送信直後と 2 秒後の screen dump
- 稼働中 daemon の `ps -E`（env）、`lsof -p`（fd 数と種別）、起動からの経過時間
- 同一 daemon で launch を複数回実行し、毎回停止するかの再現性
- 経過時間仮説を検証する場合は、restart 直後に通過を確認した実 daemon で 30 分以上経過してから再実行する（他セッションのない隔離 daemon では起動 31 分後でも 6 回全件通過した）

## 7. launch command 側への提案（kawaz のスクリプト、リポ外）

Yes 送信を「Down を送って `❯` が Yes に移動したことを確認してから Enter、`❯ No, exit` のままなら Down を再送する」リトライ方式に変更する。5 節の検証どおり、入力受付が遅れても数回の再送で通過する。選択肢が 3 つ以上の並びにも対応するなら、再送前に `❯` の行を再取得して残りの移動量だけ送信する。

併せて、Yes 送信の `2>/dev/null` を外して stderr を launch 応答に残し、自動承認できずに `exit 0` する分岐で当時の tail10 を stderr に出力しておけば、次回停止時にどの段階で抜けたかを応答ログだけで判別できる。
