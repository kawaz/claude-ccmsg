# launch で起動したセッションが daemon 起動元セッションの `TMPDIR` を引き継いでいた問題

- Date: 2026-11-20
- 対象: ccmsg v0.293.0 の daemon と CLI、Claude Code 2.1.328、macOS (Darwin 25.5.0)
- 動機: 2026-11-20 11:01 に launch で起動した業務面 (サンドボックス保護対象) のリポジトリセッションで、`TMPDIR` が起動先ではなく統括セッションのディレクトリ (`~/.local/share/repos/github.com/kawaz/claude-ccmsg/main/tmp.local/b74279ed-…/`) を指していた。そのためサンドボックスから書き込めず `mktemp` と `git commit` が `Operation not permitted` で失敗した (報告のみ、再現手順なし)。一方、前日夕方に個人面リポジトリへ launch したセッションの `TMPDIR` は `<cwd>/tmp.local/<自セッション ID>/` で正常だった

## 判明した事実

### (a) daemon は起動トリガとなったセッションの環境を引き継ぐ

- CLI が daemon を起動する経路は `packages/cli/src/client.ts` の `spawnDaemon` 1 箇所のみで、`Bun.spawn(..., { env: process.env })` を呼んでいた。`ensureDaemon` が未接続時や daemon が CLI より古い場合 (newer-wins による入れ替え) にここを通る
- `just push` の末尾 `_local-daemon-upgrade` は、plugin cache 最新版の `bin/ccmsg peers` を実行する。`peers` は `ensureDaemon` を通るため、バージョンが上がっていれば旧 daemon を停止し、`push` を実行したセッションのシェル環境で新 daemon を spawn する
- 稼働中の daemon (pid 13322、2026-11-19 15:33:47 JST 起動、v0.293.0、`daemon.log` の `listening ... (v0.293.0)` と同時刻) の環境変数を `ps -E` で確認すると、統括セッションの環境がそのまま残っていた
  - `TMPDIR=~/.local/share/repos/github.com/kawaz/claude-ccmsg/main/tmp.local/b74279ed-…/`
  - `CLAUDE_CODE_SESSION_ID=b74279ed-…`、`PWD=…/claude-ccmsg/main`、`CLAUDE_CONFIG_DIR=~/.claude-personal`
  - Claude Code がセッション子プロセスへ付与する変数 (`CLAUDECODE`、`CLAUDE_PID`、`CLAUDE_CODE_MESSAGING_TOKEN` 等) もすべて含まれていた (これは issue `2026-11-20-daemon-env-carries-spawning-session-identity` として分離)
- 2026-11-19 13:16〜15:33 JST に daemon は 8 回入れ替わっており (`daemon.log` の `graceful shutdown (upgrade)`)、統括セッションはその間 `just push` を実行していた。現 daemon が統括セッションの環境を持つことは上記観測で確認済み。それ以前の入れ替え時の環境はプロセスが残っていないため未確認

### (b) セッションの `TMPDIR` は起動ラッパーが付与しており、面によって付与しない

- Claude Code 本体、`~/.claude-personal/settings.json`、`~/.claude-emrd/settings.json` (`env` に `TMPDIR` なし)、`~/.local/bin`、`~/bin` を調査した結果、`TMPDIR` を設定しているのは launch の起動コマンドである `~/bin/itumono-run-claude.sh` のみだった
- 同ラッパーは、個人面などのリポジトリ (`BIN_CLAUDE == claude`) かつ diskdrift が有効な場合にのみ、`<cwd>/tmp.local/<session id>` を diskdrift のディレクトリへの symlink にし、`export TMPDIR=<cwd>/tmp.local/<session id>/` を設定する。この際、既存の `TMPDIR` は参照せず上書きする
- 業務面 (業務用アカウントおよび業務先 owner のリポジトリ) では `claude` を Seatbelt (`sandbox-exec`) ラッパースクリプトへ差し替え、`TMPDIR` を設定しない (「その面のスクリプトが独自に用意する」旨のコメントがあるが、実スクリプトは `TMPDIR` を操作していない)。結果として引き継いだ `TMPDIR` がそのまま `claude` に渡る
- 業務面サンドボックスのプロファイルは個人面 owner のリポジトリ (`repos/github.com/kawaz/` 配下) の読み書きを deny し、`/private/var/folders` と `/private/tmp` を許可している。統括セッションのディレクトリは個人面リポジトリ配下にあるため書き込み不可となる (具体的にどのルールに該当したかは未確認)

### (c) launch で起動したセッションに daemon の `TMPDIR` が渡っていた

- daemon は起動コマンドへ自身の環境を `buildLaunchEnv` (`clean_env` / `keep_env`) でフィルタして渡す。kawaz の設定では `clean_env` に `CLAUDE*` 等が指定されているが `TMPDIR` は含まれない (既定の `clean_env` は空)
- 2026-11-20 11:01 に起動したセッション (`session_launch` ログ: `by=725686d9-… cwd=<業務面リポジトリ>/main session_id=d9c3534d-…`) の端末プロセス (`hyoui run --detached`、pid 56947) の環境を確認したところ、`TMPDIR=~/.local/share/repos/github.com/kawaz/claude-ccmsg/main/tmp.local/b74279ed-…/`、`CLAUDE_CONFIG_DIR=~/.claude-emrd` であり、daemon の `TMPDIR` と一致した
- 業務面の端末プロセスで残存していた 9 件 (2026-11-12〜19 12:41 JST 起動) の `TMPDIR` は、いずれも `/var/folders/dh/…/T/` (`getconf DARWIN_USER_TEMP_DIR` と同一) だった。うち 2026-11-19 12:24 と 12:41 JST の 2 件は `daemon.log` の `session_launch` と時刻・cwd が一致しており daemon 経由の起動である。業務面ラッパーは `TMPDIR` を設定しないため、当時の daemon の `TMPDIR` が OS 既定値だったことになる (残り 7 件の起動経路は未確認)
- `daemon.log` 上、業務面への launch は 2026-11-19 12:54 JST 以降、当日 11:01 まで発生していない。daemon の入れ替わりは 11-19 13:16 JST から始まっており、その間に daemon の `TMPDIR` が統括セッションのディレクトリへ切り替わった

### 個人面の対照セッションが正常だった理由

- 2026-11-19 17:54 JST に個人面リポジトリへ launch したセッション (`7120604b-…`) も、同じ daemon (統括の `TMPDIR` を保持) から起動されていた。それでも端末プロセスの `TMPDIR` は `…/workboard-personal/main/tmp.local/7120604b-…/` で正しかった
- 個人面ではラッパーが引き継いだ `TMPDIR` を無条件に上書きするため daemon 側の値が消える一方、業務面では上書きしないため daemon の値が残る。違いは起動ラッパー側の面分岐にあり、daemon 側はどちらにも同じ値を渡していた

### 添付ファイルの格納先も統括ディレクトリに向いていた

- 添付ファイルの格納先は daemon の `TMPDIR/claude-ccmsg-<uid>/attachment/` (DR-0015 §2.1)。統括セッションのディレクトリ配下 (`claude-ccmsg-501/attachment/`) に 2026-11-19 17:33 の添付が 11 件存在し、OS 既定の一時ディレクトリ (`/var/folders/…/T/claude-ccmsg-501/attachment/`) にはそれ以前の 23 件があった。統括ディレクトリが diskdrift の期限で消えると添付も失われ、さらに業務面サンドボックスのセッションからは参照できない状態になっていた

## 修正内容

- `packages/daemon/src/user-temp-dir.ts`: OS のユーザ別一時ディレクトリを返す `userTempDir()` (macOS では空環境で `/usr/bin/getconf DARWIN_USER_TEMP_DIR` を実行、他 OS では `undefined`) と、環境変数の `TMPDIR` を置換する `withTmpdir()` を追加
- daemon 起動 (`spawnDaemon`): 環境を `withTmpdir(process.env, userTempDir())` に変更した。これにより呼び出し元セッションによらず daemon の `TMPDIR` は `/var/folders/…/T/` となり、添付格納先もそこへ戻る (DR-0002 §2)
- launch (`launchSession`): `buildLaunchEnv` の結果に対して `TMPDIR` を `userTempDir()` へ置換し、その上に `CCMSG_LAUNCH_REQUESTED_BY` を設定するよう変更した (`clean_env` / `keep_env` の対象外。DR-0018 §3.1・§3.5、launch-command の「環境変数」)。daemon を手動 (`ccmsg daemon run`) で起動した場合でも、daemon の `TMPDIR` が起動コマンドへ渡ることはない
- 単なる削除ではなく OS 既定値への置換とした理由: `TMPDIR` を設定しない起動コマンド (業務面ラッパーや組み込み起動コマンド) のセッションが、事故前と同じ `/var/folders/…/T/` で動作するようにするため。削除すると macOS では共有の `/tmp` にフォールバックし、通常のログイン端末で起動したプロセスと環境が異なってしまう
- テストで回帰を固定
  - `packages/cli/test/daemon-spawn-env.test.ts`: `TMPDIR` をセッション固有ディレクトリ風の値にして `ensureDaemon` で daemon を spawn し、OS から稼働プロセスの環境 (`ps eww` / `/proc`) を読んで `TMPDIR` が呼び出し元ではなく `userTempDir()` であることを検証。修正前のコードで失敗することを確認済み
  - `packages/daemon/test/session-launcher-integration.test.ts`: daemon の `TMPDIR` がセッション固有値の状態で、起動コマンドが受け取る `TMPDIR` が `userTempDir()` (非対応 OS では未設定) であることを検証。`keep_env: ["TMPDIR"]` / `clean_env: ["TMPDIR"]` いずれでも同様。修正前のコードで失敗することを確認済み
  - `packages/daemon/test/user-temp-dir.test.ts`: macOS で `userTempDir()` が `getconf` の値と一致し、所有者限定ディレクトリかつテスト用 `TMPDIR` と異なることを検証。あわせて `withTmpdir` の置換・削除・追加動作を検証

## 未確認事項

- 修正後に実際に業務面セッションを launch し、`mktemp` と `git commit` が成功すること (実セッションは起動していない。修正版 daemon の本番適用は次リリース後)
- 本番 daemon 入れ替え後に新 daemon の `TMPDIR` が `/var/folders/…/T/` になること (本番 daemon には未操作。上記 CLI テストで同一 spawn 経路を実プロセス検証済み)
- Linux で `TMPDIR` を外した daemon の添付先が `/tmp/claude-ccmsg-<uid>/` となる場合の挙動 (共有 `/tmp` で他ユーザが先に同名ディレクトリを作成済みになりうる点)。kawaz 環境は macOS のみのため未確認

## 実用的な示唆

- 長寿命プロセスをたまたま呼び出したプロセスの環境で起動すると、呼び出し元セッション固有の環境変数がその寿命全体にわたって残留し、すべての子プロセスへ伝播する。`TMPDIR` は常に設定されているため「未設定なら補う」方式では防げず、起動側で適切な値へ明示的に置換する必要がある
- 起動ラッパーが面ごとに環境構築を分岐している場合、特定の面だけ daemon の環境変数が素通りするリスクがある。面ごとの分岐で片方にだけ `TMPDIR` 設定が抜けていないか、ラッパー側でも点検する価値がある
