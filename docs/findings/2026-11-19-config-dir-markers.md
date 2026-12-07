# HOME 直下の `.claude*` から config dir を中身で判別する基準 (実測)

- Date: 2026-11-19
- 対象: Claude Code 2.1.328 (一時 HOME での観測)。開発機 HOME の非 config dir は 2.1.273〜2.1.296 が生成したもの (中の `.claude.json` の `firstStartVersion` より)
- 動機: daemon の `detectConfigDirs` (`packages/daemon/src/agents.ts`) は「名前が `.claude` で始まるディレクトリ」という条件だけで config dir とみなしており、config dir でないディレクトリも返していた ([issue](../issue/archive/2026-11-12-config-dir-detect-returns-non-config-dirs.md))。実測に基づき、config dir の判定基準を決める
- 方法:
  - 開発機 HOME 直下の `.claude*` すべてを `ls` / `stat` / `jq` で読み取り専用で調査 (書き換え・削除なし)
  - 一時 HOME (`mktemp -d`) で `env -i PATH=... HOME=<一時 HOME> CLAUDE_CONFIG_DIR=<一時 HOME>/.claude-<x>` を付けて以下を実行し、config dir に生成されるファイルを `find` で確認
    - `claude --version`
    - `claude agents --json`
    - `claude` の対話起動 (Python の `pty.spawn` で端末を付与し、`timeout 10` で終了。未ログインのため初期設定画面で停止し、入力や API 呼び出しは行っていない)

## 開発機 HOME の `.claude*`

| 名前 | 種類 | `sessions/` | `projects/` | `settings.json` | `.claude.json` | `backups/` | その他 |
|---|---|---|---|---|---|---|---|
| `~/.claude` | 通常のファイル (0 byte) | - | - | - | - | - | |
| `~/.claude-personal` | config dir | あり | あり | あり | あり | あり | `history.jsonl`、`plugins/` 等多数 |
| `~/.claude-emrd` | config dir | あり | あり | あり | あり | あり | 同上 |
| `~/.claude-bare` | config dir | あり | あり | あり | あり | あり | 同上 |
| `~/.claude.json` | ディレクトリ | なし | なし | なし | あり | あり | なし |
| `~/.claude.json.lock` | ディレクトリ | なし | なし | なし | あり | あり | なし |
| `~/.claude-personal.lock` | ディレクトリ | なし | なし | なし | あり | あり | なし |
| `~/.claude-emrd.lock.bak-<数字>` | ディレクトリ | なし | なし | なし | あり | あり | なし |
| `~/.claude-<面の名前>` (1 つ) | ディレクトリ | なし | なし | なし | あり | あり | なし |

- 非 config dir 5 件は中身がすべて同じ構造だった。`.claude.json` (343 byte。キーは `firstStartTime` / `firstStartVersion` / `machineID` / `migrationVersion` 等の初回起動記録のみ) と、`backups/.claude.json.backup.<数字>` 1 ファイルで構成される。ディレクトリと中身のタイムスタンプは同一秒で、以降の書き込みはない
- 最後の行は面の名前を持つディレクトリだが、中身は上記 5 件と同じ構造で、セッションが使用した形跡がない

## 一時 HOME で Claude Code が config dir に生成するファイル

| 実行コマンド | config dir に生成されたファイル・ディレクトリ |
|---|---|
| `claude --version` | なし (config dir 自体も作成しない) |
| `claude agents --json` | `.claude.json`、`backups/.claude.json.backup.<数字>` |
| `claude` の対話起動 (入力前) | `.claude.json`、`backups/`、`sessions/` (空)、`cache/changelog.md` |

- `claude agents --json` が生成する構成は、開発機の非 config dir と一致する
- 対話起動は入力前に `sessions/` を作成する。中の `<pid>.json` は終了時に削除されたが、`sessions/` 自体は残った
- `projects/` は transcript の格納先であり、この観測範囲 (入力前) では作成されなかった

## 結論

- config dir の判定基準は「`sessions/` または `projects/` がディレクトリとして存在する」とする
  - 実在する config dir 3 件は両方を持つ一方、非 config dir 5 件はどちらも持たない
  - 起動直後で入力前のセッションの config dir にも `sessions/` は存在するため、利用開始直後の config dir を取りこぼさない
  - daemon が config dir から読むのはこの 2 つ (`sessions/<pid>.json` の登録情報と、`projects/` の transcript) のみである。どちらも無いディレクトリを対象に含めても読む対象がない
- `.claude.json` と `backups/` は判定基準にしない: `CLAUDE_CONFIG_DIR` が指すディレクトリに Claude Code のコマンド実行だけで生成され、非 config dir もこれらを持つ
- `settings.json` は判定基準にしない: 使用中の config dir でもユーザ設定が無ければ作成されない (対話起動の入力前観測でも存在しなかった)
- 名前パターン (`.lock` / `.json` / `.bak-<数字>` 末尾) での除外は採らない: 上表の最終行のように、config dir と同じ命名でも中身が非 config dir のディレクトリが存在し、名前だけでは判別できない
- 非 config dir が作られた経緯 (何が `CLAUDE_CONFIG_DIR` をそこに向けたか) は不明。`claude agents --json` が同じ構成を生成することのみ確認した

## `detectConfigDirs` の利用箇所 (判定を絞っても影響がないかの確認)

- 登録情報の読み出し (`agents.ts`、`servedConfigDirs` 経由): `sessions/` を読む。`sessions/` の無いディレクトリには読む対象がない。探索は毎回行うため、後から `sessions/` が作成されたディレクトリは次回から拾われる
- transcript の探索 (`server.ts` の `homeConfigDirs` → `transcript.ts`、`session-status.ts` の `virtualConfigDirs`): `projects/` を読む
- 未接続セッションの `fs_list` / `fs_read` のルート解決 (`server.ts` の `fsVirtualOf` → `fs-access.ts` → `virtual-sessions.ts`): `projects/` から transcript を引いて cwd を取得する
- セッション検索 (`session-search.ts`): `projects/` を読む。選択肢は検出結果に限定されるため、非 config dir は選択肢から除外される
- セッションの終了・再起動 (`session-kill.ts`): 対象 config dir (`servedConfigDirs` 経由) の `sessions/` を読む
- CLI の `dump` (`packages/cli/src/index.ts`): `projects/` を読む
