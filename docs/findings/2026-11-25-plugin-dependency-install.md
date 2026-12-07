# プラグイン依存のインストール主体は Claude Code か launcher か (2026-11-25)

- Date: 2026-11-25 (19:00〜19:25 JST)
- 対象: ccmsg v0.422.0 (`main`)、Claude Code 2.1.332、macOS (Darwin 25.5.0)、bun 1.4.4
- 動機: issue [2026-11-25-who-installs-plugin-dependencies](../issue/archive/2026-11-25-who-installs-plugin-dependencies.md)。[DR-0032](../decisions/DR-0032-repo-split-protocol-first.md) §2.2-4 は「`claude plugin install` / `update` は依存をインストールしない」前提で launcher (`bin/ccmsg`) 側のインストール機構を採用しているが、公式ドキュメントおよびバイナリから Claude Code 側にも `bun.lock` を見て自動インストールする仕組みが存在することが判明した ([findings 2026-11-25-plugin-cache-versions](./2026-11-25-plugin-cache-versions.md))
- 方法:
  - 公式ドキュメント (plugin loading reference の「Node.js package dependencies」) を確認
  - Claude Code 2.1.332 バイナリから `claude plugin list` の出力文言周辺ロジックを解析 (minify JS のため定数・メッセージ文言で記述)
  - 一時ディレクトリ配下に隔離 config dir (`CLAUDE_CONFIG_DIR`) を 7 箇所作成し、`env -i` で `CLAUDE*`・`ANTHROPIC_*`・`HYOUI_SESSION_ID` と PATH 上の plugin cache `bin` を除去した環境で、marketplace 追加・plugin install・試験セッション起動・launcher 直接実行を検証
  - インストール実行主体は PATH 先頭に配置した `bun` ラッパーで特定 (呼び出しごとに時刻・cwd・引数・親プロセス 4 段を記録して本物の `bun` を exec。Claude Code は PATH からパッケージマネージャを呼ぶ仕様のため必ず経由する)
  - 試験セッションは `claude -p` を、リクエストを 15 秒 (初回のみ 45 秒) 保持後に 400 (初回 401) を返すモック API へ向けて起動 (その間に hooks module が読み込まれて動作)。ccmsg の state / config / data dir と HTTP ポートも一時ディレクトリへ分離し、sidecar が起動した daemon は各回終了時に停止

## 結論

- **Claude Code 2.1.332 は ccmsg の依存をインストールしない。DR-0032 §2.2-4 の前提は正しい**。Claude Code の自動インストール機構は `bun.lock` の `workspaces` がプラグインルート (`""`) 単一の場合に限られる。ccmsg の `bun.lock` は `packages/*` 6 個を含む計 7 workspace を持つため自動インストールの対象外となる (`claude plugin list` も `Note: The packages it lists were not installed, because its bun.lock does not list the plugin as its only workspace` と明示)
- **版キャッシュディレクトリの `node_modules` を入れているのは launcher のみ**。初回 launcher 実行時にインストールが走り、セッション起動時は hooks module が直後に呼ぶ `bin/ccmsg sidecar begin` 経由で入る (セッション前に launcher を直接実行すればその時点で入る)
- **現行 ccmsg 構成では launcher と Claude Code の二重インストールは起きない**。launcher の改修は不要
- 二重になりうるのは、ルート `package.json` から `workspaces` を外して `bun.lock` が単一 workspace になった場合 (`2026-11-25-plugin-cache-versions.md` の案 C 相当) であり、その構成へ変えると Claude Code 側が install / update / 未キャッシュ起動ごとに自動インストールするようになる

## 一次資料からの確認

### 公式ドキュメント (plugin loading reference)

「When the dependency install runs」:

> Claude Code installs the dependencies into the copied version directory each time it creates one:
>
> * When you install a plugin
> * When Claude Code updates a plugin to a new version
> * At session start when an enabled plugin isn't cached yet, such as on a new machine
>
> For a relative-path plugin loaded in place from a marketplace you added from a local path, Claude Code doesn't install the dependencies into the source directory. Install them there yourself, or from a hook into `${CLAUDE_PLUGIN_DATA}`.
>
> The install runs only when the plugin's root directory contains both a `package.json` and a supported lockfile.

「Limits on the dependency install」およびインストール先仕様:

> * **Registry packages only**: every dependency must be a registry package pinned in the lockfile to an exact version. A plugin with a git, GitHub, folder, workspace, or linked dependency gets no install.
> * **A separate install folder**: the package manager runs in a folder of its own that holds only a copy of the checked dependency list, so npm and Bun don't read the plugin's `.npmrc`, `.env`, or `bunfig.toml`. When the install succeeds, Claude Code moves the resulting `node_modules` into the plugin.

同節では `--frozen-lockfile` 相当・`--ignore-scripts`・60 秒タイムアウト、`You can't turn the automatic install off.` と明記されており、対象外や失敗時もプラグイン自体はロードされ `/plugin` や `claude plugin list` に note が表示される。

なおドキュメントの表現は「workspace dependency を持つプラグインは対象外」であり、ccmsg ルートの `package.json` 自体は `workspace:*` 依存を持たない (`packages/cli` と `packages/daemon` が持つ) ため、正確な判定基準はバイナリ解析で確定させた。

### バイナリ解析 (2.1.332)

`bun.lock` を検査する関数は以下の順でチェックし、該当すれば自動インストールをスキップする (カッコ内は note 文言):

1. JSON パース失敗 → `its bun.lock is not valid JSON`
2. `lockfileVersion` が 0 / 1 / 2 以外 → `its bun.lock is in a format this version of Claude Code does not read`
3. `patchedDependencies` が存在 → `it patches its dependencies (patchedDependencies), ...`
4. `workspaces` がオブジェクトでない、`workspaces[""]` がない、または `Object.keys(workspaces).length !== 1` → `its bun.lock does not list the plugin as its only workspace`
5. `packages` がない → `its bun.lock lists no packages`

ccmsg の `bun.lock` は `lockfileVersion: 1` で条件 2 を通過し、`workspaces` キーが `""`・`packages/cli`・`packages/daemon`・`packages/protocol`・`packages/testkit`・`packages/translate-helper`・`packages/webui` の 7 個あるため条件 4 でスキップされる。

## 観測結果

### 段 1: marketplace 追加と install 直後

| config dir | marketplace | bun ラッパー | 版ディレクトリ | `node_modules` | `packages/*/node_modules` | `.ccmsg-deps-installed` | Claude Code からの bun 呼び出し |
|---|---|---|---|---|---|---|---|
| `gh1` | GitHub (`kawaz/claude-ccmsg`) | なし | 19:03:03 | なし | なし | なし | (未記録) |
| `gh2` | GitHub | なし | 19:03:25 | なし | なし | なし | (未記録) |
| `gh3` | GitHub | あり | 19:09:50 | なし | なし | なし | 0 回 |
| `gh4` | GitHub | あり | 19:09:54 | なし | なし | なし | 0 回 |
| `loc1` | ローカル jj workspace | なし | 19:03:31 (キャッシュ複製) | なし (複製も元も) | なし | なし | (未記録) |
| `loc2` | 同上 | なし | 19:03:33 (同上) | なし (複製も元も) | なし | なし | (未記録) |

- GitHub 4 環境すべてで `claude plugin list` が上記 note を出力した
- `gh1`・`gh4` で続けて `claude plugin update ccmsg-v1@ccmsg-v1` を実行すると `already at the latest version (0.422.0)` となり、`node_modules` は生成されずラッパー記録も 0 回だった (対象外プラグインでは update 時の再試行も走らない)
- ローカル marketplace ではキャッシュ複製が作られるものの、`claude plugin list` は `Read from: <jj workspace>` を表示し、セッションの hooks module の `$.plugin.root` も元ディレクトリを指していた (仕様の「loaded in place」どおり)。一方 `installed_plugins.json` の `installPath` はキャッシュ複製を指していた

### 対照実験: Claude Code が自動インストールするプラグイン構成

ラッパーが Claude Code の自動インストールを検知できることを検証するため、ルートに `package.json` (`dependencies: { "valibot": "1.5.0" }`) と単一 workspace `""` のみの `bun.lock` (`lockfileVersion: 2`) を置いた最小 git リポジトリをローカル marketplace の `url` source (`file://`) で install した。

- ラッパー記録: `bun install --frozen-lockfile --ignore-scripts`、cwd は版ディレクトリ隣の `<version>.tmp~<hash>`、親プロセスは `claude plugin install`
- 版ディレクトリ作成が 19:10:16、配下の `node_modules` (`valibot` のみ) が 19:10:17 に生成され、`.tmp~` は消去されていた。別フォルダでルート `node_modules` のみ作成して移動する仕様どおりであり、インストール完了前から版ディレクトリ自体は存在していた

### 段 2・段 3: 試験セッションと launcher 初回実行

| config dir | 実行順 | `bun install` 呼び出し元 (ラッパー記録) | `node_modules` / `packages/*/node_modules` | マーカー |
|---|---|---|---|---|
| `gh1` | install → セッション (1 回目) | `bin/ccmsg sidecar begin` の launcher、cwd 版ディレクトリ、引数 `install --frozen-lockfile` (19:10:50) | 双方 19:10:50 | 19:10:53 |
| `gh1` | セッション (2 回目) | 呼び出しなし (`bun run .../index.ts sidecar begin` のみ) | 変化なし | 変化なし |
| `gh4` | install → update → セッション | `bin/ccmsg sidecar begin` の launcher (19:16:32) | 双方 19:16:32 | 19:16:32 |
| `gh3` | install → launcher 直接 (`bin/ccmsg version`) | `bin/ccmsg version` の launcher (19:16:21) | 双方 19:16:21 | 19:16:21 |
| `gh3` | 続けてセッション | 呼び出しなし | 変化なし | 変化なし |
| `gh2` | install → launcher 直接 | `bin/ccmsg version` の launcher (19:16:22) | 双方 19:16:22 | 19:16:22 |
| `loc1` | install → セッション | `bin/ccmsg sidecar begin` の launcher、cwd 元 jj workspace (19:19:48) | 元ディレクトリに双方 19:19:48 (キャッシュ複製にはなし) | 19:19:48 |
| `loc2` | 元の `node_modules` 削除 → セッション | 同上 (19:21:19) | 元ディレクトリに双方 19:21:20 (キャッシュ複製にはなし) | 19:21:20 |

- 全試行で `bun install` を呼んだのは launcher のみであり、Claude Code (`claude -p` や `claude plugin ...`) を親とする `bun install` は 0 回だった
- launcher による `node_modules` はルートに 13 項目、`packages/cli`・`packages/daemon`・`packages/protocol`・`packages/webui` 配下にも生成され、ルート `devDependencies` (`typescript` 等) も含まれていた (Claude Code の自動インストール形式とは明確に異なる)
- セッションの debug log に依存インストール関連の記載 (`bun.lock` / `node_modules` / `dependenc` / `only workspace`) は一切なかった

## 未確認事項

- 新バージョンへの `update` (新版ディレクトリの新規作成を伴う更新) および未キャッシュ版のセッション起動時取得経路での実測 (バイナリ上は同一 `bun.lock` 判定を通る見込みだが経路別呼び出しは未追跡)
- ccmsg が自動インストール対象構成へ変わった場合の launcher との競合挙動 (対照プラグインでは `claude plugin install` 中に `node_modules` 未配置のまま版ディレクトリが存在する時間帯があった)
- Claude Code 2.1.332 以外のバージョン

## 検証の詳細

### 環境構築

- 一時ディレクトリ `<base>` 配下に config dir (`<base>/cfg-<名前>`)、jj workspace、`TMPDIR`、ccmsg の state / config / data dir を配置
- 全コマンドを `env -i HOME=… USER=… LOGNAME=… SHELL=… PATH=<plugin cache の bin を除外した PATH> TERM=… LANG=… TMPDIR=<base>/tmp/ CLAUDE_CONFIG_DIR=<base>/cfg-<名前> …` で起動
- セッションには追加で `ANTHROPIC_API_KEY=<ダミー>`、`ANTHROPIC_BASE_URL=http://127.0.0.1:<モック port>`、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR`、`CCMSG_HTTP_BIND=127.0.0.1:<空き port>` を付与し、sidecar 起動の daemon 環境へ反映されていることを `ps eww` で確認
- モック API は 401・400 ともリトライされ、400 で 1 セッション約 90 秒 (6 リクエスト) 動作した

### 使用コマンド (抜粋)

- `claude plugin marketplace add kawaz/claude-ccmsg` / `claude plugin marketplace add <jj workspace>`
- `claude plugin install ccmsg-v1@ccmsg-v1 --scope user`、`claude plugin update ccmsg-v1@ccmsg-v1`、`claude plugin list`
- `echo "say hi" | claude -p --debug-file <base>/debug-<回>.log`
- `<版ディレクトリ>/bin/ccmsg version`
- 作成時刻取得: `stat -f '%SB'`
