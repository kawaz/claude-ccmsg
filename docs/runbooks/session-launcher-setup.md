# Runbook: session launcher のセットアップ

- Last Updated: 2026-11-02

## 適用ケース

ccmsg から Claude Code のセッションを起動できるようにする ([DR-0018](../decisions/DR-0018-session-launcher.md))。起動経路は 2 つある。

- ユーザが webui から起動: サイドバーの「+ 新規」、Session Search の結果の「resume」
- エージェントが tool `session` から起動・再起動 (使い方は tool の description を参照、[DR-0078](../decisions/DR-0078-session-tool.md))

webui の「+ 新規」を押して「daemon にセッションの起動が設定されていません」と表示される場合、またはエージェントの `launch` が「ccmsg の daemon が起動を断ったので、起動していない: …」(`launcher_not_configured`) で返る場合に、この手順で設定する。

## 前提

- daemon の設定ファイルを編集できること。配置先は `<configDir>` (`CCMSG_CONFIG_DIR`、未設定なら `$XDG_CONFIG_HOME/ccmsg`、通常 `~/.config/ccmsg/`) にある `config.ts` / `config.js` / `config.json` のいずれか 1 つ
- 設定変更後に daemon を再起動できること (config は daemon 起動時に 1 回だけ読み込まれる)
- 必要に応じて起動コマンド (下記) を自分の環境に合わせて用意できること

## 仕組み

```mermaid
flowchart LR
  WebUI["webui (+ 新規 / resume)"] --> Daemon["daemon (session_launcher)"]
  Tool["エージェント (launch tool)"] --> Daemon
  Daemon -->|"stdin: JSON / env 整形 (shell 不使用)"| Cmd["launch_command (組み込み or 自前)"]
  Cmd -->|"hyoui run --detached"| Hyoui["hyoui (detached 端末)"]
  Hyoui --> Claude["claude (対話セッション)"]
  Cmd -.->|"exit_code / stdout / stderr"| Daemon
  Daemon -.->|"結果 + session_id (exit 0 時)"| WebUI
  Daemon -.->|"結果 + session_id (exit 0 時)"| Tool
```

**`session_launcher` セクションを書けば、自前の起動コマンドを用意しなくても動作する。** `launch_command` を省略すると、plugin 同梱の組み込み起動コマンド (zsh スクリプト) が `hyoui run --detached -- claude <オプション>` を実行する (`zsh`・`jq`・`hyoui`・`claude` が `PATH` に必要。`direnv` があれば `direnv exec .` を通す)。組み込みが持つ既定値 (effort、prompt) は [launch-command](../design/launch-command.md) の「組み込みの起動コマンド」を参照。cwd の信頼判定、trust ダイアログの吸収、permission mode、セッション名の既定、環境ごとの claude 本体の切替が必要な場合は、手順 1 に従って自前の起動コマンドを作成し `launch_command` に指定する。

daemon は claude の引数を組み立てない。config の `launch_command` に指定した 1 つのコマンド (未指定なら組み込み) を、起動依頼ごとに shell を介さず 1 回実行する。標準入力に起動入力の JSON を 1 つ渡して終了を待ち、終了コードと出力を呼び出し元に返す。どの claude をどの端末で起動するか、cwd を信頼してよいか、任意フィールドの既定値は、すべて起動コマンド側が担う。仕様の正本は [launch-command](../design/launch-command.md)。

## 手順

1. **起動コマンドを置く** (組み込みで足りるならスキップ)

   [launch-command](../design/launch-command.md) の契約に従うコマンドを作成し、実行権限を付けて配置する。以下は bash と `jq` を使い、claude を hyoui の detached 端末で起動する例である。cwd の信頼判定は `~/src` 配下のみを許可し、trust ダイアログの吸収 (契約の「起動コマンドが持つ責務」) は入れていない。

   ```bash
   #!/usr/bin/env bash
   # ccmsg の起動コマンドの例 (docs/design/launch-command.md の契約)。
   # stdin の JSON を読み、claude を hyoui の detached 端末で起こす。
   set -euo pipefail

   input=$(cat)
   get() { jq -r --arg k "$1" '.[$k] // empty' <<<"$input"; }
   fail() { echo "launch-claude: $*" >&2; exit 2; }

   # 知らない field は推測で補わずに断る
   unknown=$(jq -r 'keys - ["cwd","model","effort","continue","resume","fork_session","session_id","name","prompt"] | join(",")' <<<"$input")
   [[ -z "$unknown" ]] || fail "unknown field: $unknown"

   # cwd の信頼判定 (daemon はしない)。人 (webui) からは ~/src の下を、
   # エージェント (CCMSG_LAUNCH_REQUESTED_BY が依頼したセッションの id) からは
   # ~/src/work の下だけを信頼する
   cwd=$(get cwd)
   if [[ "${CCMSG_LAUNCH_REQUESTED_BY:-}" == user ]]; then trusted="$HOME/src"; else trusted="$HOME/src/work"; fi
   case "$cwd" in
     "$trusted"/*) ;;
     *) fail "cwd is not trusted for ${CCMSG_LAUNCH_REQUESTED_BY:-?}: $cwd" ;;
   esac

   # 起動の入力の field は claude のオプション名なので、同じ名前のオプションに写す。
   # 空の配列の展開は ${a[@]+"${a[@]}"} で書く (macOS の bash 3.2 は set -u で "${a[@]}" を unbound にする)
   args=()
   [[ "$(get continue)" == true ]] && args+=(--continue)
   [[ -n "$(get resume)" ]] && args+=(--resume "$(get resume)")
   [[ "$(get fork_session)" == true ]] && args+=(--fork-session)
   # session_id は新規と fork_session の時だけ来る
   [[ -n "$(get session_id)" ]] && args+=(--session-id "$(get session_id)")
   for k in model effort name; do
     if [[ -n "$(get "$k")" ]]; then args+=("--$k" "$(get "$k")"); fi
   done
   # prompt は claude の stdin に書く (jq -j は改行を足さない)。一時ファイルに書いて開き、
   # 消してから渡す。pipe にすると、このスクリプトが終わった後に claude が読む分が欠けうる
   if jq -e 'has("prompt")' >/dev/null <<<"$input"; then
     prompt_file=$(mktemp)
     jq -j '.prompt' <<<"$input" >"$prompt_file"
     exec 3<"$prompt_file"
     rm -f "$prompt_file"
   else
     exec 3</dev/null
   fi

   # 対話の claude は detached な端末に載せ、ここはすぐに 0 で終わる
   hyoui run --detached -- claude ${args[@]+"${args[@]}"} <&3
   ```

   - `cwd` は daemon が realpath に解決した値で渡され、起動コマンドの cwd もそのディレクトリになる。信頼判定のパターンも realpath で記述する (`/var` と `/private/var` のような symlink の違いで外れないようにするため)
   - `prompt` は位置引数にせず claude の stdin へ渡す (位置引数だと `ps` に見える・引数長上限に達する・option として解釈される恐れがある)。`hyoui run` は端末でない stdin を claude にそのまま引き継ぎ、claude はその内容を最初の prompt として送信する ([findings 2026-10-30-launch-prompt-on-stdin](../findings/2026-10-30-launch-prompt-on-stdin.md))
   - 非 0 で終了するのは対話の claude を起動する前だけにする。起動後に非 0 で終了すると、呼び出し元に新しいセッションの `session_id` が返らない (契約の「戻り方」)
   - 実行に使う端末 (ここでは hyoui) は、起動コマンドの process group から外れて動作するものにする。timeout で停止された際、同じ group に残ったプロセスもまとめて停止される

   配置前に手元で動作確認できる。`launch_command` と同じ argv を、対象ディレクトリを cwd にして標準入力へ JSON を渡して実行する:

   ```bash
   (cd ~/src/<repo> && printf '%s' '{"cwd":"'"$(pwd -P)"'","continue":true}' | CCMSG_LAUNCH_REQUESTED_BY=user ~/bin/launch-claude); echo "exit=$?"
   ```

2. **設定ファイルに `session_launcher` を書く**

   有効なキーは以下の 7 つだけで、未知のキーがあると daemon は起動しない。

   | キー | 必須 | 既定 | 意味 |
   |---|---|---|---|
   | `launch_command` | | 組み込み | 起動コマンドの argv (空でない文字列の配列)。省略時は同梱の組み込み起動コマンド (`zsh -f <同梱のスクリプト>`、`hyoui run --detached -- claude …`)。先頭は絶対パス、`~/` で始まるパス、または daemon の `PATH` で解決できる名前。daemon 起動時に実行可能ファイルの絶対パスに固定され、見つからなければ daemon は起動しない |
   | `root_dirs` | 必須 | | webui の cwd ツリーのルート (絶対パスまたは `~/…`、1 つ以上)。起動可能な cwd をこの配下に制限する設定ではない |
   | `dir_tree_depth` | | 2 | cwd ツリーを最初に読み込む深さ |
   | `launch_timeout_seconds` | | 10 | 起動コマンドを待つ秒数 (1〜50 の整数)。超過すると起動コマンドの process group に SIGTERM、500 ms 後に SIGKILL を送る |
   | `launch_max_concurrency` | | 4 | 同時に実行する起動コマンドの上限数 (1〜16 の整数)。上限を超えた依頼は `launch_busy` で拒否する |
   | `clean_env` | | `["CLAUDE*", "ANTHROPIC_*", "AI_AGENT"]` | 起動コマンドへ渡す環境変数から除外するキーのパターン (`*` が任意の文字列、大文字小文字を区別、キー名全体と一致) |
   | `keep_env` | | `["CLAUDE_CONFIG_DIR"]` | `clean_env` に一致しても残すキーのパターン |

   daemon は別セッション内の shell から起動されることがあり、そのセッションの環境変数 (`CLAUDE_CODE_SESSION_ID` 等) を引き継いでいる場合がある。既定の `clean_env` はそれらを新しいセッションへ流さないようにし、既定の `keep_env` は環境分離に必要な `CLAUDE_CONFIG_DIR` を残す。設定した配列は既定値とマージされず丸ごと置き換わるため、除外対象を追加する際は既定パターンも併記する。

   `config.json` の例:

   ```json
   {
     "session_launcher": {
       "launch_command": ["~/bin/launch-claude"],
       "root_dirs": ["~/src/"],
       "launch_timeout_seconds": 10,
       "clean_env": ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT", "HYOUI_*"],
       "keep_env": ["CLAUDE_CONFIG_DIR"]
     }
   }
   ```

   `config.ts` / `config.js` では、同じオブジェクトを ES module の default export にする (Promise や top-level await も可、関数は不可)。複数存在する場合は `config.ts` > `config.js` > `config.json` の優先順で 1 つだけが読み込まれ、残りは起動ログに warn が 1 行出力される。`config.ts` 用に daemon が起動のたび `<configDir>/ccmsg-config.d.ts` を生成するため、型チェックに利用できる:

   ```ts
   import type { CcmsgConfig } from "./ccmsg-config.d.ts";

   export default {
     session_launcher: {
       launch_command: ["~/bin/launch-claude"],
       root_dirs: ["~/src/"],
       clean_env: ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT", "HYOUI_*"],
       keep_env: ["CLAUDE_CONFIG_DIR"],
     },
   } satisfies CcmsgConfig;
   ```

3. **daemon を再起動する**

   ```bash
   ccmsg daemon restart
   ```

   期待結果: エラーなく再起動が完了する。設定を読み込めない場合 (構文エラー、未知のキー、型不一致) は daemon が起動せず、`config: <file>: <場所>: <理由>` を `daemon.log` に出力して終了する。CLI から起動した場合は同じ行が CLI のエラーとして表示される。接続中の webui とサイドカーは自動で再接続する。

4. **動作を確認する**

   - webui のサイドバーの「+ 新規」を押し、cwd ツリーと `--model`・`--effort`・`--continue`・`--resume`・`--fork-session`・`--session-id`・`--name`・`PROMPT` の各欄が表示されれば設定が読み込まれている。初期値は `--model` が `fable`、`--effort` が `low` で開く
   - `--continue` も `--resume` も指定せずに起動すると新規セッションになり、結果パネルに `exit_code`・`stdout`・`stderr` が表示される。exit 0 の場合は新しいセッションへのリンク (`session_id`) も表示される (セッションが `hello` で daemon に名乗るまではリンク先は空のまま)
   - `daemon.log` に `session_launch: by=user cwd="…" session_id=… exit_code=0 …` が出力される (エージェント起動の場合は `by=<依頼元セッションの id>`。timeout で停止した場合は `timed_out=true` が付く)

## 失敗時の切り分け

| 症状 | 原因 | 対処 |
|---|---|---|
| 「+ 新規」で未設定の案内が出る / `launcher_not_configured` | `session_launcher` を書いた設定ファイルが読み込まれていない | 起動ログの `also present and being ignored` の warn を見て、優先順 (`config.ts` > `config.js` > `config.json`) で実際に読み込まれているファイルを確認する。編集後に daemon を再起動したかも確認する |
| daemon が起動しない | 設定が読み込めない | エラー行 `config: <file>: <場所>: <理由>` で該当箇所を確認する。`session_launcher` に 7 つ以外のキーがあってもエラーになる。`launch_command.0: … is not found in PATH` / `… is not an executable file` の場合は、daemon 起動時の `PATH`・実行権限・相対パス指定を確認する。`launch_command` を省略して `zsh is not found in PATH` が出る場合は、組み込みスクリプトを動かす `zsh` が daemon の `PATH` に無い |
| `launch_command_unavailable` | daemon 起動後に起動コマンドが消えた、または実行できなくなった | 起動コマンドを再配置して daemon を再起動する (起動コマンドのパスは daemon 起動時に固定される) |
| `launch_busy` | `launch_max_concurrency` 個の起動が同時実行中、または daemon が終了処理中 | 実行中の起動が終わってから再試行する。頻発する場合は起動コマンドが速やかに終了しているか (`exit_code` が 143 / 137 で終わっていないか) を確認する |
| `invalid_args` | 起動入力がスキーマに適合しない、または `cwd` が存在するディレクトリでない | メッセージ先頭の理由を確認する。webui では送信前に各欄のエラー理由が表示される |
| `exit_code` が 0 でない | 起動コマンドが起動を拒否した (信頼できない cwd、不正な入力など) | `stderr` の 1 行目を確認する。手順 1 の手元テストコマンドで再現して切り分ける |
| `exit_code` が 143 または 137 | `launch_timeout_seconds` を超過して SIGTERM / SIGKILL で停止された (`daemon.log` に `timed_out=true`) | 起動コマンドが対話の claude の終了を待っていないか確認する。claude は detached な端末に載せてすぐ終了させる必要がある |
| `stdout` / `stderr` が `output is <N> bytes, file: <path>` | 出力が 4096 bytes 以上となり、state dir の `launches/` に退避された | 示されたファイルを読む (7 日で自動削除される)。`truncated to the first …` が付いている場合は 1 MiB を超えた分が切り捨てられている |
| exit 0 なのにセッションが peers / サイドバーに出ない | 起動コマンドは成功したが、claude 自体が立ち上がっていない (端末の問題、trust ダイアログで停止など) | 起動コマンドが claude を載せた端末を確認する。exit 0 はセッションの daemon 到達を保証しない |

## 関連

- [DR-0018](../decisions/DR-0018-session-launcher.md) — 起動入力、op、daemon の手順、webui
- [launch-command](../design/launch-command.md) — 起動コマンドの契約
