# DR-0063: プロジェクトごとの autoMode を ccmsg が管理し、起動セッションへ `--settings` ファイルで渡す

- Status: Accepted (2026-11-22・2026-11-23、kawaz 裁定。裁定は末尾の「裁定」) — 🟡 部分実装 (済み: protocol の `project-auto-mode.ts`・`LaunchCommandInputSchema` の `settings`・ErrorCode `project_auto_mode_unreadable` / `auto_mode_defaults_unavailable`・`Paths.projectAutoMode` / `Paths.launchSettingsDir`、daemon の `project-auto-mode.ts` / `auto-mode-defaults.ts` と起動・再起動の settings と 3 つの op・`ev:"project_auto_mode"`、組み込みの起動コマンドの `--settings`、launch-command の契約、webui の `components/ProjectAutoMode.tsx` / `auto-mode-view.ts` の危険ゾーンの autoMode の行と 4 つのセクション、項目ごとの翻訳のタブ。足した soft_deny / allow が対話のセッションの classifier の判定に効くことは観測した ([findings 2026-11-23](../findings/2026-11-23-project-auto-mode-effective-in-classifier.md)、発言の影響は切り分けていない)。残り: §10 の実機の確かめ (走っているセッションが settings のファイルを読み直すか))
- Date: 2026-11-22

## Context

auto mode の classifier に渡すルール (`autoMode` の `environment` / `allow` / `soft_deny` / `hard_deny`) を、プロジェクトごとに調整したい。kawaz の依頼 (2026-11-22) の要点:

> リポジトリ内の autoMode は見るべきでない。ccmsg 側でプロジェクトごとの設定 (cwd 基準) として持てるようにするのが良さそう。webui を通じて daemon が管理し、セッションの Status タブに autoMode の調整 UI を追加する。

> 各エントリがセクションごとに 2 段のリスト表示になっており、ルール 1 個をクリックしたら textarea に切り替わって ⌘Enter で保存したり、[＋] で追加したりできる。空文字で保存したらそのエントリは削除するを表現し、削除ボタンは置かない。

> autoMode の編集は危険ゾーン側に置く。終了ボタンの下。

> 適用は再起動で反映される、というのは注釈として書いておく。ユーザは再起動ボタンを押せばよいだけ。

> `--settings` では完全上書きはそもそも出来ないんだよね？なら出す必要性自体ゼロ (2026-11-23、`$defaults` を画面に出すことについて)

### 公式ドキュメントの仕様 (code.claude.com の `auto-mode-config` と `settings-reference`、2026-11-22 参照)

- classifier は `autoMode` を user settings・managed settings・`--settings` (「Per-invocation overrides for automation」) から読み込む。`.claude/settings.json` と `.claude/settings.local.json` の `autoMode` は無視される (「Both files live in the repo directory, so a checked-in repo or a build step could otherwise inject its own allow rules」)
- 「Entries from each scope are combined」「When more than one of those files sets the same array, Claude Code concatenates the entries」
- 「Include the literal string `"$defaults"` in every array you set, so your rules add to the built-in ones. If you leave it out, your rules can replace them」。`$defaults` の位置に組み込みの既定ルールが展開される。「Each section is evaluated independently」(未指定のリストは組み込み既定のまま)
- 公式ドキュメントには、scope をまたいだ `$defaults` の評価規則 (片方の scope が `$defaults` を含み、他方が含まない場合) と空配列 `[]` の扱いが記載されていない。下記の実測で仕様を確認した
- `autoMode.classifyAllShell` (Boolean、既定 `false`): `true` にすると auto mode 中は Bash / PowerShell の allow rule (`permissions.allow` の `Bash(npm test)` 等) をすべて無効化し、全シェルコマンドを classifier に通す。`false` では任意コードを実行しうるルール (`Bash(*)`、`Bash(python *)` 等) のみ無効化する。scope は user または managed で「Read wherever `autoMode` is read」だが、複数 scope で値が競合した際の優先規則は未記載
- `claude --help` の `--settings <file-or-json>` は「Settings file or JSON string to load more settings from」で、単一値をとる (`--add-dir <directories...>` や `--betas <betas...>` のような可変長ではない)。2 回指定時の挙動は未記載

### 実測結果 (2026-11-22、Claude Code 2.1.330)

`claude [--settings '<JSON>'] auto-mode config` の出力リスト件数で確認した (user 側は一時 config dir の `settings.json` に記述)。組み込み既定は environment 21 / allow 16 / soft_deny 72 / hard_deny 1 件。

| user settings のリスト | `--settings` のリスト | 結果の件数 |
|---|---|---|
| `$defaults` + 8 件 (allow) | なし | allow 24 |
| 同上 | 1 件、`$defaults` なし | allow 25 (追加項目は user 項目の後ろ) |
| 未記述 | 1 件、`$defaults` なし | soft_deny **1** (組み込み既定が消滅) |
| 未記述 | `$defaults` + 1 件 | soft_deny 73 |
| 未記述 | `[]` | soft_deny 72 (空リストは未記述と等価) |
| `$defaults` + 1 件 | `[]` | soft_deny 73 |
| 1 件、`$defaults` なし | なし | soft_deny 1 |
| 同上 | `[]` | soft_deny 1 |
| 同上 | `["$defaults"]` | soft_deny **73** (user が外した既定が復活) |
| 1 件、`$defaults` なし (allow) | 1 件、`$defaults` なし | allow 2 |
| `[]` | なし | soft_deny 72 |

- リストごとに、いずれかの scope が非空リストを書いていれば全 scope の項目が連結される。いずれかの項目に `$defaults` が含まれていれば、その位置に組み込み既定が 1 回だけ展開される (1 リスト内に `$defaults` を 2 回書いても 1 回)。どの scope も非空リストを書いていなければ組み込み既定になる
- 空リスト `[]` はどの scope でも未記述と同じ扱いになる
- `--settings` を 2 回渡してもエラーにならず、後ろの 1 つだけが有効になる (前の `--settings` の autoMode は無視)。ファイルパスと JSON 文字列のどちらでも同一に解釈される
- `claude auto-mode defaults` は所要 0.4 秒、出力 82 KB。個人環境の config dir と空の config dir で出力は同一だった
- `auto-mode config` の出力に `classifyAllShell` は含まれない (4 リストのみ)
- 対話セッションの classifier が `--settings` の `autoMode` (`allow` / `soft_deny`) を判定に使うことを観測済み ([findings 2026-11-23](../findings/2026-11-23-project-auto-mode-effective-in-classifier.md)。ユーザ発言の影響は未切り分け)
- 未検証: Claude Code が起動後に `--settings` ファイルを再読み込みするか (§10 で検証)

### ccmsg 側の前提

- daemon は claude を直接起動しない。新規起動・continue・resume・fork・再起動はすべて、設定された起動コマンドへ標準入力で JSON (`LaunchCommandInputSchema`) を渡す単一経路 (`session-launch.ts` の `launchSession`) を通る ([DR-0018](./DR-0018-session-launcher.md) §3、[launch-command](../design/launch-command.md))。再起動は `session-restart.ts` の `resumeLaunch` で入力を組み立て、プロセス停止後に同じ `launchSession` を呼ぶ ([DR-0028](./DR-0028-session-kill.md))。webui フォームやエージェント用 tool `launch` の入力は `LaunchInputSchema` であり、`session_id` のように daemon だけが補う field は `LaunchCommandInputSchema` のみに存在する
- btw の fork はセッション内の hooks module が起動する fork subagent であり、本体の権限 (permission mode および起動時に渡した settings) を継承する ([DR-0060](./DR-0060-btw-mode.md) §2)
- 起動コマンド入力の field 名は claude オプション名の snake_case とし、起動コマンドは未知の field を推測で無視せず非零終了する契約である (launch-command の「入力」)
- 既存の ccmsg 起動経路 (daemon、組み込み起動コマンド `default-launch-command.sh`) では `--settings` を付けていないが、カスタム起動コマンドは独自に付けうる
- セッションの repository (`host` / `owner` / `name`) は daemon が cwd から子プロセス無しで導出する (`repo-derive.ts` の `deriveLocation`)。jj の別 workspace (`.jj/repo` がファイル) や git の linked worktree でも元リポの remote を辿る。SESSIONS ツリーでもこの値を owner → repo の 2 段表示に使用している ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §10)
- セッションの config dir は agents 行・peers 行の `config_dir` で取得できる
- ユーザが手動編集してよい設定は ccmsg の config dir、daemon のみが書く状態は state dir に置く (`packages/protocol/src/paths.ts`)。ユーザ編集を daemon が検証して保存する前例に userscript ソース (`<configDir>/userscript.ts`、[DR-0057](./DR-0057-webui-userscript.md)) がある
- Status タブの下部は「セッション操作」(新規起動・fork・再起動) と、その下の「危険ゾーン」セクション (終了ボタン行) の構成になっている (`StatusPanel.tsx` の `SessionControls` / `KillZone`)

## 目的

プロジェクト (repo) ごとに auto mode の classifier ルールを追加し、そのプロジェクトで ccmsg が起動するセッション (および btw の fork) へ適用する。リポジトリ内のファイルは読まず、対象セッションを表示中の webui から編集でき、ユーザ設定や組み込み既定のルールと並べて見比べられるようにする。プロジェクト設定はルールの追加のみを行い、ユーザ設定も組み込み既定も減らさない。

増やしたくないもの:

- **claude 起動経路の分岐**: 起動コマンド入力に field を 1 つ追加するだけにとどめ、`--settings` 付与用の別機構を作らない
- **エージェントによる classifier ルール変更経路**: 編集はユーザ操作 (user role) のみに限定する
- **プロジェクト設定で組み込み既定を消す経路**: `$defaults` は daemon が常に付与し、ユーザが外す UI/op を持たない
- **autoMode 以外の settings 注入**: ccmsg が生成・渡す settings は `autoMode` の 4 リストのみに限定する

## Decision

```mermaid
flowchart LR
    UI["webui (Status タブ 危険ゾーン)"] -->|"project_auto_mode_write"| Store["configDir/project-auto-mode.json"]
    Launch["セッション起動 / 再起動 (cwd)"] --> Derive["repo / cwd キー導出 + 各非空セクション先頭に $defaults 付与"]
    Store --> Derive
    Derive -->|"SHA-256 で命名 (0600)"| File["stateDir/launch-settings/<sha256>.json"]
    File -->|"LaunchCommandInput.settings"| Cmd["起動コマンド (--settings <path>)"]
    Cmd --> Claude["claude プロセス (classifier / btw fork へ継承)"]
```

### 1. 層の関係 (`$defaults` の意味)

- プロジェクト設定は追加専用とする。プロジェクト項目はユーザ設定に連結され、ユーザ項目もユーザ側の `$defaults` も削除できない (実測)。組み込み既定を消す機能も持たない
- daemon はプロジェクトに項目が存在するセクションの settings 先頭に常に `"$defaults"` を挿入する (§4)。ユーザがそのリストを書いていない状態で `$defaults` 無しの項目だけを渡すと組み込み既定が消滅するため (実測表の「未記述 / 1 件、`$defaults` なし」)、これを防ぐ
- `"$defaults"` はプロジェクト項目として登録できず、入れ外し操作も画面表示も持たない (§6)
- セクションごとに、P = プロジェクトに項目あり、U = ユーザが非空リストを記述、Ud = ユーザリストに `$defaults` あり、とすると:
  - **組み込み既定が有効になる条件**: `P || (U && Ud) || !U`。逆に無効になるのは「ユーザが `$defaults` 無しで記述しており、かつプロジェクトに項目が無い」場合のみ
  - **実効リスト**: ユーザ項目 (Ud なら `$defaults` 位置に組み込み既定) に続けて、P なら組み込み既定 (ユーザ側で展開済みなら重複しない) とプロジェクト項目が並ぶ
- **エッジケース**: ユーザが `$defaults` 無しでリストを記述して組み込み既定を外している状態でも、プロジェクトがそのセクションに項目を追加すると、そのプロジェクトでは組み込み既定が復活する (実測表の「1 件、`$defaults` なし / `["$defaults"]` → 73」)。classifier への制約が増える安全側の挙動であるため許容する

### 2. 保存先とデータ形式

- 保存先は ccmsg の config dir 配下の `project-auto-mode.json` (`Paths.projectAutoMode`)。手動編集も許容する設定のため config dir に置き、webui 操作時は daemon が更新する。書き込みは一時ファイル出力 → `fsync` → `rename` で原子的に行う。`project-auto-mode.json` が symlink (dotfiles 管理等) の場合は実体 (`realpath`) の隣に一時ファイルを作って実体を置き換え、symlink を維持する。パーミッションは元ファイルを継承 (新規時は `0644`)。書き込み前にスキーマで再検証し、自身が読み戻せない内容は書かない
- スキーマ (valibot、protocol に定義):

```ts
const AutoModeEntrySchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(2000),
  v.check((s) => s !== "$defaults", "$defaults is not an entry"),
);
/** セクションは項目のリスト (保存の順) */
const AutoModeSectionSchema = v.array(AutoModeEntrySchema);
const AutoModeSectionsSchema = v.strictObject({
  environment: v.optional(AutoModeSectionSchema, []),
  allow: v.optional(AutoModeSectionSchema, []),
  soft_deny: v.optional(AutoModeSectionSchema, []),
  hard_deny: v.optional(AutoModeSectionSchema, []),
});
const ProjectAutoModeFileSchema = jsonText(
  v.strictObject({ projects: v.record(ProjectKeySchema, AutoModeSectionsSchema) }),
);
```

- `ProjectKeySchema` はプロジェクトキー (§3)。保存時は空のセクションを省略し、4 セクションすべてが空になったプロジェクトキーはキーごと削除する。JSON 構造は Claude Code の `autoMode` と同形式 (`{"projects": {"repo:github.com/o/r": {"allow": ["..."]}}}`)
- 各項目は classifier が読む自然文であり、内部の改行を許容する。前後の空白はトリムする
- **サイズ上限**: 1 項目あたり 2000 文字、1 プロジェクトの生成 settings JSON は 32 KiB まで (classifier 判定ごとにコンテキストを消費するため)。32 KiB 上限は webui 保存 (`project_auto_mode_write`) 時のみ検証し、起動時は検証しない (手動編集で超過していてもそのまま渡す)。保存時は「変更後が 32 KiB 超、かつ変更前よりサイズが増加する」場合のみ `invalid_args` で拒否するため、手動編集で超過したプロジェクトでも削除・短縮の保存は通り上限内へ戻せる
- 起動および op のたびに毎回ファイルから読み込む (軽量なためキャッシュしない)。手動編集の内容が daemon 再起動なしで次のセッション起動から反映される

Design rationale: `$defaults` は保存形式に持たせず、daemon が settings ファイルを生成する際に自動付与する (§1)。プロジェクト側で `$defaults` を外すメリットが無く (ユーザ未記述リストの組み込み既定を消すだけで、ユーザ項目もユーザ側 `$defaults` も消せない)、トグルを持つと非安全側にしか働かない状態が生まれるため。

### 3. プロジェクトキー

キーはセッション (起動) の cwd から daemon が導出する。webui はキーやパスを送らず、セッションの `sid` のみを渡す (§7)。

- **repo キー**: `repo:<host>/<owner>/<name>` (`deriveLocation` の `repository`)。同一リポの別 jj workspace・git worktree・リポ外に作った worker workspace・サブディレクトリすべてで共通設定になる
- **cwd キー**: `cwd:<cwd の realpath>`。repository を導出できない cwd のみ使用
- remote を書き換えるとキーが変わり別プロジェクトの設定に一致しうるが、検討のうえ現行規則を維持する (kawaz 2026-11-22 確認、裁定 14)

### 4. settings ファイルの生成

- daemon はセッション起動ごとに、cwd のキー (§3) の設定から `{ "autoMode": { ... } }` の settings JSON を組み立てる
  - 出力対象はプロジェクト項目があるセクションのみ。各配列は `"$defaults"` を先頭に 1 回置き、続けてプロジェクト項目を保存順で並べる
  - 項目の無いセクションは出力しない (`[]` は未記述と等価であり、`["$defaults"]` だけ書くと項目未追加のプロジェクトでユーザが外した組み込み既定を復活させてしまうため)
  - 出力するセクションが 1 つも無ければファイルを生成せず、起動入力の `settings` も省略する
- 配置先は state dir 配下の `launch-settings/<内容の SHA-256 hex>.json` (`Paths.launchSettingsDir`)。ディレクトリは `0700` (既存ディレクトリも `0700` に補正)、ファイルは `0600`
  - 起動時に同名ファイルを読み込み、内容が完全一致すれば書き換えずに mtime のみ更新する。存在しないか内容が異なる (0 バイト・破損 JSON・手動改変) 場合は一時ファイル作成 → `fsync` → `rename` で置き換える。claude は空や破損した settings ファイルを黙って無視する (実測 2.1.330) ため、ファイル名一致だけでスキップしない
  - 内容ハッシュで命名するため、一度生成されたファイルの中身は不変である。仮に稼働中セッションが起動後に再読み込みしても (未検証、Context)、起動時の設定のまま保たれる。編集内容は次の起動・再起動から反映され、画面の注釈 (§6) と一致する
  - 起動ごとに同ディレクトリ内で mtime が 30 日より古いファイルを掃除する (今回渡すファイルは対象外)。生成と掃除は daemon 内で直列実行し、並行起動が参照するファイルを誤削除しない (30 日超の長期稼働セッションのファイルは消えうる。再読み込み有無は未検証、Context)
- `project-auto-mode.json` が読めない (構文エラー・スキーマ違反) 場合や settings ファイルを書けない場合は、新 ErrorCode `project_auto_mode_unreadable` で起動を拒否し起動コマンドを呼ばない。settings 無しで起動すると追加済みの `soft_deny` / `hard_deny` が黙って外れてしまうため。なお `project-auto-mode.json` が存在しない場合は「設定なし」として正常扱いする

Design rationale: ファイル渡しを採用する (kawaz 2026-11-22)。JSON 文字列を引数に直書きすると長文時に `ps` / `pstree` の視認性を損ね、起動コマンド側のクォート・エスケープも煩雑になる。ファイルパスなら短い 1 引数で済む。

### 5. 起動コマンドへの渡し方

- `LaunchCommandInputSchema` に任意 field `settings` (§4 のファイル絶対パス) を追加する。claude の `--settings` オプションに対応する
- `settings` は daemon のみが付与する。webui フォームやエージェント tool `launch` の入力 (`LaunchInputSchema`) には含めず、呼び出し元からは指定できない (`session_id` と同様)
- 起動種別 (新規・continue・resume・fork・再起動) および依頼元 (ユーザ・エージェント) を問わずすべてに適用する。キーは起動対象 cwd から導出する
- 再起動時はプロセス停止前に settings ファイルを生成する。生成に失敗した場合 (§4) はプロセスを止めずに拒否する (DR-0028 の「拒否理由は停止前に確認する」原則)
- daemon.log の `session_launch` 行に `auto_mode_entries=<件数>` を記録する (ルール本文は出さない)
- `--settings` は複数回渡すと最後の 1 つしか効かない (実測)。他の目的で `--settings` を併用しているかの確認と統合は、claude 引数を組み立てる起動コマンド側の責務とする
  - **組み込み起動コマンド**: 他で `--settings` を使わないため、`settings` があればそのまま `--settings <path>` を付与する
  - **カスタム起動コマンド**: 独自に settings を渡す場合は 2 つを 1 ファイルにマージして `--settings` を 1 回だけ渡す。独自 settings を土台に、`autoMode` の 4 リストを「独自リスト + ccmsg ファイルのリスト」で連結する (`$defaults` が 2 回並んでも組み込み既定の展開は 1 回のみ、実測)。ccmsg のファイルには `autoMode` の 4 リスト以外の key が無いため他設定と衝突しない。マージ結果はコマンド独自の一時ファイルに書き、ccmsg のファイルは改変しない
- `launch-command` 契約に `settings` の入力定義・`--settings <path>` への写像・上記マージ責務を追記する。起動コマンドは未知 field で非零終了する契約なので、`settings` 未対応の古いカスタム起動コマンドは設定ありプロジェクトの起動時に非零終了する (黙って無視されない)

### 6. UI (Status タブの危険ゾーン)

- 危険ゾーンセクションの終了ボタン行の下に、セッション操作・終了行と同一レイアウトの操作行 (枠・見出し・説明・右端ボタンの部品と CSS を流用) を 1 行配置する。見出しは `autoMode の調整`、説明は `このプロジェクト用に autoMode の設定を追加します`、右端ボタンは開閉用の `編集する` / `閉じる`。ボタンには `aria-expanded` と `aria-controls` を付与し、開閉状態は画面ローカル state のみ (保存せず、既定は閉じ)
- 展開時のみ同枠内の下部に編集 UI を描画し、データ取得 (`project_auto_mode_read`) もそのタイミングで開始する。閉じている間は描画も読み込みも行わない。閉じると編集中の textarea は破棄する。終了行とは別枠とし、見出しと枠の色は終了行と同じ危険ゾーンの赤 (`status-actions-danger`、裁定 18)。右端の開閉ボタン (`編集する` / `閉じる`) も「終了」と同じ危険スタイル (赤枠・赤字、`status-kill-button`。disabled / hover も同様、kawaz 2026-11-24)。展開した中身側の文字や枠は赤にしない
- 展開した 4 セクションの下に、プロジェクトキーの表示 (`github.com/kawaz/claude-ccmsg` 形式、cwd キーはパス) と注釈「ccmsg が起動・再起動するセッションに `--settings` で渡す。今のセッションに効かせるには再起動する」を表示する。`session_launcher` 未設定時は「起動コマンドが設定されていないので、起動には渡らない」を併記する
- `$defaults` は画面上のどこにも表示しない (§1。daemon が自動付与するため)。ユーザ設定内の `$defaults` も一覧から除外する

#### 4 つのセクション

展開エリアの先頭に、`environment` / `allow` / `soft_deny` / `hard_deny` をこの順で、0 件のセクションも含めすべて閉じた状態で並べる。

```
▶ environment (0)
▶ allow (2)
▶ soft_deny (0)
▶ hard_deny (0)
```

- 見出し括弧内の件数は、このプロジェクトに追加した項目数のみ (ユーザ設定とデフォルト設定は含めない)
- 開くとインデントした 1 つのリストに上から: プロジェクト項目 (保存順)、`[＋]`、`ユーザ設定 (<セクション名>)`、`デフォルト設定 (<セクション名>)` を並べる

```
▼ allow (2)
  - pwd を実行して良い
  - ユーザの確認なしで xx を取得して良い
  - [＋]
  - ▶ ユーザ設定 (allow)
  - ▶ デフォルト設定 (allow)
```

- 開閉には `<details>` / `<summary>` を使い、JS で開閉状態を管理しない (タブ切り替えや画面再オープン時は閉じた状態に戻る)

#### ユーザ設定とデフォルト設定

| 見出し | 内容 | 表示条件 | 配色 (既存トークン) |
|---|---|---|---|
| `ユーザ設定 (<セクション名>)` | セッションの config dir 内 `settings.json` の該当 `autoMode` リスト (`$defaults` 除外)。0 件なら「項目なし」1 行 | 常時 | 背景 `--info-surface`、左罫 `--info-border` |
| `デフォルト設定 (<セクション名>)` | `claude auto-mode defaults` の該当リスト | 組み込み既定が有効な時のみ (§1)。ユーザ設定が読めずプロジェクト項目も無い場合は判定不能なため非表示 | 背景 `--gray-3`、左罫 `--gray-7` |

- 見出しにセクション名を添えるのは、件数が多いセクション (デフォルトの `soft_deny` は 72 件) を閲覧中にどのセクションを見ているか見失わないようにするため (全 4 セクション共通)
- どちらも初期状態は閉じており、開くと読み取り専用の項目が並ぶ (クリック不可・カーソル変化なし)。色分けだけでなく見出し文言でも区別する
- 取得失敗時は展開内に理由を 1 行表示する (`config dir が分からない`、`settings.json が読めない: <理由>`、`claude auto-mode defaults が答えなかった: <理由>`)

#### 翻訳タブ

- 全項目 (プロジェクト・ユーザ設定・デフォルト設定のすべて) に TL 吹き出しと同一の翻訳タブを付与する。部品は `BubbleFooter` (hover ツールバー)・`TranslatedScope`・`useBubbleTranslationTab`・`useTranslatedText`・`useTranslationAvailability` をそのまま再利用し、autoMode 専用の翻訳部品や判定ロジックを作らない
- 既定タブは [DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8 と同一: `ja(plamo)` が利用可能かつ英語段落を含む項目は、可視範囲付近に入った際に 1 度だけ `ja(plamo)` を自動選択する。折りたたまれたセクションや閉じたユーザ設定・デフォルト設定内の項目は DOM 領域を持たず可視判定にかからないため、開いて画面付近に来た項目から翻訳される。訳文は段落原文をキーに端末メモリへキャッシュする (DR-0049 §7)
- プロジェクト項目で訳文タブを選択中でも、クリックして開く編集用 textarea には原文を表示する
- タブは画面幅によらず項目の下に配置し、項目本文は行幅いっぱいに使う (kawaz 2026-11-24: 右配置だと本文幅が狭くなるため、TL 吹き出しの足元と揃える)

#### プロジェクト項目の編集

- 項目クリックでその場が textarea に切り替わる (初期値は該当項目の原文)
- ⌘Enter (mac 以外は Ctrl+Enter。FAB と同じ `composer-keydown.ts` 判定) で保存、Enter は改行
- textarea の下に右寄せで「やめる」「保存」ボタンをこの順で配置する (コメントフォーム [DR-0062](./DR-0062-comments.md) の `CommentForm` と並びを統一)。「保存」は追加・更新とも危険ボタン見た目 (`status-kill-button`、kawaz 2026-11-24)、「やめる」と `[＋]` は通常ボタンとする。端末によらず PC でも常時表示する。「保存」は ⌘Enter、「やめる」は Esc と同動作 (裁定 13)
- Esc で編集をキャンセルして元の表示へ戻す。フォーカスが外れても編集状態は維持する (入力喪失防止)。他項目のクリックや `[＋]` 押下でも開いている textarea は閉じず、同セクション内で複数同時編集できる
- **他画面からの同時変更への追従**: 他タブ・他デバイスが項目を追加・削除・移動しても、編集中の textarea は元の文で追跡して維持する。編集開始時と件数が同じで該当位置の文が変わっていれば「別の画面が先に変えた。今の文: <今の文>」を textarea の上に表示する。件数が変わり該当項目が見つからなければ削除されたとみなし、textarea を末尾に残して「別の画面が先にこの項目を消した」を表示する
- **競合時の再保存**: 先に変更された項目の保存は、まず編集開始時の文を `before` として送って `file_conflict` を受け、注釈を「別の画面が先に変えた。もう一度保存すると上書きする。今の文: <今の文>」に更新する。次の保存では最新文を `before` にして上書きする。削除された項目の保存は、1 回目は送信せず注釈を「別の画面が先にこの項目を消した。もう一度保存すると最後に足す」へ変え、次の保存で末尾に追加する
- 空文字 (空白のみを含む) で保存するとその項目を削除する。専用の削除ボタンも確認ダイアログも置かない
- `[＋]` で該当セクションのプロジェクト項目末尾に空の textarea を開く。空のまま ⌘Enter または Esc で追加せず閉じる
- 保存リクエスト中は textarea を disabled にし、成功で表示モードに戻る。拒否時は textarea を開いたまま理由を下に表示する
- 同一プロジェクトキーの設定が別タブ・別デバイス・同一 repo の別セッション画面で更新されると、`ev:"project_auto_mode"` (§7) により展開中の画面のプロジェクト項目・見出し件数・デフォルト設定の表示有無が自動更新される。ただし自身が編集中の textarea 内容は上書きしない (保存時に `before` 不一致で `file_conflict` となり最新を読み直す)
- ユーザ設定は Status タブ表示時・保存後・再接続時に再読み込みする (push 配信はしない)。再読み込み失敗時は直前の表示と編集中 textarea を維持し、エラー理由を 1 行添える
- デフォルト設定の取得に失敗した場合は、次回の再読み込み契機 (タブ再表示・保存・再接続) で再取得する

### 7. op と ev (すべて user role のみ)

- `project_auto_mode_read { session_id }` → `{ ok: true, key, label, project, user, builtin_version? }`
  - `key` / `label`: 対象セッションの cwd から導出したプロジェクトキーと表示用ラベル (§6)
  - `project`: 4 セクションの項目配列 (未記述セクションは空配列)
  - `user`: `{ config_dir_name, autoMode, defaults_dropped }` または `{ unavailable: <理由> }`。`autoMode` は `$defaults` を除いた項目配列。`defaults_dropped` は「`$defaults` 無しで非空リストを書いたセクション名」の配列で、デフォルト設定の表示判定 (§1) にのみ使う。セッションの config dir (agents / peers 行の `config_dir`) の `settings.json` を毎回読み込む
  - `builtin_version`: 組み込み既定のバージョンキー (下記 `auto_mode_defaults_read` 用)。取得不能なら省略
  - エラー: `session_not_found` (daemon が該当 sid の cwd を知らない。hello の cwd が空・非絶対パス・キーのスキーマ違反となるケースも含み、不正キーは生成・保存しない)、`project_auto_mode_unreadable` (`project-auto-mode.json` が読めない)
- `auto_mode_defaults_read { version }` → `{ ok: true, version, label, defaults: { environment, allow, soft_deny, hard_deny } }`
  - daemon が子プロセスで `claude auto-mode defaults` を実行した結果。82 KB と大きいため `project_auto_mode_read` には毎回載せず、webui 側でバージョンキーごとにメモリキャッシュする
  - 実行する `claude` は daemon の PATH 上のもの。環境変数は起動コマンドと同じ `clean_env` / `keep_env` (`session_launcher` 未設定時は省略時の既定、[DR-0018](./DR-0018-session-launcher.md) §3.1) で掃除し、タイムアウトは 10 秒。config dir は指定しない (個人面と空 config dir で出力同一、Context)
  - エラー: PATH に `claude` が無ければ `claude_not_found`。`claude auto-mode defaults` または `claude --version` の非零終了・10 秒タイムアウト・出力パース失敗は新 ErrorCode `auto_mode_defaults_unavailable` (`msg` に理由)
  - バージョンキーは `claude` の realpath と mtime から生成する不透明文字列 (アップデートで実体が替わると変化)。daemon は出力と `claude --version` の 1 行目 (`label`、画面のバージョン表記) をこのキーでメモリキャッシュし、キー変化時のみ再取得する。失敗結果はキャッシュせず次回再試行する
  - 引数 `version` が現行キーと一致しなければ `invalid_args` を返す (webui は `project_auto_mode_read` から読み直す)
- `project_auto_mode_write` → `{ ok: true, project }` (項目の追加・更新・削除)
  - 引数形式は 2 種: `{ session_id, section, text }` (末尾追加、`text` 空なら無操作) または `{ session_id, section, index, before, text }` (`index` と `before` はペア必須。該当位置の現在文が `before` と一致すれば `text` へ置換し、空なら削除。不一致なら `file_conflict` を返し、webui は最新を読み直して編集を維持)
  - `invalid_args`: `section` が 4 種以外、`index` 範囲外、`text` が上限超または `"$defaults"`、どちらの引数形式にも合致しない (`$defaults` トグル用形式は存在しない)
  - 保存成功後、全 user role 接続へ `ev:"project_auto_mode" { key, project }` を配信する。webui は表示中セッションのキーと一致する場合のみ反映する
- session role (エージェント) 接続および hooks module の `POST /op` からは `bad_request` で拒否する。エージェントが自身の `allow` を広げる口や、追加依頼の経路も作らない

Design rationale: 組み込み既定は daemon が `claude` を子プロセス実行して取得する (kawaz 裁定)。セッションを起こさない読み取り専用サブコマンドであり、セッション起動経路は起動コマンドのまま保つ。daemon の PATH 上の claude と稼働中セッションの claude のバージョンが異なる場合、デフォルト設定は PATH 上の claude バージョンの既定となる。

### 8. btw の fork

- btw の fork にも本体と同一のプロジェクト `autoMode` が適用される (kawaz: btw も同じ)。fork はセッション内で起動する subagent であり、本体の permission mode と起動時 settings を継承し、書き込み系 tool も本体と同じルールで classifier 判定される ([DR-0060](./DR-0060-btw-mode.md) §2)
- btw 専用の settings ファイルは生成せず、別 settings を渡す経路も持たない。本体起動後に保存した変更は、本体と同じく再起動まで btw にも反映されない

### 9. やらないこと

- リポジトリ内ファイル (`.claude/settings*.json` 等) からの autoMode 読み書き
- `autoMode` の 4 リスト以外の settings (`permissions`、`env`、`autoMode.classifyAllShell` 等) の `--settings` 注入 (`classifyAllShell` は classifier への説明ではなく permission rule の挙動スイッチであり、複数 scope 競合時の規則も公式未記載かつ `claude auto-mode config` に出ないため、適用結果を画面表示できない)
- 稼働中セッションへの即時反映 (反映は再起動)
- プロジェクト設定によるユーザ設定・managed settings・`$defaults` の削除
- managed settings 項目の画面表示
- ユーザ設定の編集 (Claude Code の `/permissions` の Auto mode タブ等で行う)
- 項目の並べ替え操作
- CLI からの編集

### 10. 試験の観点

- user role 以外からの `project_auto_mode_read` / `project_auto_mode_write` / `auto_mode_defaults_read` は `bad_request` となり、ファイル書き込みも `claude` 実行も行わない
- tool `launch` 入力や webui 起動フォームに `settings` を含めても未知 field として `invalid_args` で拒否され、起動コマンドに渡る `settings` は daemon 生成ファイルのパスのみ
- 設定の無いプロジェクトでは起動入力に `settings` が含まれない (従来と同一)
- 生成 settings ファイルには項目のあるセクションのみ出力され、各配列先頭に `"$defaults"` が 1 回、続けて保存順で項目が並ぶ。空セクションや `autoMode` 以外の key は含まない
- `project-auto-mode.json` のセクションは文字列配列のみ受理し、`{ entries }` や `defaults` を含む形式は読めない。`project_auto_mode_write` に `defaults` のみ送ると `invalid_args` でファイル無変更
- ユーザ設定の読み込みは `$defaults` を除外し、`$defaults` 無しで非空記述されたセクション名のみ `defaults_dropped` に入れる
- 同一内容での 2 回起動は同じパスを渡しファイルを書き直さない。設定変更後の起動は別パスになり、旧ファイルの内容は変化しない
- 新規・continue・resume・fork・再起動のすべてに `settings` が渡る。再起動時に `project-auto-mode.json` が読めない場合はプロセスを停止せず `project_auto_mode_unreadable` で拒否する
- 同一リポの別 jj workspace・git worktree・サブディレクトリで同じプロジェクトキーになり、repo を導出できない cwd は `cwd:` キーになる
- `before` 不一致の `project_auto_mode_write` は `file_conflict` でファイル無変更
- 空文字保存で項目が削除され、4 セクションすべてが空になったキーはファイルから消える
- 保存後に他接続の user role へ `ev:"project_auto_mode"` が届き、同キー表示中の画面の項目・件数・デフォルト設定表示有無が更新される (編集中 textarea は維持)
- 4 セクションは 0 件でも表示され既定で閉じている。見出し件数はプロジェクト項目数のみ
- 展開内の並びがプロジェクト項目・`[＋]`・`ユーザ設定 (<セクション名>)`・`デフォルト設定 (<セクション名>)` の順で、後者 2 つは初期閉じ・全 4 セクションでセクション名付き
- ユーザ設定・デフォルト設定の項目はクリックしても編集不可
- 画面のどこにも `$defaults` 文字列が表示されない (ユーザ設定に `$defaults` があっても非表示)
- デフォルト設定の表示有無が §1 の規則どおり: プロジェクト項目 (あり/なし) × ユーザ (`$defaults` あり / `$defaults` 無しで項目あり / 未記述) の 6 通りと、ユーザ設定読み込み不可時
- 各項目 (プロジェクト・ユーザ・デフォルト) に翻訳タブが付き、`ja(plamo)` 利用可能時は英語項目が `ja(plamo)`、英語段落無し項目が `original` で初期表示される
- `auto_mode_defaults_read` は `claude` の realpath と mtime が変わらない限り再実行しない
- 組み込み起動コマンドが `settings` を `--settings <path>` 1 つで claude に渡す (モック claude で引数確認)
- 実機確認 (使い捨てセッション):
  - 項目を追加したプロジェクトで ccmsg から起動したセッションの classifier が、追加 `soft_deny` で止め・追加 `allow` で通すこと (観測済み: [findings 2026-11-23](../findings/2026-11-23-project-auto-mode-effective-in-classifier.md)。発言で触れずに追加した場合の判定は未確認)
  - 起動後に settings ファイルを別内容へ差し替えた際、稼働中セッションが再読み込みするか

## 裁定 (kawaz 2026-11-22)

1. リポの中の autoMode は見ない。ccmsg がプロジェクトごとの設定として持ち、webui を通じて daemon が管理する
2. 設定の単位は repo (`<host>/<owner>/<name>`) で、repo の無い cwd だけ cwd (§3)
3. 書き換えは user role だけ。エージェントが項目の追加を頼む経路は作らない (§7)
4. 編集はセッションの Status タブの危険ゾーン、終了ボタンの下。4 つのセクションを全部置く (§6)
5. セクションごとの 2 段のリスト、クリックで textarea、⌘Enter で保存、[＋] で追加、空で保存すると削除、削除ボタンは無し (§6)
6. 反映は再起動で、そのことを注釈で書く (§6)
7. `--settings` は 1 つにまとめる。渡し方は JSON の文字列でなく、daemon が state dir の下に作るファイル (§4、§5)
8. 画面はプロジェクトの項目 (編集できる) と、ユーザの設定 (config dir の `settings.json`、見るだけ)・組み込みの既定 (`claude auto-mode defaults`、見るだけ) を見出しで分けて並べる。同じ repo の設定の変更は開いている画面に反映する (§6、§7)
9. `$defaults` は daemon が、プロジェクトに項目があるセクションの settings に常に先頭に入れる。プロジェクトの設定は足すだけで、組み込みの既定を消す経路を持たない。保存の形と op から `$defaults` の入れ外しを無くす (§1、§2、§7)
10. `$defaults` は画面に一切出さない (入れ外しの操作、ユーザの側の `$defaults` の状態、今の結果の文、ユーザの設定の中の `$defaults` の項目のどれも出さない)。デフォルト設定は組み込みが効く時だけ出す (§1、§6)。原文の要点:「`--settings` では完全上書きはそもそも出来ないんだよね？なら出す必要性自体ゼロ」 (kawaz 2026-11-23)
11. settings のファイルには項目のあるセクションだけを書く (§4)
12. btw の fork にも同じ settings を渡す (§8)
13. 編集中の textarea の下に「保存」「やめる」のボタンを出す。PC でも出す (端末で出し分けない)。⌘Enter / Ctrl+Enter と Esc はそのまま残す (§6)。原文の要点:「C6 確かに必要ですね。PC の場合も別に出して良いね」
14. プロジェクトのキーは今の決まりのまま (§3)。remote を書き換えるとキーが変わり別のプロジェクトの設定に当たりうることは確かめた上で保つ。原文の要点:「remote があればそこから取って、無ければパスから取るで良い」
15. 危険ゾーンの autoMode の編集は常に広げず、操作の行 1 つ (題・説明・開閉のボタン) に収め、開いた時だけ同じ枠の中に中身を出す (§6)。原文の要点:「場所を取りすぎる。上に並ぶ操作と同じ形の枠 1 つに収める。ボタンは編集する、押すと閉じるに替わる」 (kawaz 2026-11-23)

## 裁定 (kawaz 2026-11-23)

16. 「autoMode の調整」を開くと 4 つのセクションが畳まれて並ぶ。見出しの括弧の数はこのプロジェクトに足した項目の件数で、ユーザ設定・デフォルト設定は数えない。開くとプロジェクトの項目・[＋]・`ユーザ設定 (<セクション名>)`・`デフォルト設定 (<セクション名>)` が並び、2 つの親は開閉でき見るだけ。親の見出しにセクション名を付けるのは、数が多い時にどのセクションを見ているか分からなくならないため。開閉は `<details>` で、状態は覚えない (§6)
17. 設定 1 つごとに翻訳のタブの組を付ける (プロジェクト・ユーザ設定・デフォルト設定の全部)。TL の吹き出しの翻訳タブと同じ部品・同じ既定の判定を使い、autoMode 用の別の判定・部品を作らない (§6)
18. 「autoMode の調整」の行は題と枠を危険ゾーンの赤にする (終了の行と同じ `status-actions-danger`)。開いた時の頭の 2 行 (プロジェクトのキーと注釈) は 4 つのセクションの下に移す。読み込み中とエラーの表示はセクションの上のまま (§6)。原文の要点:「Status タブの autoMode 調整が危険ゾーンにあるのに色が普通。タイトルと枠は赤では?」「編集押した後の 2 行のリポと説明行邪魔。あっても良いが 4 つの fold の下に移動」

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| プロジェクトの `.claude/settings.local.json` に `autoMode` を書く | Claude Code が無視する (Context)。リポ内ファイルのため、仮に読まれてもリポやエージェントがルールを注入できてしまう |
| daemon が user settings (`<config dir>/settings.json`) にプロジェクト項目を追記する | 全プロジェクトのセッションへ影響する。user settings はユーザや Claude Code (`/permissions`、`/auto-mode-setup`) が更新するファイルであり競合する |
| キーを cwd 単位にする | 同一リポの別 workspace・worktree・リポ外の worker workspace で共有できない (裁定 2) |
| settings を JSON 文字列のまま起動引数に渡す | 裁定 7 (`ps` / `pstree` の視認性低下、エスケープ問題) |
| 保存時にキー単位の 1 ファイルを毎回上書きする | 稼働中セッションが再読み込みした場合に再起動前に内容が変わりうる (未検証)。手動編集した `project-auto-mode.json` も次保存まで反映されない。内容ハッシュ名で起動時生成すれば両方回避できる |
| 起動コマンドが cwd から直接項目を読んで settings を組み立てる | 保存先と形式の知識が各起動コマンドに分散し、webui の編集値と起動値を daemon が一致させられない |
| セクションごとに「`$defaults` を入れる」チェックボックスを設ける | プロジェクト側で外せるのはユーザ未記述リストの組み込み既定のみで、非安全側にしか働かない。画面に出すと層の連結規則をユーザに理解させる負荷も生じる (裁定 9、10) |
| 項目無しセクションも `["$defaults"]` で出力する | 未設定のプロジェクトでも、ユーザが `$defaults` 無しで外した組み込み既定を復活させてしまう (裁定 11) |
| `$defaults` をプロジェクト項目として入力可能にする | §2 の Design rationale。daemon が自動付与するため意味が無く、非表示方針 (裁定 10) とも矛盾する |
| autoMode 項目専用の翻訳トリガ判定を作る | TL と同じ部品・判定を共有する (裁定 17)。可視範囲判定が効くため折りたたんだ項目は開くまで翻訳されない |
| `claude auto-mode config` の実効結果を 1 リストにまとめて表示する | 各項目の出所 (層) が分からず、プロジェクト項目と見比べられない |
| 削除ボタンを置く | 裁定 5 (空文字保存で削除) |

## Consequences

- **protocol**: `LaunchCommandInputSchema` と `BtwCommandInputSchema` の `settings`、`ProjectAutoModeFileSchema`、op `project_auto_mode_read` / `project_auto_mode_write` / `auto_mode_defaults_read`、`ev:"project_auto_mode"`、ErrorCode `project_auto_mode_unreadable` / `auto_mode_defaults_unavailable`、`Paths.projectAutoMode` / `Paths.launchSettingsDir`
- **daemon**: settings ファイル生成とログ件数記録 (`launchSession`、`resumeLaunch` の停止前)、`project-auto-mode.json` 読み書き、`claude auto-mode defaults` 子プロセス実行とバージョンキーのメモリキャッシュ、セッション config dir の `settings.json` 読み込み
- **組み込み起動コマンド**: `settings` → `--settings <path>`。[launch-command](../design/launch-command.md) に入力表・写像・カスタムコマンドのマージ責務 (§5) を追加
- **webui**: 危険ゾーンの autoMode 行と展開時の 4 折りたたみセクション (クリック編集 textarea・⌘Enter・`[＋]`・ユーザ/デフォルト設定の閲覧・項目ごとの翻訳タブ・注釈)。翻訳可用性は TL と共通の `useTranslationAvailability`
- デフォルト設定の `soft_deny` (72 件) を開くと、可視範囲および近傍 (DR-0049 の判定範囲) の英語項目の翻訳が一斉に走る (同時 4 本上限、DR-0049 §5)。隔離 daemon + モック翻訳サーバでの実測 (幅 1280 × 高さ 900): 展開直後 2 秒で 31 件、さらに 2000px スクロールして合計 65 件
- カスタム起動コマンド利用者は、設定ありプロジェクトを起動する前に `settings` field への対応が必要 (未対応だと非零終了)
- daemon が PATH 上の `claude` を実行する口 (`auto-mode defaults` と `--version`、読み取り専用) が 1 つ増える
- ユーザが `$defaults` 無しでリストを記述している場合、プロジェクトが同セクションへ項目を追加すると組み込み既定が有効に戻る (§1 のエッジケース)。画面ではデフォルト設定セクションが表示されることで確認できる
- `project-auto-mode.json` のセクションは項目配列のみ受理し、`{ "entries": [...] }` や `defaults` を含む形式は `project_auto_mode_unreadable` で拒否する (旧形式の互換分岐は持たない)
- [DR-0028](./DR-0028-session-kill.md) Consequences の「起動時の `--settings` は再起動で起動コマンドの既定になる」という記述のうち、プロジェクトの `autoMode` 分は再起動でも引き継がれるようになる

## 関連

- [DR-0018](./DR-0018-session-launcher.md) — 起動コマンドと起動入力
- [DR-0028](./DR-0028-session-kill.md) — 再起動と危険ゾーン
- [DR-0040](./DR-0040-permit-request-tool.md) §12 — webui 操作で daemon が設定を書く前例 (`project_permissions`)
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §10 — SESSIONS の owner/repo ツリー
- [DR-0057](./DR-0057-webui-userscript.md) — ユーザ記述設定を daemon が検証して config dir に保存する前例
- [DR-0060](./DR-0060-btw-mode.md) — btw の fork (本体権限の継承)
- [launch-command](../design/launch-command.md) — 起動コマンド契約
