# daemon が引き継ぐ環境変数: 起動元セッション変数の実測と除去方針案 (2026-11-25)

- Date: 2026-11-25
- 対象: ccmsg v0.422.0 (`main`)、Claude Code 2.1.332 (一部 2.1.331・2.1.322 の子プロセスも確認)、macOS (Darwin 25.5.0)
- 動機: issue [2026-11-20-daemon-env-carries-spawning-session-identity](../issue/archive/2026-11-20-daemon-env-carries-spawning-session-identity.md) の「決めること」3 点 (除去対象の範囲、`settings.env` 由来値の扱い、起動コマンド `clean_env` の既定値) について、実測に基づく影響評価と設計案を提示する (本調査時点では案の提示までで未実装)
- 方法:
  - daemon およびその子プロセスを起動する全箇所をコードから洗い出した
  - 本番 daemon、稼働中 sidecar、および本セッション Bash の環境変数について、`ps -E` と `env` で **変数名のみ** を抽出して比較した (値は一致確認のみに用い記録していない)
  - 隔離 config dir で `claude` を起動し、引き継いだ変数の扱いを hook と TUI 画面で確認した (API は閉じたポートへ向けたダミーであり実 API へは未送信)
  - 隔離 daemon (`.claude/skills/verify` 構成、state / config / data dir と HTTP ポートを分離) を偽セッション環境から CLI 経由で spawn し、自前起動コマンドで launch した (本番 daemon とユーザセッションには未接触)

## 判明した事実 (観測)

### 本番 daemon の環境変数

稼働中 daemon (2026-11-25 18:21 JST 起動) は 92 個の環境変数を保持しており、`CLAUDE_CODE_SESSION_ID`・`HYOUI_SESSION_ID`・`CLAUDE_CONFIG_DIR`・`GH_CONFIG_DIR`・`SSH_AUTH_SOCK`・`DIRENV_FILE`・`PWD` の値が統括セッションの Bash と一致した。統括セッションの Bash から spawn された daemon であり、変数名の集合は `_` を除きその Bash 環境と完全一致だった。

出所別に分類すると以下のとおり:

| 出所 | 変数名 |
|---|---|
| Claude Code がセッション子プロセスへ付与 (次節) | `AI_AGENT`、`CLAUDECODE`、`CLAUDE_PID`、`CLAUDE_EFFORT`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_CHILD_NOTES_DIR`、`CLAUDE_CODE_SESSION_ATTENDED`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_EXECPATH` |
| 起動元セッションの config dir の `settings.json` `env` | `ANTHROPIC_BASE_URL`、`ANTHROPIC_DEFAULT_*_MODEL` (3 個)、`CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`、`CLAUDE_CODE_AUTO_MODE_SERVER`、`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY`、`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`、`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`、`CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_STREAM_IDLE_TIMEOUT_MS`、`CLAUDE_STREAM_IDLE_TIMEOUT_MS_default`、`JJ_EDITOR` |
| 面 (起動元セッションの cwd `.envrc`・起動方法) | `CLAUDE_CONFIG_DIR`、`GH_CONFIG_DIR`、`SSH_AUTH_SOCK`、`DIRENV_DIFF`、`DIRENV_DIR`、`DIRENV_FILE`、`DIRENV_IN_ENVRC`、`DIRENV_WATCHES`、`PWD`、`OLDPWD` |
| 起動元セッションの端末 | `HYOUI_SESSION_ID`、`GHOSTTY_SURFACE_ID`、`GHOSTTY_*` (他 3 個)、`STARSHIP_SESSION_KEY`、`TERM`、`TERM_PROGRAM`、`TERM_PROGRAM_VERSION`、`COLORTERM`、`TERMINFO`、`TERMINFO_DIRS` |
| ログイン・シェルプロファイル | `PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`XDG_*` (7 個)、`NIX_*` (4 個)、`SECURITYSESSIONID`、`__CF_USER_TEXT_ENCODING`、`XPC_*`、`EDITOR`、`GIT_EDITOR`、`PAGER` 等 |
| ccmsg による置換 | `TMPDIR` (DR-0002 §2) |

`JJ_EDITOR` は `settings.json` の `env` 由来でありながら `CLAUDE` / `ANTHROPIC` で始まらない。kawaz の config dir のうち `env` を持つ 3 箇所には 11〜13 個の変数があり、2 箇所は同一集合、1 箇所は 3 個欠けて別 1 個を持っていた。

### Claude Code が子プロセスへ付与する変数は起動経路とバージョンで異なる

| 子プロセス種別 (Claude Code バージョン) | Claude Code 付与の変数名 (`settings.env`・シェル由来を除く) |
|---|---|
| Bash ツールの子 (2.1.332) | `AI_AGENT`、`CLAUDECODE`、`CLAUDE_PID`、`CLAUDE_EFFORT`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_CODE_CHILD_NOTES_DIR`、`CLAUDE_CODE_SESSION_ATTENDED`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_EXECPATH` |
| hook の子 (2.1.332、隔離 config dir) | 上記 Bash の子から `CLAUDE_EFFORT`・`CLAUDE_CODE_EXECPATH` を除き、`CLAUDE_ENV_FILE`・`CLAUDE_PROJECT_DIR` を追加 |
| module の `$.process.spawn` の子 = sidecar (2.1.331、2.1.332) | `AI_AGENT`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CODE_ENTRYPOINT`、`CLAUDE_CODE_CHILD_NOTES_DIR`、`CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS`。`CLAUDECODE`・`CLAUDE_PID`・`CLAUDE_CODE_SESSION_ID`・`CLAUDE_CODE_CHILD_SESSION` はなし |
| 同 sidecar (2.1.322) | 上記から `CLAUDE_CODE_CHILD_NOTES_DIR`・`CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS` を除いた集合 |

- issue 一覧 (2.1.328 の Bash 子) になかった `AI_AGENT` が 2.1.332 の Bash 子に存在した (2.1.328 での有無は未確認)。シェル設定にはなく `claude` バイナリ内に変数名が存在する
- `CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS` は親 `claude` 環境にはなく sidecar 環境のみに存在した (2.1.331・2.1.332 の 3/3 本、2.1.322 の 1 本にはなし)。これも `claude` バイナリ内に変数名がある
- daemon の起動経路は Bash (`just push` による upgrade 接触やエージェント Bash) と module の `$.process.spawn` (`sidecar begin`、DR-0002 §2) の 2 系統があり、持ち込まれる変数集合が異なる。module 経路で起動した daemon の実環境は未確認だが sidecar と同一集合と推定される

### 引き継ぎ変数を持つ `claude` が子プロセスへ再設定する範囲

隔離 config dir の `SessionStart` hook で子環境を観測した。B は Claude Code の子プロセス向け変数に偽値 (新規 UUID の session ID、存在しない socket パス、ダミートークン、非生存 PID) を与えて起動したケース。

| 確認項目 | A: 引き継ぎ変数なし | B: 引き継ぎ変数あり (`claude -p`) |
|---|---|---|
| hook の子の `CLAUDE_CODE_SESSION_ID` | hook 入力の `session_id` と一致 | hook 入力の `session_id` と一致 (引き継ぎ値ではない) |
| `CLAUDE_CODE_MESSAGING_SOCKET` / `TOKEN` | 自身の値 | 自身の値 (引き継ぎ値ではない) |
| `CLAUDE_CODE_CHILD_SESSION` | あり | あり |
| `CLAUDE_EFFORT`、`CLAUDE_CODE_EXECPATH` | なし | あり (引き継ぎ値が素通り) |
| transcript (`claude -p`) | 書き込みあり | 書き込みあり (`CLAUDE_PID` が非生存 PID / 別生存プロセス / 祖先 `claude` の 3 パターンすべて) |

起動された `claude` 自体は身元変数 (`CLAUDE_CODE_SESSION_ID`・messaging 系) を自身の値で上書きする。したがって引き継ぎ session ID が実害を生むのは `claude` より手前の層 (起動コマンド内) および `claude` 以外の子プロセス (`say` コマンドや `claude update` 等) である。

### 引き継ぎ `CLAUDE_CODE_CHILD_SESSION` による対話 `claude` の transcript・登録ファイル停止

対話 `claude` (2.1.332) を専用ソケット tmux で 2 本起動し、起動画面と `<config dir>/sessions/` を確認した。`CLAUDE_PID` には生存中の非祖先プロセス PID を設定した (daemon 経由の起動コマンドから立ち上がる `claude` と同じ構造)。

| 項目 | 引き継ぎ変数なし | 引き継ぎ変数あり |
|---|---|---|
| TUI 画面 | (警告なし) | `⚠ Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION marker · restart with CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1 …` |
| `sessions/<pid>.json` | 作成された | 作成されなかった |

`.claude/skills/verify` に記載された観測 (Bash 起動の試験セッション) と同一事象が 2.1.332 対話 `claude` でも再現した。`sessions/<pid>.json` は daemon のセッション検出根拠 (`agents.ts`) のため、`clean_env` 未設定の自前起動コマンドで launch したセッションは daemon 一覧に載らず transcript も残らない (`claude -p` では発生しなかった)。

### 隔離 daemon での launch: 起動コマンド内の CLI が起動元セッションを名乗る

偽セッション A (新規 UUID の `CLAUDE_CODE_SESSION_ID`、隔離空ディレクトリの `CLAUDE_CONFIG_DIR`、加えて `CLAUDECODE`・`CLAUDE_CODE_MESSAGING_*`・`ANTHROPIC_BASE_URL`) の環境から `ccmsg peers` を実行し、CLI 経由で隔離 daemon を spawn させた。

- spawn された daemon は A の変数をすべて引き継いでおり (`CLAUDE_CODE_SESSION_ID` が A)、`PATH`・`HOME`・`USER`・`CCMSG_*` と A の変数のみの環境で `peers` と launch に応答した
- 接続終了後、user として `peers` を呼ぶと A が一覧に残っていた (`hello` で登録済み)
- 起動コマンドには、受け取った環境変数名、`CLAUDE_CODE_SESSION_ID` の A 一致有無、および `ccmsg notify --self --text …` の結果を記録するスクリプトを設定した

| `session_launcher` 設定 | 起動コマンドの `CLAUDE_CODE_SESSION_ID` | 起動コマンドが受けた `CLAUDE` / `ANTHROPIC` 変数名 | `ccmsg notify --self` の結果 |
|---|---|---|---|
| `clean_env` / `keep_env` 未指定 (既定 `[]`) | A と一致 | `CLAUDECODE`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CONFIG_DIR`、`ANTHROPIC_BASE_URL` | daemon が A からの `notify` として受理 (`{"sid": <A>, "outcome": "not_delivered", "reason": "ended"}`) |
| `clean_env: ["CLAUDE*", "ANTHROPIC_*"]`、`keep_env: ["CLAUDE_CONFIG_DIR"]` | なし | `CLAUDE_CONFIG_DIR` | CLI が拒否 (`'notify' requires a session identity; refusing to post as u1`) |

issue の「影響 (未検証)」1 件目は起動コマンド層で実際に再現した (一方 `claude` の子 hook 層では `claude` が session ID を上書きするため発生しない)。なお `clean_env` を設定した場合でも `CLAUDE_CONFIG_DIR` は A の値が起動コマンドへ渡った。

### 最小環境での動作確認

- 隔離 daemon は `PATH`・`HOME`・`USER`・`CCMSG_*`・`TMPDIR` + 偽セッション変数のみの環境で起動し、`peers`・launch・`daemon stop` すべて正常動作した
- `claude --version` および `claude auto-mode defaults` (daemon が launch 設定のため呼び出すコマンド) は `PATH`・`HOME`・`USER` のみで終了コード 0 となった。`auto-mode defaults` の出力サイズも `CLAUDE_CONFIG_DIR` 未指定時と空 config dir 指定時で一致 (82,359 byte)
- `CLAUDE_CONFIG_DIR` 未指定時、`claude` は `$HOME/.claude.json` を作成した (隔離 HOME で確認。`$HOME/.claude` を通常ファイルにしておいても両コマンドとも失敗せず)

## コード調査 (実測なし)

### daemon および子プロセス起動箇所一覧

`Bun.spawn` に `env` を渡さない場合、daemon の `process.env` がそのまま引き継がれる。

| 子プロセス | 箇所 | 渡される環境 |
|---|---|---|
| daemon 本体 | `packages/cli/src/client.ts` の `spawnDaemon` | CLI 環境 (`TMPDIR` のみ `userTempDir()` へ置換) |
| 起動コマンド (launch / restart) | `packages/daemon/src/session-launch.ts` の `launchSession` | daemon 環境から `clean_env` 除去 (`keep_env` 優先)、`TMPDIR` 置換、`CCMSG_LAUNCH_REQUESTED_BY` 追加 |
| `claude auto-mode defaults` / `claude --version` | `packages/daemon/src/server.ts` の `AutoModeDefaultsCache.run` | `buildLaunchEnv` (`clean_env` / `keep_env`)。`TMPDIR` 置換なし |
| `claude update` / `claude --version` (`claude_update`) | `packages/daemon/src/claude-update.ts` の `productionClaudeUpdateDeps(host.env)` | daemon 環境そのまま (`claude` 子プロセスで唯一 `clean_env` 非経由) |
| `say` コマンド | `packages/daemon/src/say-speech.ts` の `speakOnce` | そのまま |
| 組み込み `say` コマンドの `/usr/bin/say` | `packages/daemon/src/default-say-command.ts` | `say` コマンド環境そのまま |
| 翻訳 helper のビルド (`swiftc`)・実行 | `packages/daemon/src/translate-helper.ts` | そのまま |
| `tailscale serve status` | `packages/daemon/src/tailscale-origin.ts` | そのまま |
| `scutil`、`route -n monitor` | `packages/daemon/src/network-watch.ts` | そのまま |
| `ps` (`argv[0]`・セッション環境取得) | `packages/daemon/src/session-kill.ts`、`packages/daemon/src/session-env.ts` | `process.env` |
| `getconf DARWIN_USER_TEMP_DIR` | `packages/daemon/src/user-temp-dir.ts` | 空環境 |

daemon 自身は `git`・`jj`・`bump-semver` を起動しない (リポジトリルート判定は `repo-derive.ts` がファイル走査で行う。`bump-semver` 呼び出しはセッション側プロセスの CLI `sidecar begin` (`packages/cli/src/session-begin.ts`))。

組み込み起動コマンド (`default-launch-command.sh`) は自身で `CLAUDECODE` と `(CLAUDE|ANTHROPIC|HYOUI|CCMSG)_*` (`CLAUDE_CONFIG_DIR` 除く) を unset してから `direnv exec .` で `claude` を起動する。kawaz 設定の `clean_env` は `CLAUDE*`・`ANTHROPIC_*`・`CCMSG_*`・`AI_AGENT`・`HYOUI_*` 等、`keep_env` は `CLAUDE_CONFIG_DIR`。DR-0066 (未実装) でも agy の既定 `clean_env` を `CLAUDE*`・`ANTHROPIC_*` としている。

### daemon および子プロセスの環境変数依存

| 変数 | daemon 本体の参照 | 子プロセスの依存 (コード外含む) |
|---|---|---|
| `PATH` | 参照 (`Bun.which` で `claude` 探索、設定読み込み時に `launch_command` / `say_command` / `zsh` を絶対パス化) | 全子プロセス |
| `HOME` | 参照 (`os.homedir()`、既定ディレクトリ、対象 config dir を `~/.claude*` から探索) | `claude`、`say` コマンド |
| `XDG_CONFIG_HOME` / `XDG_DATA_HOME` / `XDG_STATE_HOME` | 参照 (`protocol/src/paths.ts`) | — |
| `CCMSG_*` | 参照 (パス、HTTP、対象 config dir `CCMSG_CLAUDE_CONFIG_DIRS`、テスト口) | 起動コマンド内の `ccmsg` (daemon 接続先解決) |
| `TMPDIR` | 参照 (添付ファイル格納先、置換済み) | 全子プロセス |
| `CLAUDE_CONFIG_DIR` | 非参照 (対象 config dir は `HOME` の `.claude*` または `CCMSG_CLAUDE_CONFIG_DIRS`) | 起動コマンド (組み込み・kawaz 設定とも daemon 値を保持し、cwd に `.envrc` があれば上書き)。`claude update` (書き込み先 config dir は未検証) |
| `ANTHROPIC_*` | 非参照 (翻訳は macOS Translation helper と HTTP `translate_plamo_url` で Claude 不使用) | `claude auto-mode defaults` は非依存 (実測済み)。`claude update` は未検証 |
| Claude Code セッション変数 | 非参照 | 起動された `claude` (`CLAUDE_CODE_CHILD_SESSION` で transcript 停止)、起動コマンド内 `ccmsg` (`CLAUDE_CODE_SESSION_ID` 詐称) — いずれも実測済み |
| `SSH_AUTH_SOCK`、`GH_CONFIG_DIR`、`DIRENV_*` | 非参照 | 起動先セッションの `git` / `gh` (cwd に `.envrc` があれば `direnv exec .` が上書き) |
| `HYOUI_SESSION_ID` | 非参照 | 起動先セッションの hooks module (`prompt.send` の Enter、DR-0035 §3)。組み込み・kawaz 起動コマンドとも unset 済み |
| `LANG`、`__CF_USER_TEXT_ENCODING`、`SECURITYSESSIONID`、`NIX_SSL_CERT_FILE` 等 | 非参照 | `say`、`swiftc`、`claude` (Keychain)、`say` コマンド内 `curl` 等 (未検証) |

## 未検証事項

- module の `$.process.spawn` 経路 (`sidecar begin`) で起動した daemon の実環境 (sidecar 環境からの推定)
- `claude update` が `CLAUDECODE` 等を保持したまま動作した際の挙動変化および `CLAUDE_CONFIG_DIR` への書き込み内容 (実インストール書き換えを伴うため未実行)
- `say` コマンド・翻訳 helper・`swiftc` から `LANG` や macOS ログイン変数を落とした際の動作
- Linux 環境での同様の観測 (kawaz 環境は macOS のみ)

## 設計案の比較

daemon spawn 箇所 (`spawnDaemon`、`TMPDIR` 置換と同位置) での環境構築について 3 案を比較する (DR-0002 §2 のとおり手動 `ccmsg daemon run` は実行者の環境を維持するため、いずれの案も対象外)。

- **案 A: 変数名列挙による除去**: Claude Code が子プロセスへ付与する変数名を列挙して削除する (`settings.env` 由来は残す)
- **案 B: パターンによる除去**: `CLAUDE*`・`ANTHROPIC_*`・`AI_AGENT` を削除し、`CLAUDE_CONFIG_DIR` のみ残す (組み込み起動コマンドおよび kawaz `clean_env` と同一パターン)
- **案 C: 許可リストによる再構築**: `PATH`・`HOME`・`USER`・`LOGNAME`・`SHELL`・`LANG`・`XDG_*`・`CCMSG_*`・`TMPDIR` 等のみを残して環境を再構築する

| 観点 | A: 変数名列挙で除去 | B: パターンで除去 | C: 許可リストで再構築 |
|---|---|---|---|
| 現観測の Claude Code 変数 | 列挙分のみ除去 (issue の一覧は 2.1.332 の Bash / hook / sidecar に対し 4 個不足: `AI_AGENT`、`CLAUDE_ENV_FILE`、`CLAUDE_PROJECT_DIR`、`CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS`) | 全除去 | 全除去 |
| 将来バージョンでの変数追加 | 列挙更新まで漏れる (Bash / hook / module ごとに集合が異なり追従コスト高) | `CLAUDE` 接頭辞なら自動除去 (`AI_AGENT` のような別接頭辞は漏れる) | 自動除去 |
| `settings.env` 由来 | 残る | `CLAUDE*`・`ANTHROPIC_*` は除去、それ以外 (`JJ_EDITOR`) は残る | 除去 |
| 面・端末変数 (`CLAUDE_CONFIG_DIR`、`GH_CONFIG_DIR`、`HYOUI_SESSION_ID` 等) | 残る | `CLAUDE_CONFIG_DIR` を含め残る | 除去 |
| 除去過剰による破損リスク | ほぼなし | シェル export の `ANTHROPIC_API_KEY`・`CLAUDE_CODE_USE_*` 等に依存する自前起動コマンドや `claude update` (daemon にない値は `keep_env` でも戻せない。組み込み起動コマンドは現行も自前 unset のため影響なし) | ユーザプロファイル変数へ暗黙依存する全子プロセス (`SSH_AUTH_SOCK` 欠如で git 署名失敗、`NIX_SSL_CERT_FILE` 欠如で curl 失敗等)。必要変数は環境依存で列挙不能 |
| 複数 config dir 対応 | 起動元面の settings を持ち続ける | 起動元面の `CLAUDE_CONFIG_DIR` のみ残る (daemon 本体は非参照、`.envrc` なし cwd への launch 時の既定面になる) | 面情報なし (起動コマンドの既定面が消失) |

### 推奨: 案 B

kawaz 裁定 (`DENV-Q1 = a`、2026-11-27) により案 B および「決めること 3」の既定値変更を採用し、DR-0002 §2 と DR-0018 §3.1 へ反映・実装した (`packages/daemon/src/env-patterns.ts`)。

1. Claude Code の付与変数は起動経路 (Bash / hook / module) とバージョンで集合が異なり (`CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS` は 2.1.322 になく 2.1.331 以降で追加)、すでに issue 列挙から 4 個漏れていた。列挙方式 (A) は継続追従が必要かつ漏れに気付きにくい
2. 観測した Claude Code 変数はすべて `CLAUDE` 始まりか `AI_AGENT` であり、`CLAUDE*`・`ANTHROPIC_*` パターンなら `settings.env` 由来の大半も一括除去できる。daemon 本体はこれらを参照せず、最小環境での `peers`・launch・`claude --version`・`auto-mode defaults` 動作も実測済み
3. 組み込み起動コマンド・kawaz `clean_env`・DR-0066 agy 既定と同一パターンになり、daemon 境界の環境ルールが一貫する
4. 案 C は面・端末変数まで落とせる一方、除去過剰で壊れる依存を ccmsg 側から列挙できず `keep_env` のような救済手段もない

案 B の弱点:

- `AI_AGENT` はパターン外のため個別指定となり、同様の別接頭辞変数が追加されると漏れる
- 起動元面の `CLAUDE_CONFIG_DIR` が残る (daemon 本体は非参照だが、`.envrc` のない cwd への launch で既定面になる)
- `JJ_EDITOR` のようなパターン外の `settings.env` 変数および端末変数 (`HYOUI_SESSION_ID` 等) は残る
- シェルから `ANTHROPIC_*` や `CLAUDE_CODE_*` を渡しているユーザの `claude update` や自前起動コマンドにはそれらの値が届かなくなる

### 「決めること」3 点に対する推奨

**1. 除去範囲 (変数名列挙 vs パターン)**

| 選択肢 | 内容 |
|---|---|
| 変数名列挙 | Claude Code のセッション付与変数のみ削除。`settings.env`・シェル由来 `CLAUDE*` は残る。バージョンや起動経路追加で漏れる |
| パターン (`CLAUDE*`・`ANTHROPIC_*`・`AI_AGENT` を除去し `CLAUDE_CONFIG_DIR` を保持) | Claude Code 付与・`settings.env`・シェル由来を区別せず一括除去 |

推奨: パターン (理由は推奨案 B の 1〜3)。

**2. `settings.env` 由来値の扱い**

| 選択肢 | 内容 |
|---|---|
| 保持したままにする | 起動元面の設定を daemon が保持し子プロセスへ伝播する。起動先 `claude` は同名変数を自前 `settings.env` で上書きするが、相手側にない変数は残留する |
| パターンで除去 (案 B に内包) | `CLAUDE*`・`ANTHROPIC_*` が落ち、パターン外 (`JJ_EDITOR`) のみ残る |
| `settings.json` を読んで同名変数を除去 | CLI が `CLAUDE_CONFIG_DIR` 配下の `settings.json` から `env` キーを読んで除去。パターン外も落とせるが、settings 階層 (user / project / local / managed / `--settings`) を Claude Code と一致させる必要があり、同名シェル変数とも区別不能 |

推奨: パターンで除去し `CLAUDE_CONFIG_DIR` のみ保持する。`CLAUDE_CONFIG_DIR` まで落とすと `keep_env` で復元できず、`.envrc` なし cwd への launch が既定 `~/.claude` にフォールバックする (kawaz 環境では `~/.claude` を利用不可にしている)。どの面で起動するかは起動コマンドの責務 (DR-0018 §3.1・§3.5) とし、daemon が残すのは既定面用の値に留める。

**3. 起動コマンド `clean_env` の既定値**

| 選択肢 | 内容 |
|---|---|
| 空 (`[]`) のまま | CLI spawn の daemon は案 B で掃除済みだが、手動 `ccmsg daemon run` (セッション Bash からの検証用 daemon 等) の起動コマンドには起動元セッション変数がそのまま渡る |
| 既定値を `clean_env: ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT"]`、`keep_env: ["CLAUDE_CONFIG_DIR"]` に変更 | daemon の起動方法によらず Claude Code 変数が起動コマンドへ渡らない。組み込み起動コマンドおよび DR-0066 agy 既定とも一致 |

推奨: 既定値を変更する。手動起動 daemon で起動コマンドへ変数が渡ると、起動セッションが一覧に出ず transcript も残らない・起動コマンド内 `ccmsg` が起動元セッションを詐称する (いずれも実測済み) というサイレントな不具合が生じる。トレードオフとして、`clean_env` を明示設定済みの config では上書きされず、またシェルから `ANTHROPIC_*` を渡したい自前起動コマンドは `keep_env` に明記する必要がある。

## 検証の詳細

### 条件・手順

- 変数名抽出コマンド: `ps -E -ww -o command= -p <pid> | tr ' ' '\n' | grep -oE '^[A-Za-z_][A-Za-z0-9_]*='` (値に空白を含み後続が `NAME=` 形式の場合は誤検出の可能性あり、`session-env.ts` の `parsePsEnv` と同制約)。値は一切出力せず
- `claude` 実測: 隔離 config dir (`SessionStart` hook のみ設定)、ダミー `ANTHROPIC_API_KEY`、閉ポート向け `ANTHROPIC_BASE_URL`、`env -i` ベース環境を使用。`claude -p` は 40〜60 秒タイムアウトで終了 (API 未到達のため無応答)。対話 `claude` は専用ソケット tmux で起動し、ダミーキー受諾後の画面を確認して終了
- hook 出力は `CLAUDE_CODE_SESSION_ID` と hook 入力 `session_id` / 偽 ID の一致有無、messaging ソケット・トークンの偽値一致有無、`CLAUDE_CODE_CHILD_SESSION` 有無、および `CLAUDE` / `ANTHROPIC` / `AI_AGENT` / `CCMSG` 接頭辞変数名のみ記録
- 隔離 daemon は作業用 jj workspace の `packages/cli/src/index.ts` を CLI として spawn。state / config / data dir は一時ディレクトリ、HTTP は `127.0.0.1` 別ポート。launch は user として `session_launch` op (model / effort 付き) を送信し、終了時に `daemon stop` で停止・残存プロセスなしを確認
