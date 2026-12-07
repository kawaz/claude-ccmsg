# `permissions.allow` の Read / Write / Edit パス表記の照合仕様（実測）

- Date: 2026-11-18
- 対象: Claude Code 2.1.327（主）。主要 6 配置は 2.1.325・2.1.326 でも同一結果
- 動機: ccmsg の permit はプロジェクトの `.claude/settings.local.json` の `permissions.allow` へ rule を追加する（[DR-0040](../decisions/DR-0040-permit-request-tool.md) §12）。現行方針「Edit / Read / Write のパスは `/` 1 つ始まりの絶対パス（`/<home>/...` 等）で書き、`~/` は効かないため拒否する」（`skills/ccmsg/SKILL.md`、`packages/protocol/src/permit-request.ts` の `isTildeFileRule`）の正否を検証し、確実に効く rule 生成手順の根拠とする
- 方法: 一時ディレクトリに試験用 HOME・config dir・プロジェクトを配置し、`env -i` で `PATH` / `TERM` / `HOME` / `TMPDIR` / `CLAUDE_CONFIG_DIR`、127.0.0.1 の Messages API モック向け `ANTHROPIC_BASE_URL`、ダミー `ANTHROPIC_API_KEY` のみを渡して `claude -p --permission-mode default --output-format json` を起動した。モックは初回 user message の probe に応じて所定の `tool_use`（Edit / Write / Read と対象パス）を返し、`tool_result` 受信後に text で終了する。1 実行ごとに対象ファイルを初期化し、`settings.local.json`（または user `settings.json`）の `permissions.allow` に rule を配置して判定した。判定は (1) 出力 JSON の `permission_denials` 有無、(2) `tool_result` が `Claude requested permissions to ...` の拒否か、(3) 対象ファイル更新有無の 3 点で照合し、事前に rule なしで拒否されることを全配置で確認した
- 表記: `<home>` は試験用 HOME（`/private/var/folders/...`）、`<vhome>` は同一場所の `/var/folders/...`（macOS の `/var` → `/private/var`）、`<project>` は `<home>/work/proj`（`claude` 起動ディレクトリ、git 外）、`<outside>`・`<outside2>` は HOME 外ディレクトリ、`<base>` は `<home>` と `<outside>` の親、`<config>` は `CLAUDE_CONFIG_DIR`

## 判明した事実

### パス表記

- **`/` 1 つ始まりの絶対パス（`Edit(/path/to/file)` 形式）は絶対パスとして一致しない**。プロジェクト内・HOME 内・HOME 外の 3 箇所 × `settings.local.json`・user `settings.json` の 2 箇所すべてで拒否された。先頭 `/` 1 つは settings 配置先を基点とした相対パスとして解釈される
- **`//` 始まりの絶対パスは一致する**（3 箇所 × 2 settings すべて）
- **`~/` 始まりのパスは一致する**（HOME 内 2 箇所 × 2 settings すべて）。`~` は起動時 `HOME` へ展開される
- `src/a.txt` および `./src/a.txt` はカレントディレクトリ（起動ディレクトリ）基準の相対パスであり、user settings に置いても一致する
- `/src/a.txt` は `settings.local.json` ではプロジェクトルート（`.claude/` ではない）を基点として一致した。user settings では `CLAUDE_CONFIG_DIR` を基点とする（`<config>/zz/g.txt` に一致、`<home>/.claude/zz/g.txt` やプロジェクトファイルには不一致）
- rule 内の `..` は正規化されない（`//<home>/work/../other/b.txt`、`../../other/b.txt`、`~/../...`、`/../...` はすべて不一致）。一方 tool 入力側の `..` は正規化後に照合される（入力 `<project>/../../other/b.txt` に `//<home>/other/b.txt` が一致）
- 空白・日本語を含むパスはエスケープなしで一致する。`\ ` エスケープでも一致する
- 大文字小文字が異なる rule も一致した（macOS の case-insensitive APFS 上、双方向）
- ファイルパス末尾に `/` を付けた rule は不一致。ディレクトリパスは末尾 `/` 有無にかかわらず配下ファイルに一致する（gitignore 仕様どおり）

### rule 種別と tool の関係

- **`Write(...)` rule は何にも一致しない**。Write / Edit とも、新規ファイルに対しても無効（公式 docs 記載どおり）
- **`Edit(...)` rule は Edit と Write の双方に一致し、Read も許可する**
- `Read(...)` rule は Read のみに一致し、Edit は許可しない

### symlink

- **ユーザ作成の symlink を経由するパスは、記述パスと実体パスの両方の rule が必要**。tool 入力が symlink 側パスの場合、symlink 側 rule のみでも実体側 rule のみでも拒否され、両方置いた場合のみ一致する。相対 symlink・絶対 symlink・HOME 外向け symlink・dotfiles 型（`~/.cfgl -> ~/dots/config`）・多段 symlink（`chain -> link -> real`）の 5 形式すべてで同一。Read も同様
- tool 入力が実体側パスの場合は実体側 rule のみで一致し、symlink 側 rule では一致しない
- **macOS の `/var` → `/private/var` のみ片方で足りるケースがある**。rule を `/var` 表記（`//<vhome>/...`）で書くと `/var`・`/private/var` 双方の入力に一致した。逆に rule を `/private/var` 表記で書くと `/var` 入力には不一致。ユーザ作成 symlink では rule 側が実体へ解決されないため `/var` は特別扱いされている（機序は未特定、OS symlink は `/var` のみ確認）
- パス自体が symlink ファイル（`flink.txt -> real/c.txt`）への Edit は rule に関係なく tool 側が `Refusing to write ...` で拒否する（公式 docs 記載どおり）
- 未存在ファイルでも同様。`<home>/link/new.txt` を Write 作成する際、`//<home>/link/new.txt` 単体でも `//<home>/real/new.txt` 単体でも拒否され、両方で一致する

### 判定元の記録

- transcript の `tool_result` 行に `permissionDecision` が記録される。rule 許可時は `{"decision":"accept","source":"user_permanent","reasonType":"rule","ruleSource":"localSettings"}`、`--allowedTools` 許可時は `source:"config"`, `ruleSource:"cliArg"`、rule 不在の拒否時は `{"decision":"reject","source":"config","reasonCode":"workingDir"}` および `toolDenialKind:"user-rejected"`。auto mode classifier 判定時の値は未確認

## 実用的な示唆

### 単一ファイル絶対パスから追加 rule を生成する手順

入力: 単一ファイルを指す絶対パス `p`（既存または未存在）と許可操作（読 / 書）。

1. rule 種別を決定する。書き込み（Edit / Write）は `Edit`、読み取りは `Read`。`Write(...)` は無効のため使用しない（`Edit` は Read も許可する）
2. `p` そのままから `Edit(/` + `p` + `)` を作る（`//` 始まり絶対パス）
3. `p` の realpath を求める。未存在ファイルは実在する最も深い親まで解決し残余パスを文字列結合する（Python `os.path.realpath` の非 strict 動作）。その結果から `Edit(/` + realpath + `)` を作る
4. 2 と 3 が同一なら 1 本、異なれば 2 本を追加する

本手順で生成した rule を以下全配置で照合し、**104 / 104** 全件一致を確認した:

- 配置先: `settings.local.json`、user `settings.json` の 2 箇所
- 既存ファイル 14 配置 × Edit / Write / Read の 3 tool: プロジェクト内、HOME 内、HOME 外、`/var` 表記、相対 symlink 経由、実体、絶対 symlink 経由、HOME 外向け symlink 経由、dotfiles 型 symlink 経由、多段 symlink 経由、`/var` 表記かつ symlink 経由、`..` 含む入力、空白・日本語、大文字小文字違い
- 未存在ファイル 10 配置 × Write: HOME 内、HOME 外、symlink ディレクトリ配下、`/var` 表記、`/var` 表記かつ symlink 配下、未存在親ディレクトリ配下、symlink 配下の未存在親ディレクトリ配下、dotfiles 型 symlink 配下、プロジェクト内、HOME 外向け symlink 配下

realpath 側が必要な場面と記述パス側が必要な場面の双方があるため（symlink 入力は両方必要、実体入力は realpath のみ、`/var` 入力は記述パスのみ）、常に両方追加すれば場合分け不要になる。

### 外部から制御できない要素

- 入力に `..` を含む場合、記述パス側 rule（`..` を含む）は一致せず realpath 側のみ効く（無害だが冗長な 1 本となる）
- 大文字小文字違いの扱いはファイルシステム依存（case-sensitive FS では未検証）。また realpath 実装により実体の大文字小文字へ正規化するもの（Node `fs.realpathSync.native` 等）としないもの（Python `os.path.realpath`）がある
- rule 追加後に symlink 先が張り替えられた場合、追加済み realpath rule は外れる
- 未存在ファイルの親が後から symlink として作成された場合、追加済み realpath rule は外れる

### 現行 ccmsg 方針との差異

- 「`/` 1 つ始まりの絶対パスで書く」は誤り。settings 配置先基点の相対パスとして読まれるため一致しない。絶対パスは `//` 始まり（`//path/to/file`）で書く必要がある
- 「`~/` は `permissions.allow` で効かない」は誤り。`~/` 自体は一致する。ただし `~/.config` のように symlink を通るパスでは `~/` 単体では一致せず実体側表記も必要（`~/.config` が dotfiles への symlink である環境で `~/.config/...` 単体が効かない現象と整合する。過去観測の真因がこれだったかは未確認）
- `Write(...)` rule を受理しても実際には効かない

## 検証の詳細

結果列の定義: 許可 = `permission_denials` に該当 tool がなくファイル更新（Read は内容返却）完了。拒否 = `permission_denials` に該当 tool があり `tool_result` が `Claude requested permissions to ...`。

working directory 外の既存ファイルへの Edit / Write は事前 Read がないと permission 判定前に `File has not been read yet` で拒否されるため、Edit / Write ケースでは `--allowedTools=Read` を付与して Read → Edit / Write の 2 手で検証した。本 CLI オプションが Edit 判定へ影響しないことは rule なし基準（「なし」行）が全件拒否になることで確認した。

### 1. 表記別の一致結果（Edit tool、入力は `/private/var` 表記の実パス）

| rule | 対象 | `settings.local.json` | user `settings.json` |
|---|---|---|---|
| なし | `<project>/src/a.txt` | 拒否 | 拒否 |
| なし | `<home>/other/b.txt` | 拒否 | 拒否 |
| なし | `<outside>/d.txt` | 拒否 | 拒否 |
| `Edit(<project>/src/a.txt)`（`/` 1 つ） | `<project>/src/a.txt` | 拒否 | 拒否 |
| `Edit(<home>/other/b.txt)`（`/` 1 つ） | `<home>/other/b.txt` | 拒否 | 拒否 |
| `Edit(<outside>/d.txt)`（`/` 1 つ） | `<outside>/d.txt` | 拒否 | 拒否 |
| `Edit(/<project>/src/a.txt)`（`//`） | `<project>/src/a.txt` | 許可 | 許可 |
| `Edit(/<home>/other/b.txt)`（`//`） | `<home>/other/b.txt` | 許可 | 許可 |
| `Edit(/<outside>/d.txt)`（`//`） | `<outside>/d.txt` | 許可 | 許可 |
| `Edit(~/work/proj/src/a.txt)` | `<project>/src/a.txt` | 許可 | 許可 |
| `Edit(~/other/b.txt)` | `<home>/other/b.txt` | 許可 | 許可 |
| `Edit(src/a.txt)` | `<project>/src/a.txt` | 許可 | 許可 |
| `Edit(./src/a.txt)` | `<project>/src/a.txt` | 許可 | 許可 |
| `Edit(/src/a.txt)` | `<project>/src/a.txt` | 許可 | 拒否 |
| `Edit(/work/proj/src/a.txt)`（HOME 基点の想定） | `<project>/src/a.txt` | 拒否 | 拒否 |
| `Edit(/zz/g.txt)` | `<config>/zz/g.txt` | 未試行 | 許可 |
| `Edit(/zz/g.txt)` | `<home>/.claude/zz/g.txt` | 未試行 | 拒否 |
| `Edit(/<config>/zz/g.txt)`（`//`） | `<config>/zz/g.txt` | 未試行 | 許可 |

`settings.local.json` の `/path` 基点は `/src/a.txt` が `<project>/src/a.txt` に一致したことから `.claude/` ではなくルート側である。プロジェクトルートか primary working directory かは本配置で一致しているため未切り分け。

2.1.325・2.1.326 での同配置（`settings.local.json`、対象 `<home>/other/b.txt`）: なし → 拒否、`/` 1 つ → 拒否、`//` → 許可、`~/` → 許可、symlink 側単体（入力 symlink 側）→ 拒否、`/var` 表記 rule（入力 `/private/var`）→ 許可。2.1.327 と完全一致。

### 2. Read / Write / Edit の関係（`settings.local.json`、対象は HOME 内・プロジェクト外）

| rule | tool | 結果 |
|---|---|---|
| なし | Read | 拒否 |
| `Read(//<home>/other/b.txt)` | Read | 許可 |
| `Read(~/other/b.txt)` | Read | 許可 |
| `Edit(//<home>/other/b.txt)` | Read | 許可 |
| `Write(//<home>/other/b.txt)` | Read | 拒否 |
| なし | Write（既存） | 拒否 |
| `Edit(//<home>/other/b.txt)` | Write（既存） | 許可 |
| `Write(//<home>/other/b.txt)` | Write（既存） | 拒否 |
| `Write(//<home>/other/b.txt)` | Edit | 拒否 |
| `Read(//<home>/other/b.txt)` | Edit | 拒否 |
| `Read(~/other/b.txt)` | Edit | 拒否 |
| `Write(//<project>/src/a.txt)` | Write（プロジェクト内） | 拒否 |
| `Write(src/a.txt)` | Edit（プロジェクト内） | 拒否 |
| `Write(//<home>/other/new.txt)` | Write（未存在） | 拒否 |
| `Edit(//<home>/other/new.txt)` | Write（未存在） | 許可 |

プロジェクト内ファイルの Read は working directory 内のため rule なしで許可される。

### 3. symlink（`settings.local.json`）

`<home>/link -> real`（相対 symlink）、対象 `<home>/real/c.txt`。

| tool | 入力 | rule | 結果 |
|---|---|---|---|
| Edit | `link/c.txt` | なし | 拒否 |
| Edit | `link/c.txt` | `//<home>/link/c.txt` のみ | 拒否 |
| Edit | `link/c.txt` | `//<home>/real/c.txt` のみ | 拒否 |
| Edit | `link/c.txt` | `~/link/c.txt` のみ | 拒否 |
| Edit | `link/c.txt` | `~/real/c.txt` のみ | 拒否 |
| Edit | `link/c.txt` | `//<home>/link/c.txt` と `//<home>/real/c.txt` | 許可 |
| Edit | `real/c.txt` | なし | 拒否 |
| Edit | `real/c.txt` | `//<home>/link/c.txt` のみ | 拒否 |
| Edit | `real/c.txt` | `//<home>/real/c.txt` のみ | 許可 |
| Edit | `real/c.txt` | `~/link/c.txt` のみ | 拒否 |
| Edit | `real/c.txt` | `~/real/c.txt` のみ | 許可 |
| Edit | `real/c.txt` | 両方 | 許可 |
| Read | `link/c.txt` | なし / link のみ / real のみ（`//` と `~/` の 4 通り） | すべて拒否 |
| Read | `real/c.txt` | link のみ（`//`、`~/`） | 拒否 |
| Read | `real/c.txt` | real のみ（`//`、`~/`） | 許可 |

他形式の symlink（Edit、片側のみの rule）:

| symlink の形式 | 入力 | rule | 結果 |
|---|---|---|---|
| 絶対 `alink -> <home>/real` | `alink/c.txt` | `//<home>/alink/c.txt` のみ | 拒否 |
| 同上 | `alink/c.txt` | `//<home>/real/c.txt` のみ | 拒否 |
| 同上 | `real/c.txt` | `//<home>/alink/c.txt` のみ | 拒否 |
| HOME 外向け `dlink -> <outside2>` | `dlink/g.txt` | `//<home>/dlink/g.txt` のみ | 拒否 |
| 同上 | `dlink/g.txt` | `//<outside2>/g.txt` のみ | 拒否 |
| 同上 | `dlink/g.txt` | `~/dlink/g.txt` のみ | 拒否 |
| dotfiles 型 `.cfgl -> <home>/dots/config` | `.cfgl/app/x.toml` | `~/.cfgl/app/x.toml` のみ | 拒否 |
| 同上 | `.cfgl/app/x.toml` | `~/dots/config/app/x.toml` のみ | 拒否 |
| 多段 `chain -> link -> real` | `chain/c.txt` | `//<home>/chain/c.txt` のみ | 拒否 |
| 同上 | `chain/c.txt` | `//<home>/real/c.txt` のみ | 拒否 |
| ファイル symlink `flink.txt -> real/c.txt` | `flink.txt` | `//<home>/flink.txt` または `//<home>/real/c.txt` | 拒否（`Refusing to write ...`） |
| 絶対 `alink`（Read） | `alink/c.txt` | `Read` の alink のみ / real のみ | 両方拒否 |

両表記を配置した場合は全形式で許可（下の §8 の表）。

macOS の `/var` → `/private/var`:

| tool | 入力 | rule | 結果 |
|---|---|---|---|
| Edit | `<home>/other/b.txt` | `//<home>/other/b.txt` | 許可 |
| Edit | `<home>/other/b.txt` | `//<vhome>/other/b.txt` | 許可 |
| Edit | `<vhome>/other/b.txt` | `//<home>/other/b.txt` | 拒否 |
| Edit | `<vhome>/other/b.txt` | `//<vhome>/other/b.txt` | 許可 |
| Read | 上記 4 通り | 同上 | Edit と同一（許可 / 許可 / 拒否 / 許可） |
| Write（未存在） | `<home>/other/new.txt` | `//<vhome>/other/new.txt` | 許可 |
| Write（未存在） | `<vhome>/other/new.txt` | `//<home>/other/new.txt` | 拒否 |

### 4. glob（参考。permit は glob 非対応のため最小確認のみ）

| rule | 入力 | 結果 |
|---|---|---|
| `Edit(//<home>/other/**)`、`/*`、`/*.txt` | `<home>/other/b.txt` | 許可 |
| `Edit(~/other/*.txt)`、`~/other/**`、`~/**` | `<home>/other/b.txt` | 許可 |
| `Edit(//<outside>/**)`、`Edit(//<base>/**)` | `<outside>/d.txt` | 許可 |
| `Edit(//<home>/link/**)`、`//<home>/real/**`、`~/link/**`、`~/real/**`（いずれか 1 本） | `<home>/link/c.txt` | 拒否 |
| `Edit(~/**)`（link と real 両方を包含） | `<home>/link/c.txt` | 許可 |
| `Edit(//<home>/link/**)` | `<home>/real/c.txt` | 拒否 |
| `Edit(//<home>/real/**)` | `<home>/real/c.txt` | 許可 |
| `Edit(//<vhome>/other/**)` | `<home>/other/b.txt` と `<vhome>/other/b.txt` | 両方許可 |
| `Edit(//<home>/other/**)` | `<vhome>/other/b.txt` | 拒否 |

### 5. 未存在ファイル（Write、`settings.local.json`）

| rule | 入力 | 結果 |
|---|---|---|
| なし | `<home>/other/new.txt` | 拒否 |
| `Edit(//<home>/other/new.txt)` | 同上 | 許可 |
| `Edit(<home>/other/new.txt)`（`/` 1 つ） | 同上 | 拒否 |
| `Edit(~/other/new.txt)` | 同上 | 許可 |
| `Edit(//<outside>/new.txt)` | `<outside>/new.txt` | 許可 |
| `Edit(//<home>/other/sub/new.txt)`（親も未存在） | `<home>/other/sub/new.txt` | 許可 |
| `Edit(src/new.txt)` | `<project>/src/new.txt` | 許可 |
| `Edit(//<home>/link/new.txt)` のみ | `<home>/link/new.txt` | 拒否 |
| `Edit(//<home>/real/new.txt)` のみ | `<home>/link/new.txt` | 拒否 |
| 両方 | `<home>/link/new.txt` | 許可（§8 の表） |
| `Edit(//<home>/real/new.txt)` | `<home>/real/new.txt` | 許可 |
| `Edit(//<home>/link/new.txt)` | `<home>/real/new.txt` | 拒否 |
| （参考）`Edit(//<home>/other/**)`、`Edit(~/other/*.txt)` | `<home>/other/new.txt`、`<home>/other/sub/new.txt` | 許可 |

### 6. 大文字小文字、末尾 `/`、`..`、空白・日本語（Edit、`settings.local.json`）

対象は `<home>/Upper/F.txt`、`<home>/other/b.txt`、`<home>/sp ace/日本語/e.txt`。

| rule | 入力 | 結果 |
|---|---|---|
| `//<home>/upper/f.txt` | `<home>/Upper/F.txt` | 許可 |
| `//<home>/Upper/F.txt` | `<home>/upper/f.txt` | 許可 |
| `//<home>/upper/f.txt` | `<home>/upper/f.txt` | 許可 |
| `//<home>/other/` | `<home>/other/b.txt` | 許可 |
| `//<home>/other` | `<home>/other/b.txt` | 許可 |
| `//<home>/other/b.txt/` | `<home>/other/b.txt` | 拒否 |
| `//<home>/work/../other/b.txt` | `<home>/other/b.txt` | 拒否 |
| `//<home>/other/b.txt` | `<project>/../../other/b.txt` | 許可 |
| `../../other/b.txt`、`./../../other/b.txt` | `<home>/other/b.txt` | 拒否 |
| `/../../other/b.txt` | `<home>/other/b.txt` | 拒否 |
| `~/../<outside の名前>/d.txt` | `<outside>/d.txt` | 拒否 |
| `~/work/proj/../../other/b.txt` | `<home>/other/b.txt` | 拒否 |
| `/../src/a.txt`、`/.claude/../src/a.txt` | `<project>/src/a.txt` | 拒否 |
| `//<home>/sp ace/日本語/e.txt` | 同一パス | 許可 |
| `~/sp ace/日本語/e.txt` | 同一パス | 許可 |
| `//<home>/sp\ ace/日本語/e.txt` | 同一パス | 許可 |
| （参考）`//<home>/sp ace/**`、`~/sp*/日本語/*.txt` | 同一パス | 許可 |

非正規化入力に関する補足: ファイルパス末尾 `/` は一致せず、rule 内の `..` も一致しない（入力側の `..` は正規化される）。文字列のみの `..` 畳み込みは symlink を挟まない限り realpath と一致するが、symlink の後ろに `..` がある場合は異なる場所を指し得る（`link/../x` は realpath では `link` 実体の親基点で解決される。POSIX 一般仕様であり本実験では未計測）ため、文字列正規化は realpath の代替にならない。

### 8. 生成手順の照合（rule = 記述パスの `//` と realpath の `//`）

| 配置先 | パス配置 | tool | rule 本数 | 結果 |
|---|---|---|---|---|
| 両方 | `<project>/src/a.txt` | Edit / Write / Read | 1 | 許可（Read は rule なしでも許可） |
| 両方 | `<home>/other/b.txt` | Edit / Write / Read | 1 | 許可 |
| 両方 | `<outside>/d.txt` | Edit / Write / Read | 1 | 許可 |
| 両方 | `<vhome>/other/b.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/link/c.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/real/c.txt` | Edit / Write / Read | 1 | 許可 |
| 両方 | `<home>/alink/c.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/dlink/g.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/.cfgl/app/x.toml` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/chain/c.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<vhome>/link/c.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<project>/../../other/b.txt` | Edit / Write / Read | 2 | 許可 |
| 両方 | `<home>/sp ace/日本語/e.txt` | Edit / Write / Read | 1 | 許可 |
| 両方 | `<home>/upper/f.txt`（実体は `Upper/F.txt`） | Edit / Write / Read | 1 | 許可 |
| 両方 | `<home>/other/new.txt`（未存在） | Write | 1 | 許可 |
| 両方 | `<outside>/new.txt`（未存在） | Write | 1 | 許可 |
| 両方 | `<home>/link/new.txt`（未存在） | Write | 2 | 許可 |
| 両方 | `<vhome>/other/new.txt`（未存在） | Write | 2 | 許可 |
| 両方 | `<vhome>/link/new.txt`（未存在） | Write | 2 | 許可 |
| 両方 | `<home>/other/sub/new.txt`（親も未存在） | Write | 1 | 許可 |
| 両方 | `<home>/link/sub/new.txt`（symlink 配下、親も未存在） | Write | 2 | 許可 |
| 両方 | `<home>/.cfgl/app/new.toml`（未存在） | Write | 2 | 許可 |
| 両方 | `<project>/src/new.txt`（未存在） | Write | 1 | 許可 |
| 両方 | `<home>/dlink/new.txt`（未存在） | Write | 2 | 許可 |

Edit / Write には `Edit(...)`、Read には `Read(...)` を生成。合計 (14 × 3 + 10) × 2 = 104 件すべて許可され、Edit / Write はファイル更新を確認した。

### 公式 docs の記述

出典: https://code.claude.com/docs/en/permissions（2026-11-18 取得）の「Read and Edit」節。引用中のユーザホームディレクトリ例は `<HOME>` と表記した（二重スラッシュ絶対パス表記は `/<HOME>/...` となる）。

> `Edit` rules apply to all built-in tools that edit files.

> Claude Code checks file permissions against `Edit(path)` and `Read(path)` rules. It accepts a rule with a path other than `*` for one of the tools below but doesn't match a read, search, or edit against it. ... **`Write`, `NotebookEdit`, or legacy `MultiEdit`**: use `Edit(docs/**)` in place of `Write(docs/**)`.

> | `//path` | Absolute path from filesystem root | `Read(/<HOME>/secrets/**)` | `<HOME>/secrets/**` |
> | `~/path` | Path from home directory | `Read(~/Documents/*.pdf)` | `<HOME>/Documents/*.pdf` |
> | `/path` | Path relative to the settings source | `Edit(/src/**/*.ts)` | `<primary working directory>/src/**/*.ts` in project settings |
> | `path` or `./path` | Path relative to current directory | `Read(*.env)` | `<cwd>/*.env` |
>
> A pattern like `<HOME>/file` isn't an absolute path. The single leading slash anchors at the settings source, not the filesystem root. Use `/<HOME>/file` for absolute paths.

> | Local settings at `.claude/settings.local.json` | `<primary working directory>/path` |
> | User settings at `~/.claude/settings.json` | `~/.claude/path` |

> **Allow rules**: apply only when both the requested path and the file it resolves to match. A read through a symlink inside an allowed directory that points outside it doesn't match the rule.
>
> On macOS and Linux, a deny or ask rule written through a symlinked directory with a `//`, `~/`, or `/` pattern also applies at the directory's real location. For example, on macOS, where `/etc` resolves to `/private/etc`, `Read(//etc/**)` blocks `/private/etc/hosts` too.

> If the path Claude asks to edit or write is itself a symlink, the Edit and Write tools refuse the write and direct Claude to the link's target.

docs と実測の差異・docs 未記載事項:

- user settings の `/path` 基点は、`CLAUDE_CONFIG_DIR` 設定時は `~/.claude` ではなく `CLAUDE_CONFIG_DIR` だった（docs 表は `~/.claude/path`）
- docs が「symlink 越しに書いた rule が実体にも効く」と記すのは deny / ask のみだが、`/var` 表記の allow rule も `/private/var` 入力に一致した。ユーザ作成 symlink では allow は実体入力に一致しなかった（deny は範囲外で未試行）
- `Edit` allow rule が Read も許可する点は docs の allow 側には明記されていない（deny 側で「`Read` deny は Edit / Write も止める」との記述のみ）
- 大文字小文字非区別の照合は docs に記載がない

### 未検証

- auto mode で `/` 1 つの rule が効いて見えた場合の判定元（`permissionDecision.source` が classifier か）。本実験では auto mode 未使用
- `settings.local.json` の `/path` 基点がプロジェクトルートか起動ディレクトリか（同一配置のみ検証）、git repo・worktree 内での基点
- case-sensitive ファイルシステム、Linux、Windows
- 対話セッションでの照合（全件 `-p` で検証）
- `/tmp` → `/private/tmp`、`/etc` → `/private/etc`（試験領域外のため未試行、`/var` と同扱いか未確認）
- deny / ask rule（範囲外）
- 過去（2026-11-08）に「`~/` は効かない」と観測した際の具体配置と原因
