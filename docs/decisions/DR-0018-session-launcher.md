# DR-0018: Session Launcher (エージェントの tool `launch` と webui のフォームから、config で固定した 1 つの起動コマンドでセッションを起動する)

Status: Accepted (2026-07-16、§3 は 2026-10-25 の kawaz 裁定) — ✅ 実装済み (§4 の段 1〜5: protocol の起動の入力と op、daemon の config と起動の手順と出力の退避、tool `launch` と `ccmsg sidecar launch` と tool の description の使い方、webui のフォームと prefill と結果パネル、runbook の `session-launcher-setup`)。§3.7 の tool `launch` は [DR-0078](./DR-0078-session-tool.md) の tool `session` (op `session_tool`) に置き換え、待ちを超えた結果を notify で会話に戻す形はそちらが引き継ぐ
Date: 2026-07-15
Sponsor: kawaz

## 1. 背景

別の Claude セッションを起動したい場面は 2 つある:

- **ユーザが webui から**: model / effort / cwd / プロンプトを毎回端末で入力せず、サイドバーの「+ 新規」や過去セッション検索結果の「resume」から起動したい
- **エージェントが**: worker を立てる、または作業を別セッションへ引き継ぐ。Bash 経由で起動スクリプトを叩く現行運用では、(a) 引数の渡し方がぶれて prompt が捨てられる事故が起き、(b) Bash での別セッション起動自体が auto mode の classifier にブロックされる

どの claude を、どの端末 (detached の端末 proxy 等) で、どの trust 判定の下で起動するかは kawaz の環境固有の都合であり、ccmsg 本体が知るべきではない。

## 2. スコープ

### 2.1 目的

claude のオプションをそのままフィールド化した型付き入力をユーザとエージェントの双方から受け付け、config で固定した単一の起動コマンドへ渡し、その結果をそのまま返す。

**daemon / webui に持たせない知識**: claude 引数の組み立て、端末への載せ方、cwd の信頼判定、model ごとの effort 既定、セッション名装飾、trust ダイアログの通過はすべて起動コマンド側へ閉じる。daemon の責務は「入力検証 → 新 `session_id` 生成 → 起動コマンドへの JSON 受け渡し → 完了待機と結果返却」のみとする。入力フィールド名も claude オプション名に揃え、ccmsg 独自の起動種別語彙を挟まない。

### 2.2 やること

- claude オプションをフィールド化した起動入力 (§3.2) と、それを受ける op `session_launch` (§3.4)
- エージェント向け MCP tool `launch` (§3.7、[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 の typed tool の 1 つ)
- webui の新規セッションフォーム (§3.9) と cwd 選択ディレクトリツリー (`dir_tree`、§3.4)

### 2.3 やらないこと

- **プロセス管理** (kawaz: 「プロセス管理したがりがちなのを抑制するため『深追いしない』と言った」): 起動後の pid 追跡・stdin 送信・終了監視・進捗表示・自動再起動は行わない。起動コマンドの実行結果を返したら完了とする。版の古い、長く止まっているセッションを daemon が見回って再起動することは、[DR-0079](./DR-0079-auto-restart-stale-sessions.md) で別に定める
- **起動先セッションへの到達確認**: 起動先が hello で名乗れば既存経路で `peers` に載る ([DR-0009](./DR-0009-session-transcript-access.md))。確認は呼び出し元 (エージェントなら `peers`) の責務とする
- **終了コードの解釈**: 成否判断は呼び出し元へ委ねる
- config の UI 編集 (手編集で十分)

## 3. 設計

```mermaid
flowchart LR
  UI["webui (session_launch)"] --> VALID["1. LaunchInputSchema 検証 + 同時実行上限"]
  TOOL["Agent tool launch (launch_tool / 8s 同期待ち)"] --> VALID
  VALID --> PREP["2. cwd realpath / resume runs-as 補完 / 新 session_id 生成"]
  PREP --> ENV["3. clean_env・keep_env・TMPDIR 置換 + CCMSG_LAUNCH_REQUESTED_BY"]
  ENV --> CMD["4. launch_command (stdin JSON / setsid / timeout SIGTERM→SIGKILL)"]
  CMD --> OUT["5. stdout/stderr 収集 (1MiB 上限 / 4KiB 以上は stateDir 退避)"]
  OUT -->|"8s 以内 or webui"| RESP["同期応答 {session_id?, exit_code, stdout, stderr}"]
  OUT -->|"tool 8s 超過後"| NOTIFY["running 先返し → 完了時に notify 封筒で会話へ配送"]
```

### 3.1 config

既存の daemon config (`<configDir>/config.{ts,js,json}`) に `session_launcher` キーを追加する (LN-Q1)。

```ts
session_launcher: {
  launch_command: ["launch-claude"],   // 省略すると組み込みの起動コマンド
  root_dirs: ["~/src/github.com/kawaz/", "~/src/github.com/<organization>/"],
  dir_tree_depth: 2,
  launch_timeout_seconds: 10,
  launch_max_concurrency: 4,
  clean_env: ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT"],   // 省略時の既定
  keep_env: ["CLAUDE_CONFIG_DIR"],                     // 省略時の既定
}
```

起動そのものの設定は `launch_` 接頭辞で統一する (`launch_command` / `launch_timeout_seconds` / `launch_max_concurrency`)。`root_dirs` / `dir_tree_depth` は webui の cwd ツリー、`clean_env` / `keep_env` は起動コマンドの環境設定である。

- **`launch_command`** (省略可、空でない文字列配列):
  - 省略時は同梱の**組み込み起動コマンド** (`packages/daemon/src/default-launch-command.sh`) を `["zsh", "-f", <組み込みスクリプト>]` として実行する。stdin の JSON フィールドを claude オプションへ写し (`continue` は `ccmsg launch-context` で対象を先に選んで `--resume` 化し、未指定の model / effort もそのセッションから補完)、`hyoui run --detached -- claude <オプション>` (必要に応じ `direnv exec .` 経由) を実行する (`prompt` は claude の stdin へ書き、`prompt` が無ければ stdin を `/dev/null` にして prompt なしで起動する)。model ごとの effort 既定・環境掃除も内蔵する (詳細: [launch-command](../design/launch-command.md))
  - cwd 信頼判定・trust ダイアログ吸収・permission mode・セッション名既定・環境別 claude 切替が必要な場合は自前コマンドを指定する。自前コマンドで hyoui に載せる場合、webui 入力の Enter 送出条件 ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §3) のため hyoui の直下の子プロセスが `claude` 本体になるよう `exec` する
  - shell を介さず実行する。先頭要素 (絶対パス、`~/` パス、または `PATH` 上の名前) は config 読み込み時に実行可能な絶対パスへ解決・固定し、未発見・実行不可・`~` 単体の場合は daemon 起動を停止する (起動後に `PATH` が変わっても別コマンドへすり替わらない)
- **`root_dirs`** (必須、非空): webui の cwd ツリーの根 (絶対パスまたは `~/…`)。起動可能な cwd をこの配下に制限しない (信頼判定は起動コマンドの責務、§3.8)
- **`dir_tree_depth`** (既定 2、1 以上の整数): cwd ツリーの初期ロード深さ (LN-Q3)
- **`launch_timeout_seconds`** (既定 10、1〜50 の整数): 起動コマンドの待機上限。超過時は SIGTERM、500ms 後に SIGKILL を送る (§3.5)。tool の 8 秒待ち (§3.7) を超えた場合は `running` を先に返し、完了時に会話へ通知する
- **`launch_max_concurrency`** (既定 4、1〜16 の整数): 同時実行数の上限。超過時は起動せず `launch_busy` を返す (依頼者別レート制限は置かない)
- **`clean_env` / `keep_env`** (既定 `clean_env: ["CLAUDE*", "ANTHROPIC_*", "AI_AGENT"]`、`keep_env: ["CLAUDE_CONFIG_DIR"]`):
  - 手動起動 (`ccmsg daemon run`) 等でセッション内の環境変数 (`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_SESSION` 等) が daemon に残っていた場合、それが新セッションへ継承されて動作不良を起こす ([findings 2026-11-25-daemon-inherited-env](../findings/2026-11-25-daemon-inherited-env.md)) のを防ぐ (CLI spawn 時は [DR-0002](./DR-0002-daemon-supervision.md) §2 で同パターンを既に除外済み)
  - 明示指定は既定値とのマージではなく置換 (`[]` で除外なし)。`*` は任意文字列 (改行含む) に一致する大文字小文字区別パターンとし、両方一致時は `keep_env` が優先する (`CLAUDE*` で落としつつ `CLAUDE_CONFIG_DIR` のみ残す用途)。daemon が追加する `CCMSG_LAUNCH_REQUESTED_BY` (§3.5) はフィルタ後に上乗せするため常に届く
- **`TMPDIR`**: `clean_env` / `keep_env` の外で、daemon が OS の利用者ごとの一時ディレクトリへ必ず置換する (無い OS では unset、[DR-0002](./DR-0002-daemon-supervision.md) §2 と同値)。`keep_env` に書いても daemon の値は残らない (セッション専用 `TMPDIR` は起動コマンド側で export する)
- **スキーマ検証と反映**: config は単一スキーマで検証し ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6)、不正や未知キーがあれば `config: <file>: <場所>: <理由>` を `daemon.log` へ出力して起動を止める (部分無視や既定値フォールバックはしない)。`session_launcher` 節が無い場合は未設定扱い (`launcher_not_configured`)。変更反映は daemon 再起動で行う (LN-Q4)

### 3.2 起動の入力 (op と webui で共通、tool はその部分)

`packages/protocol` (`launch.ts`) に定義し、tool handler・daemon op・webui フォームで同一スキーマを共有する。フィールド名は claude オプション名の `snake_case`、引数なしオプションは `boolean` とする。

```ts
export const LaunchFieldsSchema = v.strictObject({
  cwd: LaunchCwdSchema,                          // 絶対パス
  model: v.optional(LaunchModelNameSchema),      // 簡易名 mythos | fable | opus | sonnet | haiku、またはフルのモデル名 (空でない文字列)
  effort: v.optional(LaunchEffortSchema),        // low | medium | high | xhigh | max
  continue: v.optional(v.boolean()),
  resume: v.optional(SessionUuidSchema),         // 小文字の uuid (hello の sid と同じ形)
  fork_session: v.optional(v.boolean()),
  name: v.optional(NonEmptySchema),
  prompt: v.optional(NonEmptySchema),
});

export const LaunchInputSchema = v.pipe(
  LaunchFieldsSchema,
  // 組み合わせの検査 (下の表)。v.forward(v.partialCheck(...), [<直す field>]) で書く
);
```

| field | claude オプション | 意味 |
|---|---|---|
| `cwd` | (起動の cwd) | セッションを起動するディレクトリ (絶対パス、必須)。`continue` はここで最新セッションを探す |
| `model` / `effort` | `--model` / `--effort` | 新規 (`continue` も `resume` も無し) では `model` が必須。新規の `effort` は省略でき、起動コマンドが model ごとの既定を付ける ([DR-0078](./DR-0078-session-tool.md) 統括の判断 E。webui のフォームは effort を選ばせる)。`model` は簡易名 (`mythos` / `fable` / `opus` / `sonnet` / `haiku`) またはフルモデル名 (`claude-opus-5-5`、`opus[1m]` 等) の非空文字列をそのまま起動コマンドへ渡す (検査・正規化・別名解決なし、kawaz 2026-12-01)。`resume` の未指定欄は daemon が現在値で補完し (下記)、`continue` と未補完の `resume` は起動コマンドが transcript から補完する |
| `continue` | `--continue` | cwd で最新のセッションを継続。起動コマンドが対象を先に選んで `--resume` 起動し、会話不在等で拒否される場合は `--continue` のまま起動する ([launch-command](../design/launch-command.md)) |
| `resume` | `--resume` | 指定セッションの継続 (id 不変) |
| `fork_session` | `--fork-session` | `continue` / `resume` の履歴を先端まで複製した新セッションを作成 |
| `name` | `--name` | セッション名 (省略時は起動コマンドが決定) |
| `prompt` | (stdin) | 初回 prompt。起動コマンドが claude の stdin へ書く (`ps` 露出・引数長上限・shell 解釈を回避。省略時は起動コマンドが決定) |

claude 自身が拒否または無視する組み合わせ ([findings 2026-10-25-fork-with-session-id](../findings/2026-10-25-fork-with-session-id.md)) はスキーマで弾き、エラー理由を修正対象フィールドへ紐づける:

| 不正な組み合わせ | 理由を付ける field |
|---|---|
| `continue` と `resume` の同時指定 | `resume` |
| `fork_session` に `continue` も `resume` も無い | `fork_session` |
| 新規 (`continue` / `resume` とも無し) で `model` が無い | `model` |

- `partialCheck` により他フィールドが不正でも組み合わせ理由を同時に返せる (新規 `model` の案内文 `LAUNCH_CHOOSE_MESSAGE` もスキーマが保持)。`continue` / `fork_session` の `false` は未指定と同等、`name` / `prompt` の空文字は不可、`strictObject` により未知フィールドはエラーとする。tool handler (§3.7) も `LaunchInputSchema` で同じ検証を行う

#### `resume` 時の `model` / `effort` 補完

claude は `--model` 無しの `--resume` (`--fork-session` 含む) を元セッションではなく settings の model で継続してしまい、thinking 消失とキャッシュ再構築が起きる ([findings 2026-11-15-resume-model-without-flag](../findings/2026-11-15-resume-model-without-flag.md))。そのため daemon は `resume` を含む起動 (fork 有無・`session_launch`・tool `launch`・[DR-0028](./DR-0028-session-kill.md) 再起動のすべて) の未指定 `model` / `effort` を起動コマンド実行前に補完する (§3.5 の 4):

- **現在値の導出 (`launchRunsAs`)**: protocol の 1 か所で `spelledRunsAs` (綴りのまま) と `namedRunsAs` (起動選択肢への写像) の 2 段で算出する (`session_runs_as` は 1 段目を webui Status タブへ返す)。欄ごとの優先順は **(1) 通しの上書き値** (`facts.request_override.session`、[DR-0041](./DR-0041-request-model-effort-override.md) §5) > **(2) セッション自身の値** (`facts.model` / `effort`) > **(3) transcript 末尾の main context assistant 行** (接続中セッション、無ければ HOME 配下 `.claude*` から sid 検索)。最初に値がある層を採用し、選択肢へ写せない綴りなら下位層へ降りず未補完とする (単発上書きは対象外)
- **依頼値とのマージ**: 依頼に明示された欄はそのまま使い、無い欄のみ補完する。ただし依頼の `model` がセッションの現在値 (簡易名へ写したもの。フルモデル名は同系列簡易名とも別扱い) と異なる場合は、未指定の `effort` を引き継がず起動コマンドへ任せる
- **取得不能時**: どの層からも読めない欄は補完せず、`daemon.log` に `resume-runs-as: <sid> runs as no <欄> that a launch can name; left to the launch command` を 1 行記録する
- **`continue` を daemon が補完しない理由**: 継続対象セッションは起動先 config dir (`.envrc` 含む) に依存し daemon が確実に特定できないため、claude と同環境で動く起動コマンド側で対象特定と transcript 補完を行う ([launch-command](../design/launch-command.md))

### 3.3 起動コマンドの入力 (stdin の JSON)

起動入力 (§3.2) とは別型 (`LaunchCommandInputSchema`) とし、`cwd` を realpath 解決して新規作成時のみ `session_id` を追加する。全フィールドを claude の起動引数と 1 対 1 に保ち (依頼者は環境変数 `CCMSG_LAUNCH_REQUESTED_BY` で渡す、§3.5 の 6)、起動引数以外のフィールドは混ぜない。

| field | 意味 |
|---|---|
| (§3.2 の全 field) | 起動入力のまま (`cwd` は realpath 解決済み) |
| `session_id` | daemon が生成した新セッション id (UUID v4、`crypto.randomUUID()`)。新規または `fork_session` 時のみ付与 |

- fork 時の `--resume <元> --fork-session --session-id <新>` の動作は [findings 2026-10-25-fork-with-session-id](../findings/2026-10-25-fork-with-session-id.md) で実測確認済み
- fork でない `continue` / `resume` には `session_id` を付けない (claude が起動を拒否するため)。引数マッピングと終了コード契約の正本は [launch-command](../design/launch-command.md)

### 3.4 protocol

- **`session_launch`** (role: `user` / `session` 両方、§3.8):
  - request: `{ op: "session_launch", launch: LaunchInput }`
  - response: `{ ok: true, session_id?: string, exit_code: number, stdout: string, stderr: string }`
    - `session_id`: 新セッション作成起動 (§3.3) かつ `exit_code === 0` の場合のみ返却 (起動コマンドは起動前失敗を非 0、起動後を 0 で返す契約のため、非 0 ならセッションは存在しない)
    - `exit_code`: 終了コード (signal 終了は `128 + signal番号`、timeout SIGTERM は 143、SIGKILL は 137)
    - `stdout` / `stderr`: UTF-8 出力 (無ければ `""`、4096 bytes 以上は `output is <N> bytes, file: <path>` に差し替え、§3.6)
  - error: `launcher_not_configured`、`invalid_args` (スキーマ違反または `cwd` 非ディレクトリ)、`launch_busy` (同時実行上限または daemon 終了処理中)、`launch_command_unavailable` (spawn 不能、path・cwd・OS 理由を msg に含む)
  - 応答は起動コマンド完了まで遅れるが、同一接続上の他リクエストはブロックしない
- **`session_launcher_config`** (role: `user`): `{ ok: true, root_dirs: string[] }` を返す (model / effort 選択肢は protocol picklist、effort 既定表は webui が保持、§3.9)
- **`session_runs_as`** (role: `user`): `{ op: "session_runs_as", session_id }` → `{ ok: true, model?: string, effort?: string }`。§3.2 と同じ `spelledRunsAs` で綴りのまま返し、webui が `namedRunsAs` で選択肢へ写す (写せない値と値不在を区別可能)。Status タブの「新セッションを起動」「再起動」「fork」フォームを開く際に 1 回呼ぶ (§3.9)
- **`dir_tree`** (role: `user`、read-only): `{ op: "dir_tree", roots: string[], depth?: number, filter?: string }` → `{ entries: { path, is_dir, children? }[] }`。`roots` は config の `root_dirs` 配下であることを検査し、ドット始まりとファイルは除外する。初期ロードは `dir_tree_depth` 段一括、それ以深は展開時 1 段ずつ取得する (LN-Q3)
- **capability `launch_available`**: `user` role の `hello` 応答で `session_launcher` 設定済みなら `true` を返し、webui の「+ 新規」・resume 導線の表示判定に使う

### 3.5 daemon の起動手順

1. `session_launcher` 未設定なら `launcher_not_configured`
2. `launch` を `LaunchInputSchema` で検証 (失敗時は `invalid_args`)
3. daemon 終了処理中または同時実行数が `launch_max_concurrency` に達していれば `launch_busy`
4. `cwd` を realpath 解決して既存ディレクトリを確認 (失敗時は `invalid_args`)。`resume` 時は未指定 `model` / `effort` を §3.2 の規則で補完
5. 新規または `fork_session` なら `session_id` (UUID v4) を生成
6. 固定済み絶対パスの `launch_command` を shell なしで独立 process group (`setsid`) として spawn (cwd は 4 の realpath、環境は `clean_env` / `keep_env` 適用 + `TMPDIR` 置換 + `CCMSG_LAUNCH_REQUESTED_BY` (`user`、依頼元 sid、または [DR-0079](./DR-0079-auto-restart-stale-sessions.md) の自動の再起動の `daemon`) 上乗せ、stdin に §3.3 の JSON を改行なしで書いて close)。spawn 失敗時 (`ENOENT` / `EACCES` 等) は `launch_command_unavailable` を返し手順 10 のログにも記録する
7. `launch_timeout_seconds` 超過時は process group へ SIGTERM、500ms 後に SIGKILL を送る (さらに 500ms 待っても終了未確認なら `exit_code: 137` として続行)。timeout 終了後は残存 group メンバーにも SIGKILL を送る (コマンドが `setsid` で切り離した子には届かない。正常終了時は何も止めない)
8. `stdout` / `stderr` を spawn 直後から非同期読み取りする (pipe 詰まり防止)。取り込み上限は各 1 MiB (超過分はバイト数のみカウント)。プロセス終了後の pipe EOF 待ちは最長 500ms で打ち切る (残存子が書き端を握り続けるケースへの対策)
9. 4096 bytes 以上の出力は退避ファイルへ書き込み本文を差し替える (§3.6)
10. `daemon.log` に 1 行記録する: `session_launch: by=<user か sid> cwd=<JSON の文字列> [continue=true] [resume=<id>] [fork_session=true] [session_id=<id>] [prompt_bytes=<N>] exit_code=<N> [timed_out=true] stdout_bytes=<N> stderr_bytes=<N>` (`cwd` は JSON 文字列化してログ改ざんを防止、`prompt` はバイト数のみ記録、`timed_out=true` で自己終了 143 と区別)
11. response を返す

**daemon 終了時の挙動**: 終了開始後は新規 `session_launch` を `launch_busy` で拒否し、実行中の起動が完了 (最長でも timeout + kill 猶予 + 出力待ち) して応答するまで待機してから停止する。

### 3.6 出力の退避ファイル

- **配置**: `<state dir>/launches/<launch id>/stdout`・`stderr` (`<launch id>` = `<UTC yyyymmddThhmmssZ>-<8桁16進乱数>`。`session_id` を使わないのは `continue` / `resume` に新 id が無く再実行もあるため)
- **条件と切り詰め**: 4096 bytes 以上の出力のみ作成 (両方未満ならディレクトリも作らない)。1 MiB 超過時は末尾に `[ccmsg: truncated: the first <取り込み bytes> of <N> bytes]` を追記し、応答本文を `output is <N> bytes, truncated to the first <取り込み bytes>, file: <path>` とする
- **権限・寿命・書込失敗**: ディレクトリ `0700`、ファイル `0600` (出力に prompt が含まれうるため)。寿命は 7 日とし、daemon 起動時および退避書込直前に期限切れディレクトリを削除する (state dir のため早期消失しても実害は小さい、[DR-0002](./DR-0002-daemon-supervision.md) §1)。書込失敗時は `output is <N> bytes, not saved: <理由>` を返す

### 3.7 tool `launch`

[DR-0078](./DR-0078-session-tool.md) の tool `session` に置き換えた。以下の待ちと遅れた結果の通知、入力の読み方は tool `session` (op `session_tool`) が引き継ぐ。

[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 の `send` / `say` / `peers` と同様に、module が `session.start` で登録し (`isDeferred: true`、対話セッションのみ)、`tool.call` handler が `next` を呼ばず `{ result }` を返す。

- **description と input schema**: `LaunchFieldsSchema` を変換した単一 object (`required: ["cwd"]`、`effort` enum、`model` はフィールド内 `anyOf` で簡易名 5 つ + 任意文字列、kawaz 2026-12-01。`additionalProperties` 等のメタキーは出さず、フィールド説明は `resume` の「続けるセッションの id」のみ)。uuid 形式・空文字禁止・組み合わせ検査は handler の `LaunchInputSchema` が担い、使い方 (組み合わせ・`peers` 確認・非 0 時は未起動・稼働中への `resume` / `continue` 禁止・permission 非通過と `prompt` がユーザ入力扱いになる注意) は description に書く (skill には 1 行一覧のみ)。top-level に `oneOf` / `anyOf` を置かないのは Claude Code がその tool を除外するためである ([findings 2026-10-25-launch-tool-input-schema](../findings/2026-10-25-launch-tool-input-schema.md))
- **handler の入力抽出**: engine が同階層へ追加するフィールド (`tool` / `tool_use_id` / `agentId` や将来の追加欄) を名前除外せず、`LaunchFieldsSchema` のフィールドのみを非 strict に取り出してから `LaunchInputSchema` で検証する (違反時は「launch の入力が形に合わないので何もしていない: `<理由>`」)
- **transport と 8 秒待機**: module の中継プロセス ([DR-0071](./DR-0071-module-pipe-connection.md)) 経由で op `launch_tool` (`{ launch, agent_id? }`、session role のみ) を 1 往復する。daemon は `session_launch` と同一手順で起動し、`TOOL_REPLY_WAIT_MS` (8 秒 — hook の 10 秒予算から前処理・往復・worker 移動の 2 秒を残した値。同梱コマンド実測 40〜411ms なので通常は同期完了、[findings](../findings/2026-10-28-dr-0045-stage3-verify.md)) まで待つ:
  - 8 秒以内に完了: `session_launch` の応答欄に `outcome: "done"` を付けて同期返却
  - 8 秒を超過: `{ outcome: "running" }` を先に返し、起動完了時に呼び出し元会話へ notify 封筒 (from: daemon、[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §9) で結果を配送する (subagent 呼び出し時は `$.session.send` で該当 subagent 宛て、失敗時は `daemon.log` 記録。turn 終了済み subagent は resume されて親へ task-notification が行くが受容する、2026-11-11。daemon 終了時はこの通知完了まで待機)
- **結果メッセージ**:
  - `done`: `{ session_id?, exit_code, stdout, stderr }` の JSON 文字列
  - `running`: 「起動コマンドがまだ終わっていない。結果は終わった時に ccmsg からこの会話に届く」
  - 非同期通知: 「ccmsg の launch (cwd: `<cwd>`) が終わった: 」+ 同期時と同じ JSON またはエラー文
  - エラー文は protocol の `launchErrorText` で webui と統一する (`internal` 以外の拒否は「ccmsg の daemon が起動を断ったので、起動していない (`<code>`): `<msg>`」、`internal` は「起動したか確かめられなかった: `<msg>`」+ `peers` 確認案内。daemon 不在・旧版・無応答 / 中断もそれぞれ明確に案内)

### 3.8 権限: session role からも起動できる

session role (エージェント) からの `session_launch` を受理する。

- 実行対象は config で固定された単一コマンドのみで、呼び出し元が制御できるのは §3.2 の入力に限られる。cwd の信頼判定やユーザ / エージェント別の扱いは `CCMSG_LAUNCH_REQUESTED_BY` (§3.5 の 6) を受ける起動コマンドへ一元化する
- tool handler は permission 判定 (`tool.check`・PreToolUse・ダイアログ・classifier) を通らない (DR-0039 §3) ため、エージェント起動を止められるのは起動コマンドのみになる
- **プロンプト権限の強さ**: `resume` + `prompt` (および新規・`continue` の `prompt`) は起動先セッションのユーザプロンプトそのものとして投入され、peer 注入 ([DR-0034](./DR-0034-peer-socket-injection.md)) のような「A peer cannot grant escalation」枠が付かない。`fork_session` は元セッション履歴を新セッションへ複製する力も持つ
- 誰が起動したかはすべて `daemon.log` (§3.5 の 10) に記録する

### 3.9 webui

- **サイドバー「+ 新規」フォーム (`SessionCreator`)**: `launch_available` が `true` の時のみ SESSIONS 見出し右の「+ 新規」と Session Search の「resume」を表示する。フォームは全欄を常時表示し、見出しは claude オプション名そのまま (等幅・小文字) とする:
  - `cwd` (`CwdTree` / `dir_tree`、パス部分一致フィルタ) / `--model` / `--effort` / `--continue` (checkbox) / `--resume` (text) / `--fork-session` (checkbox) / `--session-id` (読取専用、「自動生成」表示) / `--name` (text) / `PROMPT` (multiline、⌘/Ctrl+Enter で起動、素の Enter は改行、IME 変換中は起動しない、`shouldSendOnKeyDown`)
  - 送信前に `LaunchInputSchema` で検証し、不正なら欄ごとのエラーを表示して送信しない。URL 同期 (`sb.*`) は各フィールド名に揃える (`sb.continue=true` / `sb.fork_session=true`)
  - **prefill**: Session Search の「resume」は `resume` = sid、`cwd`、transcript 末尾の model / effort、`name` = 既存 title を初期入力する
  - **結果パネル (`LaunchResultPanel`)**: 新セッション作成かつ exit 0 時の `session_id` (セッション view へのリンク)、`exit_code`、`stdout`、`stderr` (退避文含む)、エラー時は `launchErrorText` を表示する
- **model / effort 既定規則**:
  - model ごとの effort 既定は ccmsg の表 (`session-creator.ts` の `DEFAULT_LAUNCH_EFFORT`: `mythos` → `low`、`fable` → `low`、`opus` → `medium`、`sonnet` → `medium`、`haiku` → `low`) を全フォームで共有する (`settings.json` の `modelSettings` は読まない)
  - サイドバー新規起動の初期値は `fable` / `low`。どのフォームでも model を選び直すと effort は表の値へ上書きされる (effort 単体の変更は自由)。`--continue` / `--resume` 指定時は select に「指定しない」が加わり既定になる。URL の `sb.model` / `sb.effort` 指定時はその値 (`sb.model` のみなら effort は表の値)
- **Status タブの「新セッションを起動」「再起動」「fork」** ([DR-0028](./DR-0028-session-kill.md) の webui):
  - 「新セッションを起動」は対象セッションと同じ cwd で開く短い modal dialog とし、FAB ([DR-0035](./DR-0035-user-input-via-composer-fill.md)) と同じ配置 (cwd 1 行・textarea・下に `[デフォルトに保存]` / `--model` / `--effort` / `[起動]`) で配色のみ変えて誤認を防ぐ。`--model` / `--effort` は `OverrideSelect` ([DR-0041](./DR-0041-request-model-effort-override.md) §6)、prompt 既定は「準備して待て」(localStorage 保存の prompt があれば優先、`[デフォルトに保存]` が保存するのは prompt のみ)。exit 0 で dialog を閉じ、結果はセッション操作一覧の下にも残す (cwd 不明時はボタン無効)
  - **初期値の取得** (kawaz 2026-11-17 / 2026-11-18): Status タブの起動・再起動・fork の `--model` / `--effort` は、フォームを開いた時に daemon の `session_runs_as` (§3.4) から取得した現在値 (通しの上書き含む、非稼働時は transcript 末尾) で初期化する (タブ手元のキャッシュ・localStorage・`sb.*` は見ず保存もしない)
  - **取得不能・写像不能時の扱い**: どこからも値が得られない場合、起動は新規既定 (`fable` + 表の値)、再起動・fork は「元の model」「元の effort」で始める。daemon が返した綴りが選択肢へ写せない場合、起動は未選択 (「model を選ぶ」「effort を選ぶ」) にして選択まで送信不可とし、再起動・fork は「元の model」「元の effort」にして該当欄を依頼から省く。再起動・fork はフォームに表示中の値をそのまま `session_restart` / `session_launch` へ送る (開いてから送る間にセッション値が変わっても人が見た値で実行する)
  - **prompt は必須ではない** (kawaz 2026-12-08): 起動・再起動・fork のどのフォームも、textarea が空 (空白のみを含む) でも送信できる。空の場合は依頼に `prompt` を付けず、起動したセッションは prompt なしで入力を待つ (hooks module は起動時に名乗るため、SESSIONS に表示され、FAB から送信した prompt で Timeline が始まる)

## 4. 実装の段

| 段 | 内容 |
|---|---|
| 1 | protocol: `LaunchFieldsSchema` / `LaunchInputSchema` / `LaunchCommandInputSchema`、`session_launch` / `session_launcher_config`、エラーコード `launch_command_unavailable` / `launch_busy`、capability `launch_available`、`launchErrorText` |
| 2 | daemon: config スキーマ (§3.1、絶対パス固定、組み込みコマンド)、§3.5 手順 (`launch_max_concurrency`、process group、出力上限、終了時待機)、§3.6 退避と掃除、session role 受付 |
| 3 | module: tool `launch` 登録と handler (`launch_tool`)、input schema・description、skill 記載 |
| 4 | webui: フォーム、model / effort 既定、prefill、結果パネル、`launch_available` |
| 5 | runbook (`session-launcher-setup`) を新 config と起動コマンド契約へ更新 |

段 1 → 2 → 3 / 4 (3 と 4 は並行可) の順に進める。段 2 で起動コマンド不在の config は起動停止 (§3.1) になるため、kawaz の config と起動コマンドを段 2 と同時に差し替える。

## 5. 裁定記録

- **LN-Q1 = (a)** (kawaz 2026-07-16): 既存 daemon config に統合 — §3.1
- **LN-Q3 = (a)+(b)** (kawaz 2026-07-16): cwd ツリーは初期一括 (`dir_tree_depth`、既定 2) + 以深は展開時 lazy fetch — §3.4
- **LN-Q4 = (a)** (kawaz 2026-07-16): config 変更は daemon 再起動で反映 — §3.1
- **2026-10-25 (kawaz)**: エージェント向け tool `launch` を追加。daemon が新 `session_id` を生成して起動コマンドへ渡し (入力型とコマンド入力型を分離)、config の `launch_command` 1 本へ stdin JSON を渡す。応答は `{ session_id?, exit_code, stdout, stderr }` (4096 bytes 以上はファイル退避)、daemon は終了コードを解釈せず、session role 起動を許可する — §3.3〜§3.8
- **2026-10-25 (kawaz、追加)**: フィールド名を claude オプション名の `snake_case` に揃え `type` を持たない。組み合わせ検証をスキーマに置き、依頼者は `CCMSG_LAUNCH_REQUESTED_BY` で渡す。`launch_` 接頭辞で config を揃え、`launch_command` 省略時の組み込みコマンドを設ける。レビュー指摘に基づき `launch_max_concurrency` / `launch_busy`、終了時待機、絶対パス固定、process group signal、出力 1 MiB 上限、ログの JSON 文字列化と `timed_out` を導入 — §3.1〜§3.9
- **2026-10-25 (kawaz、追加 2)**: `resume_session_at` は `fork_session` 併用時のみ受理 (後の 2026-11-02 裁定で削除) — §3.2
- **2026-10-29 (kawaz)**: tool `launch` を daemon の `POST /op` (`launch_tool`) へ移し `ccmsg sidecar launch` を廃止。上限付き同期待ち + 超過時 notify 配送を採用し、transcript 行監視起動 (DR-0045 §6 当初案) は不採用 — §3.7
- **2026-10-30 (kawaz)**: `prompt` を位置引数ではなく claude の stdin へ渡す — §3.2、§3.3、[launch-command](../design/launch-command.md)
- **2026-10-30 (kawaz、追加)**: 組み込み起動コマンドを kawaz スクリプトから環境固有部を除いた zsh スクリプトとし、effort 既定・既定 prompt (`.`)・環境掃除・`direnv exec .` を内蔵 — §3.1、[launch-command](../design/launch-command.md)
- **2026-11-02 (kawaz)**: `resume_session_at` (`--resume-session-at` は `-p` 専用のため) と Timeline の「ここから fork」を削り、fork は先端複製の `fork_session` のみにする — §3.2、§3.3、§3.9
- **2026-11-15 (kawaz)**: 新規起動フォームの既定は `fable` / `low`、`[デフォルトに保存]` は prompt のみ。effort 既定は `settings.json` ではなく ccmsg の表 (`fable` → `low`、`opus` → `medium`、`sonnet` → `medium`、`haiku` → `low`) とし、`session_launcher_config` の `default_effort` を削除 — §3.4、§3.9
- **2026-11-15 (kawaz、追加)**: 再起動は現在と同じ model で開始し (thinking 消失・キャッシュ再構築防止)、Status タブに「fork」フォームを追加 — §3.9、[DR-0028](./DR-0028-session-kill.md)
- **2026-11-15 (kawaz、追加 2)**: `--model` 無し resume の実測を受け、daemon が `resume` 起動の未指定 `model` / `effort` を現在値 (通し上書き含む) で補完する — §3.2、[DR-0028](./DR-0028-session-kill.md)
- **2026-11-17 (kawaz)**: 「statusの起動と再起動のフォームのモデルとエフォートは保存しないし設定も見ないし、今のセッションの値にする」「または非稼働中プロセスの場合はjsonlから取る」。Status タブの起動・再起動を `session_runs_as` 基準へ変更 (サイドバー「+ 新規」は `fable` / `low` のまま) — §3.4、§3.9、[DR-0028](./DR-0028-session-kill.md)
- **2026-11-18 (kawaz)**: 「forkてresumeにパラメータ一個足すだけだよね」。fork フォームも再起動と同じ値の取得・送信方式へ統一 — §3.9、[DR-0028](./DR-0028-session-kill.md)
- **DENV-Q1 = (a)** (kawaz 2026-11-27): daemon 起動箇所で `CLAUDE*`・`ANTHROPIC_*`・`AI_AGENT` をパターン除外し `CLAUDE_CONFIG_DIR` のみ残す。`clean_env` / `keep_env` 既定も同じ形に統一 — §3.1、[DR-0002](./DR-0002-daemon-supervision.md) §2
- **2026-12-01 (kawaz)**: 「フルモデル名を与えてもエラーとせずそのまま launch スクリプトに渡す」「値候補を schema に書くところは簡易名のみで良い」。起動入力の `model` は簡易名に加えてフルモデル名も受理しそのまま起動コマンドへ渡す (tool schema 候補・webui select・DR-0041 上書きは簡易名のまま) — §3.2、§3.7
- **2026-12-08 (kawaz)**: 「現在の作りではプロンプトなしで起動しても、SESSIONSには登場するし、FABから何かプロンプト送ればそこからTLがちゃんと流れてくるようになったのでプロンプトの必須制限が不要になりました」。hooks module は起動時に名乗るため、起動に prompt を必須としない。組み込み起動コマンドは `prompt` が無ければ prompt なしで起動し (既定 prompt を持たない)、webui の再起動・fork のフォームは空の prompt でも送信でき、空なら `prompt` を付けない — §3.1、§3.9、[launch-command](../design/launch-command.md)、[DR-0028](./DR-0028-session-kill.md)

## 6. 不採用

| 案 | 理由 |
|---|---|
| config にテンプレート (名前 + コマンド + 変数宣言) を複数持ち shell 変数で渡す | 起動入力のフィールドで十分。daemon / webui が変数体系を知る必要が生じ、shell quote 責務も設定者へ漏れる (§2.1) |
| 起動種別 `type` (新規 / continue / resume / fork) の variant 化 | claude オプションと別語彙になり二重記憶を強いる。fork は組合せで表現でき、top-level `oneOf` は Claude Code に tool を除外される (§3.7) |
| user role にリクエスト単位のコマンド上書きを許可 | 起動対象を config の 1 コマンドに固定する §3.8 の前提が崩れる |
| エージェントに起動スクリプトを Bash で叩かせる | 引数ぶれによる prompt 欠落と classifier ブロックが起きる (§1) |
| fork の新 id を起動先セッションの hello 待ちで取得 | `--fork-session` + `--session-id` で事前決定できる。hello 待ちは到達確認であり §2.3 の非対象 |
| daemon が起動 cwd を `root_dirs` 配下に制限 | cwd 信頼判定が起動コマンドと 2 か所に分裂する (§3.8) |
| tool handler が engine フィールドを名前除外してから読む | engine のフィールド追加のたびに壊れる。tool フィールドのみ抽出して検証する (§3.7) |
| 依頼者別の起動頻度制限 | daemon 保護はプロセス数上限 (`launch_max_concurrency`) で足り、許可判定は起動コマンドが `CCMSG_LAUNCH_REQUESTED_BY` で行う (§3.8) |
| Status タブの「新セッションを起動」を新規既定 (`fable` / `low`) で開始 | mythos セッションから開いた際に現在値と誤認する (kawaz 2026-11-17) |
| Status フォームの model / effort をタブ手元の status / override push から算出 | push 遅延や停止済み値の残留で daemon 補完値と食い違う。`session_runs_as` で同一ロジックを照会する (§3.4) |
| 再起動フォームで未変更欄を省き送信時の daemon 値で補完 | フォームを開いてから送る間の変更で表示と異なる model で resume される。表示中の値をそのまま送る (§3.9) |
| 選択肢へ写せない値で稼働中のセッションの起動フォームを既定で開始 | 既定値がセッション現在値に見えてしまう。未選択で開始し選択まで起動させない (§3.9) |
| `[デフォルトに保存]` で model / effort も保存 | 保存対象は prompt のみ (kawaz 2026-11-15) |
| 再起動・fork を新規既定 (`fable` / `low`) で開始 | model 変更により thinking 消失とキャッシュ再構築が起きる (kawaz 2026-11-15) |
| effort 既定を `settings.json` の `modelSettings.<model>.effortLevel` から取得 | 対話設定と起動既定を分離できず、model 変更時の effort も決められない (kawaz 2026-11-15) |
| 依頼者を起動コマンド入力 JSON の `requested_by` フィールドにする | 入力フィールドを claude オプションと 1 対 1 に保つ原則に反する |
| 起動コマンド環境から `TMPDIR` を単に unset する | macOS で全員共有の `/tmp` に落ちる。利用者ごとの一時ディレクトリへ置換する ([findings 2026-11-20-launch-inherits-daemon-tmpdir](../findings/2026-11-20-launch-inherits-daemon-tmpdir.md)) |
| `clean_env` 既定に `TMPDIR` を含める | unset しかできず `keep_env` で起動元セッションの置き場を残せてしまう |
| `launch_command` を必須にして既定を持たない | 未設定で使えず、hyoui 起動の定型スクリプトを各自書く手間が増える |
| transcript の `tool_use` 行から daemon が起動し結果も notify のみ | 同一ターン内で `session_id` を受け取って続けて送信できない (kawaz 2026-10-29) |
| tool `launch` を `ccmsg sidecar launch` (CLI) 経由のまま残す | 呼び出しごとの CLI プロセス起動と 65 秒の別待機が必要になる (kawaz 2026-10-29) |

## 7. 未確定

- **response の `timed_out`**: timeout の SIGTERM (`exit_code: 143`) と起動コマンド自身の終了 143 を応答上で区別できない (`daemon.log` には `timed_out=true` を記録)。対話 claude 起動後の timeout で `session_id` が返らない点も含め、実害が出たら追加を検討する
- **稼働中セッションへの `resume` / `continue`**: 同一 transcript へ 2 プロセスが書き込むことになる。daemon では止めず (§2.3) tool description で注意喚起し、組み込み起動コマンドが `ccmsg peers` に載る sid の `resume` を拒否する (kawaz 2026-12-11、[launch-command](../design/launch-command.md) 「continue」)。fork と `--continue` のままの起動は対象外。独自の起動コマンドと daemon で止めるかは未決
- **エージェント起動 `prompt` への発信者印**: 起動先でユーザ発言扱いになる (§3.8) ため、本文先頭に `ccmsg:<sid> から:` 相当の印 (DR-0039 §6 同型) を付けるかは未決 (起動コマンドが `CCMSG_LAUNCH_REQUESTED_BY` を見て付与可能)
- **model が description の組み合わせ規則を守るか**: input schema に組み合わせ制約がない (§3.7) ため実モデルでの順守率は未観測 (違反時は handler 入口で短いエラーを返す)

## 8. 関連

- [launch-command](../design/launch-command.md) — 起動コマンドの契約 (stdin JSON、claude 引数への写し方、終了コード)
- [runbook session-launcher-setup](../runbooks/session-launcher-setup.md) — 設定手順
- [findings 2026-10-25-fork-with-session-id](../findings/2026-10-25-fork-with-session-id.md) — `--fork-session` + `--session-id` 併用の実測、claude が拒む組み合わせ
- [findings 2026-10-25-launch-tool-input-schema](../findings/2026-10-25-launch-tool-input-schema.md) — top-level `oneOf` / `anyOf` の tool 除外
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — typed tool (`send` / `say` / `peers` / `launch`) の登録形式
- [DR-0038](./DR-0038-json-is-parsed-by-schema.md) — 入力と config のスキーマ検証
- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入 (§3.8 の比較対象)
- [DR-0028](./DR-0028-session-kill.md) — セッション停止・再起動・fork
- [DR-0008](./DR-0008-workspace-file-access.md) — `fs_list` (`dir_tree` はその subset)
- [DR-0009](./DR-0009-session-transcript-access.md) — 起動したセッションが hello で `peers` に載る既存経路
