# macOS の autofs 配下を HOME にした bun 子プロセスが遅い

## 判明した事実

- GitHub Actions の `ci (macos-latest)` で、`packages/cli/test/agents.test.ts` の describe「ccmsg agents (daemon の偽応答に対する出力)」の 3〜4 件が「this test timed out after 5000ms」（子プロセス終了コード 143）で失敗し続けた。本テスト追加（commit `302a796e`、2026-10-28）以降、macOS で全通過した run は `ci.yml` の 100 本中 6 本のみ。ubuntu では 70 run の最大が 172ms
- 原因: テストが子 CLI に `HOME=/home/someone` を渡していた。macOS の `/home` は autofs（`/etc/auto_master` の `/home auto_home`）である。bun は `XDG_CACHE_HOME` 未設定時に runtime transpiler cache を `$HOME/Library/Caches/bun/@t@/` へ配置しようとし、読み込む module（98 個）ごとに autofs 配下への書き込みを試みて待たされる。その結果 CLI 起動 1 回に 1.5〜2.7 秒かかり、CLI を 2 回起動するテストが 5 秒を超過していた
- 同じ run の `cli.test.ts` は同じ `runCli`（`packages/cli/test/run-cli.ts`）で同じ CLI を起動するが HOME を書き換えないため 40ms で完了する
- 5000ms のタイムアウト上限は失敗ラインを決めているだけであり、遅さの根本原因ではない
- 修正内容: 子プロセスに渡す HOME を、OS が特別扱いしない実在の一時ディレクトリ（`perTestTmpDir()`）へ変更した。daemon の偽応答行（`cwd` / `config_dir`）も同じ HOME から組み立てており、テストの検証対象は変えていない
- 修正版（v0.246.0、run 43023307090）の `ci (macos-latest)` は通過し、該当 4 件は 90 / 164 / 190 / 139ms に短縮された（修正前の通過 run では 1710〜3657ms）。GitHub の macOS runner でも偽 HOME が遅延原因だった
- 未確認: GitHub の macOS runner で `XDG_CACHE_HOME` が未設定であることと `/home` が autofs であることは runner 上で直接確認していない（HOME 変更による高速化からの推測）

## 実用的な示唆 / ベストプラクティス

- テストで子プロセスに偽 HOME を渡す際は、OS が特別扱いしない実在の一時ディレクトリを使う。`/home/...` や存在しないユーザホームパスは macOS で autofs 等の特殊処理の対象になり得る
- `XDG_CACHE_HOME` や `BUN_RUNTIME_TRANSPILER_CACHE_PATH` を子に渡して遅延だけ隠す回避策は採らない（偽 HOME が autofs 配下に残るため）
- 子プロセスへ渡さず文字列としてのみ使う HOME（`agentsTable(rows, HOME)` のような関数引数や期待値組み立て）は実在不要
- ローカルの `just test` が通過するのは `XDG_CACHE_HOME` が設定されているため。再現には `env -u XDG_CACHE_HOME` で実行する

## 検証の詳細

### `bun packages/cli/src/index.ts --help` の所要時間（macOS、bun 1.4.2）

| `XDG_CACHE_HOME` | `HOME` | その他 | 所要 |
|---|---|---|---|
| なし | `/home/someone` | | 1933ms（調査時は 1490〜2678ms） |
| なし | 実在する一時 dir | | 78ms（調査時は 55〜62ms） |
| なし | `/nonexistent-zz`（autofs 外、非存在） | | 59〜68ms |
| なし | `/home/someone` | `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` | 53〜61ms |
| あり | `/home/someone` | | 67ms |

### `agents.test.ts` の各テスト所要時間（`env -u XDG_CACHE_HOME ... bun test`、秒）

| テスト | 修正前 | 修正後 |
|---|---|---|
| 既定は daemon の応答をそのまま 1 行の JSON で出す | 1.58 | 0.063 |
| `--format text` は表を出す | 3.22 | 0.106 |
| daemon が断ったら stderr に出して exit 1 | 3.15 | 0.105 |
| `--format` の誤りや余計な引数は usage を出して exit 1 | 3.10 | 0.099 |
| 単体テスト 3 件 (`agentsTable`) | 0.001 未満 | 0.001 未満 |

ファイル全体の実行時間は 10.8〜11.1 秒から 0.41 秒へ短縮された。

### 他テストにおける偽 HOME の確認

- `packages/daemon/test/session-launch.test.ts` の `HOME: "/home"` は `buildLaunchEnv` に渡す文字列であり、子プロセスの env ではない
- `packages/cli/test/cli.test.ts`、`path-launcher.test.ts`、`packages/daemon/test/agents.test.ts`、`virtual-sessions.test.ts` はいずれも HOME に実在する一時 dir を渡している
- その他の `/home/...` は文字列用途のみ
