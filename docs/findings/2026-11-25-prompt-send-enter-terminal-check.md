# `prompt.send` の Enter 送信前に自セッションの端末かを検証する方法 (2026-11-25)

issue [2026-11-22-prompt-send-trusts-inherited-hyoui-session-id](../issue/archive/2026-11-22-prompt-send-trusts-inherited-hyoui-session-id.md) の調査および実装後実測記録 (前半の設計検討に続き、sandbox 検証と実装後実測を追記)。

## 判明した事実 (観測)

- module が `$.process.spawn` で起動した子プロセス (sidecar) は `claude` と同一プロセスグループ・同一制御端末に属する。稼働中の全 32 run すべてで `ppid == claude PID`、`pgid == claude PID`、`tty == claude tty`、`stat` に `+` (フォアグラウンドプロセスグループ) が付いていた
- 全 32 run で名乗りの `HYOUI_SESSION_ID` を `hyoui status <id> --format json` に照会したところ、`child_pid`・`child_pgid` いずれも当該 `claude` の PID と一致し、`ps -o tty=,tpgid= -p <child_pid>` の `tty` は sidecar の `tty`、`tpgid` は `claude` の PID だった。`claude` は直接起動・`exec sandbox-exec … claude` ラッパー経由のいずれも `exec` で置換されるため hyoui の直接の子プロセスとなっている
- hyoui セッション 36 本の子の `argv[0]` は `claude` 20、ラッパー 15、非 `claude` 1 だった。ログインシェル (`hyoui run --login`) 内で手動起動した `claude` は 0 件だった
- 継承 `HYOUI_SESSION_ID` を持つ使い捨てプロセスを 3 経路で起動すると、いずれも変数は起動元の ID のまま残る一方、`pgid` と `tty` は hyoui の子と一致しなかった:

| 起動経路 | `HYOUI_SESSION_ID` | `pgid` | `tty` | hyoui の子 (`pgid` / `tty`) との一致 |
|---|---|---|---|---|
| `claude` の Bash から直接 (`sh -c`) | 継承 ID | Bash シェルの `pgid` | なし (`??`) | 不一致 |
| `script` で新規 PTY | 継承 ID | 自身 (新規セッション) | 新規 PTY | 不一致 |
| tmux (専用ソケットサーバ) の pane | 継承 ID | 自身 (新規セッション) | pane の PTY | 不一致 |
| (対照) hyoui の子 = 起動元 `claude` | — | `claude` の PID | hyoui の PTY | — |

- `claude` の Bash シェルは `claude` と別セッションで制御端末を持たない (`tty` は `not a tty`、`ps` は `??`)。Bash 経由で起動したプロセスは間に何を挟んでも元のプロセスグループ・制御端末には戻らない
- `CLAUDE_PID` は Bash 子環境にはあるが sidecar (`$.process.spawn` の子) にはない (8 本確認)。module は環境変数から自 `claude` の PID を取得できない
- 所要時間 (`hyperfine`、30 回、平均 ± 標準偏差 [最小 … 最大]):

| コマンド | 所要時間 |
|---|---|
| `hyoui status <id> --format json` | 53.5 ± 13.7 ms [8.6 … 68.4] |
| `/bin/sh -c 'exec /bin/ps -o pgid=,tty= -p $$'` | 9.5 ± 3.1 ms [6.3 … 16.5] |
| `/bin/ps -o tty=,tpgid=,pgid= -p <pid>` | 4.3 ± 1.0 ms [3.2 … 7.1] |

## コード・仕様調査 (実測なし)

- Enter 送信は `hooks/prompt-send.ts` の `handlePromptSend` が `$.env.get("HYOUI_SESSION_ID")` を検証なしで `hyoui input <id> key:Enter` へ渡している
- bash mode (`mode: "bash"`) では Enter 前に同一 ID へ `text:!` と `wait:` も送信する (`hyouiShellModeArgv`)。継承 ID の場合、自 composer を空にした後で別セッション端末へ `!` が送られ、相手が bash mode に入ると `wait:` まで通過する。検証は `!` 送信前にも必要
- sidecar の名乗り (`hooks/sidecar.ts` の `sidecarArgv`) も同じ `$.env.get("HYOUI_SESSION_ID")` を `--hyoui-session-id` として daemon へ渡す (コメント「daemon へ伝える値と module が使う値を一致させる」)。daemon はこれで `input_readiness` (`packages/daemon/src/user-prompt.ts` の `inputReadiness`) を判定し、webui Terminal タブもこの端末を表示する。継承 ID のままだと未到達 run が `ready` 扱いになり、Terminal タブに起動元端末が表示されてしまう
- 理由語彙 (`packages/protocol/src/sidecar.ts` の `UserPromptModuleReasonSchema`): `no_terminal` は「hyoui 配下でないため Enter 送信先端末がない」、`not_submitted` は「Enter で submit されなかったため composer を復元した」
- DR-0035 §3: 同一 sid に複数 run がある場合、daemon が次 run へフォールバックするのは `no_composer` / `no_terminal` / `session_changed` のみであり、`not_submitted` では進まない
- DR-0035 §3 は「module と sidecar は harness PID を知らず、祖先を `ps` で辿る方法は sandbox 内で使えない」と記載している。後述の候補は祖先を辿らないが、`ps` を使う点は共通の制約を受ける
- `hyoui status` は `child_pid` と `child_pgid` を返し、PTY 名 (slave パス) やフォアグラウンドプロセスグループ (`tcgetpgrp`) は返さない (`hyoui status --help`、hyoui リポジトリ `crates/hyoui/src/protocol/messages/status.rs`)。子は独立 session leader として起動され通常 `child_pgid == child_pid` のため、`ps -o tty=,tpgid=` で PTY 名とフォアグラウンド pgid を取得できる
- ccmsg の launch は `hyoui run --detached -- claude …` で起動する (`packages/daemon/src/default-launch-command.sh`) ため hyoui の子が直接 `claude` になる

## 検証方式の候補比較

いずれも「module の `$.process.run` の子は `claude` と同一プロセスグループ・同一制御端末にある」性質を利用する (自側の取得は `["/bin/sh", "-c", "exec /bin/ps -o pgid=,tty= -p $$"]` 1 回で可能)。

| 観点 | A. プロセスグループ一致 | B. 端末一致 + フォアグラウンド確認 | C. fill テキストの画面反映確認 |
|---|---|---|---|
| 検証内容 | `hyoui status` の `child_pgid == 自 pgid` | `自 tty == hyoui 子の tty` かつ `tpgid == 自 pgid` | fill 後に `hyoui wait` で画面上に fill 文 (または nonce) が出るか |
| 同一端末の根拠 | 同一プロセスグループ = 同一セッション・同一制御端末。hyoui 子のグループに属していれば該当 PTY が自端末かつフォアグラウンド | 制御端末 PTY が一致し、キー入力先グループが自身 | hyoui 画面に自 composer が表示されている |
| 継承 ID (Bash / `script` / tmux) | 弾く (観測済み) | 弾く (観測済み) | 起動元画面に同一文面が表示中だと誤通過。nonce 方式はユーザの composer を書き換えてしまう |
| hyoui 内 tmux の `claude` | 弾く (pane PTY は別セッション) | 弾く | pane が見えていれば通過するが非アクティブ分割 pane でも誤通過 |
| SSH 越し | 弾く (変数未伝播なら従来どおり `no_terminal`、伝播してもリモートに同 ID の hyoui なく `hyoui status` 失敗) | 同左 | 同左 (推論・未観測) |
| 非 hyoui 端末 | 変数未設定なら従来どおり `no_terminal` | 同左 | 同左 |
| `hyoui run --detached -- claude` | 通過 (32 run で観測) | 通過 (同) | 未観測 |
| `exec` で置換するラッパー | 通過 (観測済み) | 通過 (観測済み) | 未観測 |
| ログインシェル内手動起動 `claude` | 弾く (ジョブ制御で別グループ、推論・未観測) | 通過 (推論・未観測) | 通過見込み |
| 結果の安定性 | プロセス寿命中不変 (`claude`・hyoui 子とも pgid 固定) | `tty` は固定だがフォアグラウンドは変動しうる | 画面更新ごとに変動 |
| コスト | `hyoui status` (9〜68ms) + `sh/ps` (6〜17ms)、run あたり 1 回 | 同 2 コマンド (自・子とも単一 `ps -p $$,<child_pid>` 可)。フォアグラウンドも見るなら Enter 毎 | 描画待機時間 (未計測) |

除外した案: daemon 側で run の PID (`agents` 行) と `hyoui status` の `child_pid` を照合する案 (issue が module 責務としている点と、名乗り時点で daemon が PID 未解決のケースがある点 (DR-0035 §3) より除外)。`ps` で祖先を辿る案は、Bash → `script` 起動の `claude` の祖先にも起動元 `claude`・hyoui が存在するため継承 ID を誤通過させてしまい不適。

## 推奨案と採用方針

当初は「案 A を run ごとに 1 回、sidecar 名乗り前に検証する」構成を推奨した (実装では後述の sandbox-exec 制約のため、比較対象をプロセスグループから PID へ変更した)。

- 単純かつ強固: 数値 1 つの比較で済み、現行起動経路 (`--detached`・手動 `hyoui run -- claude`・`exec` ラッパー) はすべて通過し、継承 ID 3 パターンはすべて排除できる
- プロセス寿命中不変のため Enter 毎の再検証が不要 (sidecar 起動に約 60ms 増えるのみで `prompt.send` の 12 秒タイムアウトに影響しない)
- 検証済み ID のみを名乗り・Enter・`!` の宛先とすることで DR-0035 §3 の一貫性が保たれ、継承 ID の run は `no_terminal` 扱いとなり `input_readiness`・webui 入力欄・Terminal タブ・複数 run フォールバックがすべて整合する
- 検証失敗時 (`hyoui` 不在、`hyoui status` 失敗、照合不一致) はフェイルクローズで Enter を送らない

案 A の制約:

- ログインシェル内手動起動の `claude` では Enter が届かなくなる (現行 36 セッションには該当なし。将来必要なら案 B を Enter 毎に行う必要あり)
- hyoui 内 tmux や SSH 越しで偶然届いていたケースも届かなくなる (いずれも既存 DR 想定外)
- `ps` 実行不可環境 (sandbox-exec) では `ps` ベース照合が使えない (次節で解決)

## 決定事項の整理

- 理由語彙: 検証不可時は `not_submitted` ではなく `no_terminal` とするのが妥当 (`not_submitted` は Enter 送信後の失敗定義であり、daemon の次 run フォールバックも起きないため)。`no_terminal` の定義を「自端末と確認できた hyoui 端末がない」へ広げるか新理由を追加するか判断が必要
- DR-0035 §1・§3 の「`$.env.get` の `HYOUI_SESSION_ID` をそのまま使う」記述は「検証済みの値を使う」へ改訂が必要

## sandbox 環境での検証方法

### 背景

DR-0035 §3「祖先を `ps` で辿る方法は sandbox 内で使えない」の出典は archive issue `2026-10-14-sidecar-should-not-resolve-its-own-pid` (module 起動 sidecar が `ps` で祖先探索した際に sandbox-exec 内で EPERM になり、`/bin/sh -c 'echo "$PPID"'` で回避した経緯)。

### 原因

`/bin/ps` は setuid root (`-rwsr-xr-x root wheel`) であり、macOS の `sandbox-exec` 配下では `(version 1)(allow default)` プロファイルであっても setuid バイナリの `exec` が拒否される (`/bin/sh: /bin/ps: Operation not permitted`)。一方、シェル組み込みの `$PPID`、`perl -e 'print getpgrp()'`、`hyoui status` は同プロファイル下で正常動作した。

### 3 構成での実測

隔離 config dir + 自前 hyoui 端末内の試験用 `claude` について、`session.start` から mod の `$.process.run` で各コマンドを実行した:

| コマンド | ① `sandbox-exec` ラップ (`exec sandbox-exec -p '(version 1)(allow default)' claude …`) | ② Claude Code sandbox (`sandbox.enabled: true`) | ③ いずれもなし |
|---|---|---|---|
| `/bin/sh -c 'exec ps -o pgid= -p $$'` | 失敗 (exit 1、`Operation not permitted`) | 成功 (`pgid == claude PID`) | 成功 |
| `/bin/sh -c 'echo $PPID'` | 成功 (`== claude PID == child_pid`、24ms) | 成功 (19ms) | 成功 (15ms) |
| `perl -e 'print getpgrp()'` | 成功 (`== child_pgid`、14ms) | 成功 (40ms) | 成功 (7ms) |
| `hyoui status <id> --format json` | 成功 (66ms) | 成功 (74ms) | 成功 (70ms) |
| `hyoui input <id> wait:Claude --timeout 1s` (キー送信なし) | 成功 (63ms) | 成功 (83ms) | 成功 (81ms) |

- ② の sandbox 有効化はセッション内 `/sandbox` 表示 (`Sandbox commands, with regular permissions`) で確認。Claude Code の sandbox は Bash ツールのみを対象としており、module の `$.process.run` 子プロセスは包まれなかった
- `hyoui status` は `hyoui input` と同じく hyoui daemon ソケット通信のみのため全構成で通過した
- ローカルマシンには `exec sandbox-exec …` ラッパー起動のセッションが 15 本あり、`ps` 依存方式ではこれらすべてが `no_terminal` になってしまう

### `ps` 非依存の比較方式

| 案 | 同一端末の根拠 | 弾かれるケース | 外部依存 |
|---|---|---|---|
| 1. シェルの `$PPID` (`== claude PID`) と `child_pid` の一致 | `claude` が hyoui の直接の子 (= PTY 制御端末の session leader) である | `exec` しないラッパー (`claude` が孫)、ログインシェル内手動起動、tmux、SSH | `/bin/sh` のみ |
| 2. `perl -e 'print getpgrp()'` と `child_pgid` の一致 | 同一プロセスグループ = 同一セッション・同一制御端末 | ログインシェル、tmux、SSH (`perl` 不在環境では不可) | `perl` |
| 3. Bun FFI で `getpgrp` | 案 2 と同じ | ログインシェル、tmux、SSH | Bun 起動 + FFI コード |

**案 1 を採用した** (2026-11-25 統括裁定)。外部コマンド不要で `sandbox-exec` 内でも動作し、通過時の保証はプロセスグループ一致よりさらに強い。弾かれる「`exec` しないラッパー」はローカル 36 セッション中 0 本であり、起動コマンドラッパーが `claude` を `exec` することを前提条件とする (DR-0018 `launch_command`、DR-0035 §3)。

## 実装後の実測 (試験用セッション)

隔離 config dir・モック Messages API・隔離 hyoui state root・隔離 ccmsg daemon 環境で、`hyoui run --detached` 起動の試験用 `claude` (`🤖ccmsg-verify-enter-terminal …`) に実装済み module (`--plugin-dir`) を読み込ませた。隔離 daemon へ user role で `user_prompt` を送信し、誤爆検知用の標的端末として `hyoui run --detached --pty-stdin -- cat` (入力キーを画面出力) を用意した:

| 試験セッション構成 | sidecar 名乗り | 通常プロンプト | bash mode |
|---|---|---|---|
| ① `sandbox-exec` ラップ (自端末) | 端末あり | `accepted` (151ms)、会話へ到達 | `accepted` (232ms) |
| ② Claude Code sandbox (自端末) | 端末あり | `accepted` (155ms) | `accepted` (246ms) |
| ③ いずれもなし (自端末) | 端末あり | `accepted` (168ms) | `accepted` (209ms) |
| `env -u HYOUI_SESSION_ID claude` | 端末なし | `no_terminal` (4ms) | `no_terminal` (2ms) |
| `env HYOUI_SESSION_ID=<標的端末 ID> claude` | 端末なし | `no_terminal` (4ms) | `no_terminal` (3ms) |
| `exec` しないラッパー (`/bin/sh -c '"$@"; exit $?' sh claude …`、孫) | 端末なし | `no_terminal` (4ms) | `no_terminal` (3ms) |

- 標的端末の scrollback は送信前後とも 0 バイトだった (別試行で直接キー送信すれば表示されることは事前確認済み)
- `no_terminal` はいずれも daemon ログ上で run の sidecar へ問い合わせた module 応答であることを確認した
- 初回照合失敗後の再照合リカバリ検証 (pgid 比較版の実装時に実施、再照合フロー自体は比較方式非依存): 初回 `hyoui status` のみ失敗させる偽 `hyoui` を PATH 先頭へ配置して自端末内で起動したところ、sidecar は一旦「端末なし」で名乗った後、`user_prompt` 時の `prompt.send` 内再照合で一致し `accepted` (233ms、再照合・Enter 含む) となった。約 0.6 秒後に sidecar が「端末あり」で再名乗りし、2 通目も `accepted` (104ms) となった
- 検証コマンド 2 本のタイムアウトは各 500ms。`$.process.run` 経由の実測最大 (`hyoui status` 74ms) の約 7 倍の余裕があり、`prompt.send` 内再照合が走っても bash mode で daemon の 12 秒タイムアウトに 1 秒の余白が残る

## 未確認事項

- ログインシェル内手動起動 `claude` における PID・pgid の実測 (弾かれる推論の裏付け)
- 案 C の描画待ち時間

## 検証の詳細

### 条件

- macOS (Darwin 25.5.0)、hyoui 0.16.4、Claude Code 2.1.332
- 既存セッション観測は読み取り専用 (`ps`、`hyoui status`、`hyoui list --format=jsonl`)。ユーザ端末へのキー送信や追加 hyoui 端末作成なし
- 環境変数は sidecar の `ps -E` 出力から `CLAUDE_PID=` と `HYOUI_SESSION_ID=` のみ `grep -o` で抽出
- 使い捨てプロセスは調査セッションの Bash から起動 (`sh -c` 直接、`script -q /dev/null sh -c …`、`tmux -L <専用名> -f /dev/null new-session -d …` 終了後 `kill-server`) し、自身の `ps -o pid=,ppid=,pgid=,tpgid=,tty= -p $$` と `HYOUI_SESSION_ID` のみ出力

### run ごとの照合結果

各 sidecar (`ccmsg sidecar --sid … --hyoui-session-id <id>`) について以下を照合した:

- sidecar の `ppid` (`== claude PID`)、`pgid`、`tty`
- `hyoui status <id> --format json` の `child_pid` / `child_pgid`
- `ps -o tty=,tpgid= -p <child_pid>`

全 32 本すべてで `child_pid == claude PID`、`child_pgid == claude PID`、`子 tty == sidecar tty`、`子 tpgid == sidecar pgid` が一致した (`--hyoui-session-id` なしの sidecar は 0 本)。

### 所要時間計測

`hyperfine -N --warmup 3 --runs 30` で `hyoui status <自セッション ID> --format json`、`/bin/sh -c 'exec /bin/ps -o pgid=,tty= -p $$'`、`/bin/ps -o tty=,tpgid=,pgid= -p <claude PID>` を計測した (`$.process.run` 経由のオーバーヘッドは含まない)。
