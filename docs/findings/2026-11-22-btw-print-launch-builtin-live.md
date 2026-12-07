# 組み込み起動コマンドの print モードで起動した btw fork のキャッシュとキャンセル (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330、ccmsg [DR-0064](../decisions/archive/DR-0064-btw-through-launch-command.md) 実装 (段 1〜5) 後の組み込み起動コマンド (`packages/daemon/src/default-launch-command.sh`)
- 動機: DR-0064 の「測ること」のうち、組み込み起動コマンドで検証可能な 2 項目を確認する。(1) btw の fork を起動コマンドの print 起動へ切り替えても元セッションの prompt cache を読めるか、(2) キャンセル時のプロセスグループ SIGTERM が `claude` に届いて停止するか。ユーザ独自の起動コマンド (sandbox ラッパー・信頼判定を含む、1〜3) 経由は未計測
- 方法:
  - 認証済みの通常 config dir を使用し、リポジトリ外の一時ディレクトリ (`git init` 済みの空ディレクトリ) を cwd とした。計測側セッションの環境変数のうち子セッション扱いさせるもの (`CLAUDE_CODE_CHILD_SESSION` 等 7 件) は `env -u` で除去し、daemon と同じく `TMPDIR` を OS ユーザ別一時ディレクトリへ、`CCMSG_LAUNCH_REQUESTED_BY=user` を付与した
  - fork 元セッション S は `echo "3 つの果物の名前を挙げて" | claude -p --model haiku --output-format json` で作成した (S のリクエストは `cache_creation_input_tokens` 61,043)
  - fork は daemon が `btw_ask` で生成するのと同一形式の入力 (`resume` S、`fork_session`、新 `session_id`、`print` と print オプション、`model: claude-haiku-5-5`、`prompt`) を `zsh -f default-launch-command.sh` の標準入力へ渡して起動した。`PATH` に `direnv` が存在するため組み込みコマンドは `direnv exec .` を経由する (cwd に `.envrc` はなし)
  - キャンセル検証は、daemon と同様に独自プロセスグループで起動 (`Bun.spawn` の `detached: true`) し、標準出力に最初の `text_delta` が出たタイミングでプロセスグループへ SIGTERM を送信した。グループ内の残存プロセスは `ps -A -o pid=,pgid=,comm=` で確認した

## 判明した事実

### 1. prompt cache

| 起動方法 | 終了コード | 標準出力 | `init` の `session_id` | `cache_read_input_tokens` / `cache_creation_input_tokens` | 応答 |
|---|---|---|---|---|---|
| 組み込み起動コマンドの print 起動 | 0 (全体 2.8 秒) | JSON 行のみ (`system` 2、`stream_event` 8、`assistant` 1、`result` 1。非 JSON 行は 0) | 入力の `session_id` | 61,043 / 420 | `みかんです。` |

- **fork は S のキャッシュをすべて読み取った** (`cache_read_input_tokens` が S の作成分 61,043 と完全一致)。`init` の `model` は `claude-haiku-5-5`
- 起動コマンド自身の出力は標準出力に混入せず、stderr も空だった
- fork の transcript は作成されなかった (config dir の `projects/<cwd slug>/` には S の transcript のみ)

### 2. キャンセル

| # | 起動 PID | SIGTERM 前のプロセスグループ | SIGTERM 後 | 終了コード | `result` |
|---|---|---|---|---|---|
| T1 | 76935 | `claude` 1 個、pid = 起動 PID (`ps -g <pid>` で確認。macOS の `ps -g` 仕様が未確認のため T2 で再計測) | fork の session id を argv に持つプロセス (`pgrep -f`) なし | 143 | なし |
| T2 | 78651 | `claude` 1 個 (pid = pgid = 起動 PID) | グループ内プロセス 0 | 143 | なし |

- **組み込みコマンドは `claude` を `exec` しており、daemon が起動したプロセスがそのまま `claude` だった** (`direnv exec .` 経由でも PID は変化しない)。グループ内には `claude` のみが存在した
- **プロセスグループへの SIGTERM で `claude` が正常停止した**: 最初の差分受信から約 0.6〜0.8 秒で終了コード 143 で終了し、グループ内にプロセスは残らなかった。`result` 行は出力されない (daemon 側でキャンセル済み btw を `canceled` に遷移させる)

## 実用的な示唆

- 組み込み起動コマンド経由の btw も、従来の組み込み btw コマンドと同様に元セッションの prompt cache を再利用でき、プロセスグループ SIGTERM によるキャンセルも機能する
- ユーザ独自の起動コマンドでラッパーを挟む場合は、`claude` を同一プロセスグループ内のフォアグラウンドで実行し、標準出力に余分な出力を混ぜないこと (DR-0064 §3) を各ラッパーで別途確認する必要がある (未計測)
