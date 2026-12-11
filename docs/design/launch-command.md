# launch-command: 起動コマンドの契約

## コンテキスト

daemon は Claude セッションの起動を、config の `session_launcher.launch_command` で指定された 1 つのコマンド (以下、起動コマンド) に委譲する ([DR-0018](../decisions/DR-0018-session-launcher.md) §3)。起動コマンドは ccmsg の外にあり、利用者が自分の環境に合わせて用意する。この文書は daemon と起動コマンド間の契約の正本であり、起動コマンドの作成者と daemon の実装者の両方が参照する。

契約の核心は「daemon は型が定まった入力を渡して終了を待つだけであり、claude をどう起動するかは起動コマンドがすべて担う」点にある。daemon は claude の引数を組み立てず、起動コマンドの出力も終了コードも解釈しない。入力フィールド名は claude のオプション名の snake_case に対応するため、基本はフィールドごとに同名オプションへ写す形になる。

```mermaid
flowchart LR
  Caller["呼び出し元 (webui / launch tool)"] -->|"起動依頼"| Daemon["daemon (cwd realpath / env整形 / settings生成)"]
  Daemon -->|"stdin: LaunchCommandInput JSON"| Cmd["launch_command (setsid)"]
  Cmd -->|"continue / 補完時"| Ctx["ccmsg launch-context"]
  Ctx -.->|"session_id / model / effort"| Cmd
  Cmd -->|"引数 + stdin prompt (detached 端末)"| Claude["claude (対話セッション)"]
  Cmd -.->|"exit_code / stdout / stderr"| Daemon
  Daemon -.->|"結果 + session_id (exit 0 時)"| Caller
```

## 呼ばれ方

| 項目 | 内容 |
|---|---|
| argv | `launch_command` の配列そのまま (先頭は daemon が config 読込時に固定した絶対パス)。daemon は引数を追加せず、shell を介さない |
| cwd | 入力の `cwd` を daemon が realpath に解決したディレクトリ (存在するディレクトリであることを daemon が検証済み) |
| 環境 | daemon の環境から `clean_env` に一致するキー (`keep_env` にも一致するものを除く) を除外し、その上に daemon が `TMPDIR` と `CCMSG_LAUNCH_REQUESTED_BY` を上書きしたもの (下記「環境変数」) |
| stdin | 入力の JSON (UTF-8) を 1 つ書き込んで閉じる。末尾に改行は付かない (最終バイトは `}`)。`read` のように改行までしか読まないコマンドでは取りこぼすため、`cat` や `jq` で全量を読む |
| process group | 起動コマンドは独立した process group で起動される (setsid)。タイムアウト時のシグナルはこの group へ送られる |
| 実行回数 | 起動依頼 1 件につき 1 回。複数依頼があれば並行実行される (同時最大 `launch_max_concurrency` 個) |
| 待機時間 | config の `launch_timeout_seconds` (既定 10 秒) を超えると process group に SIGTERM、その 500 ms 後に SIGKILL を送る。タイムアウト停止時は、起動コマンド終了後に group へ残存するプロセスにも SIGKILL が届く |
| daemon 終了時 | daemon は実行中の起動コマンドの終了 (最長で上記タイムアウト) を待ってから終了する |

## 入力

データ構造は `packages/protocol` の `LaunchCommandInputSchema` ([DR-0018](../decisions/DR-0018-session-launcher.md) §3.3)。

| field | 型 | 意味 |
|---|---|---|
| `cwd` | 文字列 (必須) | 起動するディレクトリ (realpath)。`continue` はここで最新のセッションを継続する |
| `model` | 簡易名 (`mythos` / `fable` / `opus` / `sonnet` / `haiku`) またはフルのモデル名 (`claude-opus-5-5`、`opus[1m]` 等、空でない文字列を依頼どおり) | `--model`。新規 (`continue` も `resume` も無い) では必須。`resume` では daemon が取得できた限り付与 (下記注記)。`continue` では依頼にある場合のみ |
| `effort` | `low` / `medium` / `high` / `xhigh` / `max` | `--effort`。新規では必須。`resume` では daemon が取得できた限り付与 (下記注記)。`continue` では依頼にある場合のみ |
| `continue` | boolean | `--continue` |
| `resume` | uuid | `--resume` の対象 id |
| `fork_session` | boolean | `--fork-session`: 元セッションの履歴を先端まで複製した新セッションにする |
| `session_id` | uuid | daemon が生成した新セッションの id (UUID v4)。新規と `fork_session` の場合のみ付与される。起動コマンドが exit 0 で終われば呼び出し元にこの値が返る |
| `name` | 文字列 (空でない) | `--name` |
| `prompt` | 文字列 (空でない) | 最初の prompt。起動した claude の stdin に渡す |
| `settings` | 文字列 (絶対パス) | `--settings`。起動 cwd のプロジェクト autoMode から daemon が生成した settings ファイル ([DR-0063](../decisions/DR-0063-project-auto-mode.md) §4)。該当プロジェクトに項目を持つセクションがある場合のみ付与される |

### 入力に関する規則

- **1 対 1 の対応**: 全フィールドが claude のオプションと 1 対 1 に対応する (`session_id` → `--session-id`、`settings` → `--settings`)。`prompt` のみオプションではなく claude の stdin に対応する。claude の起動に無関係なフィールドは渡されない
- **未指定の表現**: 存在しないフィールド、および `false` の `continue` / `fork_session` は「指定なし」とみなす
- **組み合わせ検証済み**: daemon は事前に整合性を検証してから渡す。`continue` と `resume` は同時に来ない、`fork_session` は `continue` か `resume` との併用時のみ来る、新規には必ず `model` と `effort` が入る
- **`resume` / `continue` 時の `model` と `effort`**: `resume` (fork を含む) で依頼に無い `model` / `effort` は、daemon が対象セッションの現在値 (セッション通しの上書きを含む) で補完する ([DR-0018](../decisions/DR-0018-session-launcher.md) §3.2「resume の model / effort」)。ただし daemon がどこからも取得できなかった欄と、依頼で別 model を指定しつつ `effort` を省略した場合の `effort` は未指定のまま届く。`continue` では対象セッションを daemon が特定できないため補完しない (DR-0018 §3.2)。いずれも起動コマンド側で補う (下記「model / effort の補完」)
- **任意フィールドの既定値**: 未指定時の値 (model ごとの既定 effort、リポ名と日時からのセッション名、既定 prompt 等) は起動コマンドが決める
- **`settings` ファイルの性質**: 中身は `{"autoMode": {...}}` のみで、内容からファイル名が決まり生成後は不変。新規・`continue`・`resume`・fork・再起動のすべてに、依頼者を問わず付与される。daemon のみが付与するフィールドであり、呼び出し元 (webui フォーム、tool `session`) からは渡せない。`project-auto-mode.json` が読めない場合や settings ファイルを書き出せない場合、daemon は起動を拒否 (`project_auto_mode_unreadable`) し、起動コマンドを呼ばない
- **未知の入力への対応**: 未知のフィールドや型の合わない値を受け取った場合は、推測で起動せず非 0 で終了し理由を stderr に書く。daemon が新フィールドを追加した際、古い起動コマンドが黙って無視して意図しない起動を行うのを防ぐためである。`settings` 未対応の自前コマンドは、autoMode に項目のあるプロジェクト起動時のみ非 0 で終了する (項目が無いプロジェクトでは `settings` は渡されない)

## 環境変数

daemon が起動コマンドの環境に上書きする変数。`clean_env` / `keep_env` の処理後に重ねるため、`CCMSG_*` や `TMPDIR` を除外・保持対象に書いても、以下の値で渡される。

| 変数 | 値 |
|---|---|
| `CCMSG_LAUNCH_REQUESTED_BY` | 依頼元: `user` (webui からのユーザ操作)、依頼元セッションの sid (エージェントによる tool `session` の起動・再起動、[DR-0078](../decisions/DR-0078-session-tool.md))、または `daemon` (daemon による、版の古い、長く止まっているセッションの自動の再起動、[DR-0079](../decisions/DR-0079-auto-restart-stale-sessions.md))。ユーザとエージェントで cwd の信頼判定を分ける用途に使う |
| `TMPDIR` | OS の利用者ごとの一時ディレクトリ (macOS では `getconf DARWIN_USER_TEMP_DIR` の値、末尾に `/`)。該当機能が無い OS では `TMPDIR` を渡さない。daemon 自身の `TMPDIR` (daemon を起動した環境の一時置き場) は引き継がない ([DR-0018](../decisions/DR-0018-session-launcher.md) §3.1)。セッション専用の一時ディレクトリを使わせたい場合は、起動コマンド内で `TMPDIR` を export してから claude を起動する |

## claude の引数への写し方

各フィールドを同名のオプションへ対応させる: `model` → `--model`、`effort` → `--effort`、`continue` → 継続対象セッションの `--resume <id>` (下記「continue」。継続対象が無い場合と `--resume` が拒否される場合は `--continue`)、`resume` → `--resume <id>`、`fork_session` → `--fork-session`、`session_id` → `--session-id <id>`、`name` → `--name`、`settings` → `--settings <path>`。

`prompt` は位置引数にせず、起動した claude の stdin に渡す (位置引数だと `ps` に露出する・引数長上限に達する・shell やオプションとして誤解釈される恐れがある)。対話モードの claude は端末でない stdin を末尾まで読み込み、その内容をそのまま最初の prompt として送信する。途中の改行も末尾の改行も 1 つの prompt として扱われる ([findings 2026-10-30-launch-prompt-on-stdin](../findings/2026-10-30-launch-prompt-on-stdin.md))。`prompt` が無い場合に何を渡すか (既定 prompt か `/dev/null` か) は起動コマンドが決める。端末プロキシには、端末でない stdin の fd を子プロセスへそのまま引き継ぐもの (`hyoui run` 等) を使う。

| 入力パターン | claude の起動引数 |
|---|---|
| 新規 | `claude --session-id <session_id> --model <model> --effort <effort> [--name <name>]` |
| `continue` | `claude --resume <選んだ id> [--model …] [--effort …] [--name …]` (選べない場合と `keep_continue` の場合は `--resume <選んだ id>` の代わりに `--continue`) |
| `resume` | `claude --resume <resume> [--model …] [--effort …] [--name …]` |
| `continue` / `resume` + `fork_session` | 上記に `--fork-session --session-id <session_id>` を追加 |
| `settings` がある場合 | いずれのパターンにも `--settings <settings>` を追加 |

### 必須事項

- **`continue` / `resume` / fork でも `--model` / `--effort` を付ける**: claude は `--model` 無しの `--resume` / `--resume --fork-session` を元セッションの model ではなく settings の `model` で再開してしまい、prompt cache を無効化する (実測 2026-11-15: haiku のセッションを `--model` 無しで resume・fork すると次ターンが settings の fable で実行され、`--model haiku` を付けると haiku のまま cache にヒットした)。daemon が `resume` (再起動・fork を含む) に埋めた値をそのまま渡すことで同じ model を維持できる
- **`--settings` は 1 回だけ渡す**: claude は `--settings` を複数回指定してもエラーにせず最後の 1 つだけを採用する (実測、[DR-0063](../decisions/DR-0063-project-auto-mode.md) Context)。起動コマンド独自の settings も渡したい場合は、下記「起動コマンドが持つ責務」に従って 1 ファイルへ統合する
- **`--session-id` は `session_id` がある場合のみ**: fork を伴わない `--continue` / `--resume` に付けると、claude は `--session-id can only be used with --continue or --resume if --fork-session is also specified.` で起動に失敗する
- **`prompt` の無改変**: shell の単語分割、クォート除去、切り詰めを行わずにそのまま届ける
- **detach 後の stdin 欠損防止**: pipe で `prompt` を渡すと、端末プロキシが detach して起動コマンドが即終了した際、claude が読み切る前のデータが失われうる。here-string や一時ファイルなど通常のファイルとして渡せば、claude が後から読んでも欠けない

## continue

`continue` 時は `--continue` をそのまま渡さず、claude が選ぶはずのセッションを事前に特定し `--resume <id>` で起動する。これにより、起動コマンドがセッション id 単位で用意する資源 (一時ディレクトリ等) と実際に継続されるセッションの食い違いを防ぐ。選択したセッションを `--resume` が拒否する場合のみ `--continue` のまま渡す (下記 `keep_continue`)。

- **セッション選択**: `ccmsg launch-context --continue` を実行する (対話の claude を起動するため `--print` は付けない)。claude と同一環境 (`CLAUDE_CONFIG_DIR`、未設定時は `~/.claude`。cwd の `.envrc` で変わる場合はその適用後) かつ起動 cwd で実行し、stdout の 1 行 JSON から `session_id` を得る
- **継続対象が無い場合**: `session_id` が返らなければ `--continue` のまま渡し、claude 自身にエラー (`No conversation found to continue`) で終了させる。claude の挙動を起動コマンド側で模倣しない
- **選択アルゴリズム**: Claude Code 2.1.326 での実測に基づく ([findings 2026-11-17-claude-continue-session-pick-empirical](../findings/2026-11-17-claude-continue-session-pick-empirical.md))。将来 claude の選択規則が変わっても `--resume` で明示指定するため、選んだ id と別セッションが起動することはない (変わりうるのは `--continue` の選択結果との一致のみ)
- **稼働中セッションの扱い**: 実行中セッションも選択対象になる (claude の `--continue` と同じ)。ただし組み込み起動コマンドは、`resume` (`continue` が `--resume` に置き換わった場合を含む) の対象が `ccmsg peers` に載っている (稼働中) なら、同一 transcript への二重書き込みを避けて起動せず終了コード 2 で拒否し、「既に動いているので開かない、開き直すなら restart を使う」旨を stderr に出す。`--continue` のまま渡す場合 (対象を決められない・`keep_continue`) と fork (`fork_session`) は対象外。`ccmsg peers` が答えない時も拒否する

### `keep_continue` の扱い

`ccmsg launch-context` の JSON に `keep_continue: true` が含まれる場合、選択したセッションは `--resume` で拒否される (`No conversation found with session ID: <id>`)。

- **起動方法**: `--resume` ではなく `--continue` のまま渡す。`--continue` はそのファイルを選んで同じ id のまま継続するため、返された `session_id` を一時ディレクトリ等の用意にそのまま利用できる。fork でない限り `--session-id` は付けない
- **fork 時の起動**: `fork_session` ありの場合、通常は `--resume <id> --fork-session --session-id <session_id>`、`keep_continue` 時は `--continue --fork-session --session-id <session_id>` を使う (`--resume <id> --fork-session` は拒否されるが、`--continue --fork-session` はそのファイルから fork する)
- **制約**: `--continue` に委ねるため、claude のバージョンアップで選択規則が変わっていた場合は別のセッションが継続される可能性がある
- **`--resume` が拒否される主な条件**: 会話として読める行が無いファイル (0 バイト、壊れた行のみ、メタデータ行のみ、16 MiB 超のメタデータのみ、会話行がすべて sidechain、末尾から辿った user / assistant 行に読める `timestamp` が無い等)。詳細は [findings 2026-11-17-claude-continue-session-pick-empirical](../findings/2026-11-17-claude-continue-session-pick-empirical.md) の「`--resume` に断られる形」を参照

## model / effort の補完

`continue` と `resume` (fork を含む) で入力に無い `model` / `effort` は、継続元セッションの値で補完してから `--model` / `--effort` に渡す (省略すると claude が settings の model で再開し cache を書き直すため)。

- **取得方法**: `ccmsg launch-context` に `--continue` または `--resume <id>` と、入力にある `--model` / `--effort` を渡して照会する。継続元 transcript 末尾の main context の assistant 行 (sidechain と `<synthetic>` を除く最後の行) から起動入力の語彙へ写した `model` / `effort` が返る
- **返却条件**: 入力に欠けている欄だけを返す。入力の `model` が元セッションと異なる場合、`effort` は返さない (別 model 選択時の effort はその model の既定に任せるため)。daemon が `resume` を補完する規則 ([DR-0018](../decisions/DR-0018-session-launcher.md) §3.2) と同一
- **役割分担**: daemon が埋めた欄は入力に含まれるためそのまま使う。起動コマンド側の補完は、daemon が埋めなかったケース (`continue`、daemon が読めなかった `resume`、daemon を介さない直接実行) の受け皿となる
- **補完できない場合**: transcript や読める assistant 行が無い場合は補完せず、起動コマンドの既定 (無ければ claude の既定) に任せる。`keep_continue` のセッション (0 バイトファイル等) でも同様に何も返らない

## 戻り方

- **速やかに終了する**: 対話の claude は detached な端末 (端末プロキシ等) で起動し、起動コマンド自身は `launch_timeout_seconds` より十分前に終了する。待ち続けると SIGTERM / SIGKILL で強制終了される
- **detach した子を process group から外す**: 対話の claude を載せた端末プロキシ等は setsid で起動コマンドの process group から分離する。同じ group に残っていると、タイムアウト時に巻き込まれて停止する
- **detach した子に stdout / stderr を継がせない**: daemon は起動コマンド終了後、pipe の EOF を 500 ms しか待たない。子プロセスが pipe を開き続けていると、その後の出力は呼び出し元に届かない
- **終了コード**:
  - 入力不正や cwd の信頼失敗など、すべてのエラーは**対話の claude を起動する前**に非 0 で返す (非 0 は「起動していない」を意味する)
  - **対話の claude を起動した後は必ず 0 で終了する**。daemon は exit 0 の場合のみレスポンスに `session_id` を含めるため (DR-0018 §3.4)、起動後に非 0 で終わると立ち上がったセッションの id が呼び出し元へ届かない
  - exit 0 はセッションが起動して daemon に名乗ったこと (到達) を意味しない。detached な claude が直後に `Session ID … is already in use.` 等で落ちても起動コマンドの exit 0 は変わらない。daemon は終了コードの値を解釈せずそのまま返す
- **stdout**: 呼び出し元へ見せる短いメッセージ (例: claude を載せた端末 id)。4096 bytes 以上は daemon がファイルへ退避し、呼び出し元にはファイルパスだけを返す。daemon が取り込む上限は先頭 1 MiB まで
- **stderr**: 非 0 終了時の理由。呼び出し元 (エージェントや webui の結果パネル) が 1 行目で状況を把握できるよう、要点を先頭に書く

## 組み込みの起動コマンド

config に `launch_command` が無い場合、daemon は plugin 同梱の zsh スクリプト `packages/daemon/src/default-launch-command.sh` を `zsh -f <スクリプト>` で実行する (DR-0018 §3.1)。`zsh` は daemon の `PATH` から検索する。`-f` により `~/.zshenv` 等を読み込まず、daemon が渡した環境のまま動作する。

- **前提コマンド**: `jq`・`hyoui`・`claude` のいずれかが `PATH` に無ければ、理由を stderr に書いて exit 2 で終了する
- **入力の読取**: stdin の JSON から各フィールドを `jq` で取り出す。同一バージョンの daemon が `LaunchCommandInputSchema` で検証済みの入力のみを受ける前提のため、未知フィールドの検査は行わない
- **オプション変換**: 「claude の引数への写し方」に従って各フィールドをオプションへ展開する。`settings` はそのまま `--settings <path>` とする (組み込みは独自の `--settings` を付けないため統合不要)
- **`continue` と `model` / `effort` の補完**: plugin 同梱の CLI (`bin/ccmsg launch-context`、bun で実行) に問い合わせる。claude と同一環境で照会するため、`direnv` があれば `direnv exec .` を通す。CLI が失敗した場合 (bun 不在等) は claude を起動せず exit 2 で終了する
- **`effort` の既定値**: 補完後も `effort` が無い場合は model ごとに決める (`mythos` → `low`、`fable` → `low`、`opus` → `medium`、`sonnet` → `medium`、`haiku` → `low`)。`model` も無ければ `--model` / `--effort` ともに付けない
- **`prompt`**: claude の stdin へ here-string (`<<<`) で渡す (通常のファイル扱いなので detach 後も欠損しない)。`jq -r` で末尾改行が落ち、here-string が改行を 1 つ足すため、claude へ届く prompt の末尾は改行 1 つになる。未指定時は stdin を `/dev/null` にし、claude は prompt なしで起動して最初の入力を待つ (kawaz 2026-12-08。hooks module は起動時に名乗るため、prompt なしで起動したセッションも webui と tool から扱える)
- **環境変数の整理**: `CLAUDE_CONFIG_DIR` を除く `CLAUDE*`・`ANTHROPIC_*`・`HYOUI_*`・`CCMSG_*` を削除してから claude を起動する (daemon の `clean_env` を通過した変数も含め、別セッションや端末の変数を引き継がない)
- **起動**: `hyoui run --detached -- claude <オプション>` を `exec` し、hyoui の stdout (端末 id) と終了コードをそのまま返す。`direnv` が `PATH` にあれば `direnv exec .` を経由し、cwd の `.envrc` (config dir、リポ所有者のアカウント鍵等) を claude に反映させる

組み込みコマンドは cwd の信頼判定、trust ダイアログの吸収、`CCMSG_LAUNCH_REQUESTED_BY` による挙動切替、permission mode 指定、セッション名の既定生成を行わない。これらが必要な場合は自前の起動コマンドを用意し `launch_command` に指定する。

## 起動コマンドが持つ責務

daemon は関知せず、起動コマンド側で判断する事項。

- **cwd の信頼判定**: 指定 cwd でセッションを起動してよいか (配置場所、所有者、remote 等) を判定し、信頼できなければ起動せず非 0 で終了する。daemon はディレクトリの存在のみを検証する。エージェントからの起動 (DR-0018 §3.8) を制御できるのはこの判定だけであり、`CCMSG_LAUNCH_REQUESTED_BY` によりユーザとエージェントで基準を分けられる
- **trust ダイアログの吸収**: 対話の claude は初回 workspace で trust ダイアログ (`Quick safety check`) を出し応答を待つ。cwd の信頼判定を通過した場合に限り、起動コマンドが端末画面を読んで承認キーを送る。ダイアログが出なければ何もしない。想定外の画面なら操作せず人に委ねる (claude は起動済みのため exit 0 で終了し、到達確認は呼び出し元に任せる)
- **端末と環境**: 使用する端末、環境分離用の `CLAUDE_CONFIG_DIR` 等の設定、追加で除外する環境変数を管理する。`resume` (再起動を含む) では元セッションの config dir で claude を起動する必要がある (claude は transcript をそのセッションの config dir 配下にのみ保持するため、別の config dir では resume できない)。daemon は config dir を渡さない
- **任意フィールドの既定値**: 上記「入力」を参照
- **自前 settings との統合**: 起動コマンド独自で `--settings` を渡す場合は、入力の `settings` と 1 つに統合して `--settings` を 1 回だけ指定する。自前 settings を土台とし、`autoMode` の 4 リスト (`environment` / `allow` / `soft_deny` / `hard_deny`) を「自前リスト + 入力 `settings` ファイルのリスト」の順で連結する (`$defaults` が重複しても組み込み既定は 1 回しか展開されない、実測済み)。入力 `settings` は `autoMode` の 4 リストのみを含むため他キーとは衝突しない。統合結果は起動コマンドの一時ファイルへ書いてそのパスを渡し、入力の `settings` ファイル自体は書き換えない
- **稼働中セッションへの `resume` / `continue`**: 拒否するか許可するかの判断 (DR-0018 §7 未確定事項)

## 関連

- [DR-0018](../decisions/DR-0018-session-launcher.md) — 起動入力、op、daemon の手順
- [DR-0063](../decisions/DR-0063-project-auto-mode.md) — プロジェクトごとの autoMode と `settings` ファイル
- [findings 2026-10-25-fork-with-session-id](../findings/2026-10-25-fork-with-session-id.md) — `--fork-session` と `--session-id` の併用、`--session-id` を拒む組み合わせ
- [findings 2026-10-30-launch-prompt-on-stdin](../findings/2026-10-30-launch-prompt-on-stdin.md) — stdin の prompt が対話の claude の最初の prompt になること、pipe 渡しで detach 後に欠損すること
- [findings 2026-11-17-claude-continue-session-pick-empirical](../findings/2026-11-17-claude-continue-session-pick-empirical.md) — `claude --continue` のセッション選択規則 (実測) と `ccmsg launch-context` の根拠
