# DR-0077 段 1 (watch の子プロセス) の実機確認 — Claude Code 2.1.341

## 目的

[DR-0077](../decisions/DR-0077-watch-tool.md) §15 の「残さない」を実機で確かめる。hooks module が `$.process.open` で開いた `ccmsg sidecar watch` に `cmd` を実行させている時に、Claude Code の `/exit`・SIGKILL・plugin の hot reload のそれぞれで、`cmd` の shell とそれがバックグラウンドに回したプロセス、および watch の子プロセス自身が残らないことを確認する。

## 環境

- Claude Code 2.1.341、macOS 26 (arm64)、Bun 1.4.4
- 試験セッション: リポ外の一時ディレクトリに作った `CLAUDE_CONFIG_DIR` (利用者の `settings.json` から `apiKeyHelper` と `env` の `ANTHROPIC_*` を除いたもの、trust・onboarding 済みの `.claude.json`、未ログイン)。専用 socket の tmux の中で `env -i` から `claude --name "🤖ccmsg-verify-watch-child" --plugin-dir <試験用 module> --debug` を起動した。`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` は一時ディレクトリを指す
- 試験用 module: `session.start` (起動時と reload 時) ごとに、`$.process.run` で FIFO を作り、`$.process.open` で作業 workspace の `bin/ccmsg sidecar watch` を開いて、次の `cmd` の `start` を 1 行送る。子の標準出力は `$.process.read` で読んでファイルに書き出す

```sh
exec 3>'<FIFO>'; sleep 1000 & echo $! >&3; echo $$ >&3; echo ready >&3; echo hello; sleep 1000
```

- 判定: FIFO を開いているのは `cmd` の shell と、それが起動した 2 つの `sleep` (fd 3 を継ぐ) だけである。外から `cat <FIFO>` を走らせ、その終了 (EOF) を「最後の 1 つが消えた時刻」とした。EOF の後に `ps -p` で Claude Code・watch の子プロセス・shell・バックグラウンドの `sleep` の pid を引き、行が無いことを確かめた

## 結果

| 契機 | 回数 | 契機から FIFO の EOF まで | EOF の後の `ps` |
|---|---|---|---|
| `/exit` | 2 | 32 ms、31 ms (`/exit` の送信から) | Claude Code・watch の子プロセス・shell・`sleep` のどれも無い |
| Claude Code の SIGKILL (`kill -9`) | 2 | 14 ms、14 ms (`kill` から) | 同上 |
| hot reload (`--plugin-dir` の module を編集) | 2 | 7 ms、6 ms (debug log の `hooks module ... reloaded` の行から) | 前の読み込みの watch の子プロセス・shell・`sleep` は無い。Claude Code は生きており、reload 後の `session.start` が新しい子を開いた |
| 全部の module の読み込み直し (下記) | 1 | 48 ms (debug log の `hooks module ... loaded` の行から) | 前の読み込みの watch の子プロセス・shell・`sleep` は無い |

- watch の子プロセスは Claude Code を親とし、自身の process group を率いる。`cmd` の shell は別の process group (shell の pid) を率い、バックグラウンドの `sleep` もその group に入っていた (`ps -o pid,ppid,pgid`)
- 起動直後の `started` と、`cmd` の標準出力の `hello` の `message` (`boundary: "line"`) が module に届いた
- hot reload の 2 回目の後に、reload 後の読み込みが開いた子を SIGKILL の 2 回目、1 回目の後のものを `/exit` の 2 回目に使った

### 隔離の手順で起きたこと

- 利用者の `settings.json` の `extraKnownMarketplaces` と `enabledPlugins` により、隔離した config dir に marketplace の clone と plugin の install が起動中のセッションの裏で走った。install が終わった時点で全部の hooks module が読み込み直され (上の表の最後の行)、その時に試験用 module の子と `cmd` は消えた。以降のセッションでは install 済みの plugin (配布版の ccmsg を含む) が起動時から読み込まれた
- 配布版の ccmsg の module は、環境変数の指す一時ディレクトリに daemon を起こした。その daemon の log に名乗ったのは試験セッションの 5 つのプロセスだけで、HTTP の既定の port は使用中で bind できなかった。各回の後に、同じ環境変数を付けた `ccmsg daemon stop` で止めた

## 判明した事実

- `$.process.open` の子は、`/exit`・Claude Code の SIGKILL・hot reload・全部の module の読み込み直しのどれでも終わり、watch の子プロセスはそれを受けて `cmd` の process group (バックグラウンドに回したものを含む) を止めてから終わる。どの契機でも 50 ms 以内に `cmd` のプロセスは残らなかった
- 試験用の config dir に利用者の `settings.json` を写すと、`extraKnownMarketplaces` と `enabledPlugins` で plugin の install と全部の module の読み込み直しが起動後に起きる。module の子プロセスの寿命を見る確認では、この読み込み直しが契機の 1 つとして混ざる

## 未確認事項

- module の unload で、Claude Code が子に何を送るか (標準入力を閉じるか、signal か)。どちらでも子は group を止めて終わる作りであり、結果は上の表のとおり
- `$.process.open` で同時に開ける子の数の上限 (DR-0077「実装の時に確かめること」、段 3 で確かめる)
- `cmd` が `setsid` 等で自分の process group を抜けたプロセスは、watch の子プロセスの停止の対象外である (DR-0077 §15)
