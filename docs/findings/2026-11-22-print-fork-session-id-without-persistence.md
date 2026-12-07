# 非永続 print fork (`--no-session-persistence`) への `--session-id` 指定可否 (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330
- 動機: [DR-0064](../decisions/archive/DR-0064-btw-through-launch-command.md) の U4。btw の fork を起動コマンドの print 起動へ移行する際、入力スキーマ検証 (`launchMakesSession` と `session_id` の有無一致) を維持したまま `fork_session` に `session_id` を渡せるかを確認する。具体的には `claude -p --resume <sid> --fork-session --session-id <新> --no-session-persistence` が受理され、stream の `init.session_id` が指定 ID になるかを検証した (`--fork-session --session-id` の併用自体は [findings 2026-10-25](./2026-10-25-fork-with-session-id.md) で検証済み、`--no-session-persistence` 併用は未計測だった)
- 方法:
  - 認証済みの通常 config dir を用い、リポジトリ外の一時ディレクトリ (`git init` 済みの空ディレクトリ) を cwd にして実行した。計測側セッションの環境変数のうち子セッション扱いさせるもの (`CLAUDE_CODE_CHILD_SESSION` / `CLAUDE_CODE_SESSION_ID` / `CLAUDE_CODE_MESSAGING_SOCKET` / `CLAUDE_CODE_MESSAGING_TOKEN` / `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_CODE_SESSION_ATTENDED` / `CLAUDE_CODE_EXECPATH`) は `env -u` で除去した
  - fork 元セッション S は `echo "1 と答えて" | claude -p --model haiku --output-format json` で作成した (応答 `1`、transcript 28 行)
  - fork はすべて `echo "<n> と答えて" | claude -p --resume S --fork-session [--session-id <id>] --no-session-persistence --model haiku --output-format stream-json --verbose` で実行した (`<id>` は `uuidgen` の小文字化)
  - 確認項目: 終了コード、stderr、標準出力各行の `session_id`、config dir 内に fork ID をファイル名または本文に含むファイルが存在するか (計測側セッション自身の transcript は除外)、S の transcript のサイズ・更新時刻・行数・プロンプト内容

## 判明した事実

### 計測結果

| # | `--session-id` | 終了コード | stderr | `init` の `session_id` | `assistant` / `result` の `session_id` | 応答 | fork の transcript | S の transcript |
|---|---|---|---|---|---|---|---|---|
| F1 | 新規 UUID N | 0 | 空 | N | N | `2` | なし | 変化なし |
| F2 | 未指定 | 0 | 空 | claude 自動生成 UUID | `init` と同一 | `3` | なし | 変化なし |
| F3 | F1 と同一の N (2 回目) | 0 | 空 | N | N | `4` | なし | 変化なし |
| F4 | 元セッション S | 0 | 空 | S | S | `5` | なし | 変化なし |

- **`--resume --fork-session --session-id --no-session-persistence` の組み合わせは正常受理され、stream 全行 (`system` / `init`、`assistant`、`result`) の `session_id` が指定 ID になる** (F1)
- **非永続 fork では `--session-id` 指定の有無によらず transcript を作成しない** (F1〜F4)。config dir の `projects/<cwd slug>/` には S の transcript のみが残り、fork ID を含むファイルは一切生成されなかった
- **S の transcript は fork によって変更されない**: サイズ・更新時刻・28 行とも変化なく、プロンプト文も `1 と答えて` のまま維持された (F4 で S 自身を `--session-id` に渡した場合も同様)
- **非永続時は ID 重複チェックが行われない**: 同一の N を 2 回渡しても (F3)、元の S を渡しても (F4) 起動に成功する。永続化ありの場合は使用済み ID を渡すと `Error: Session ID <uuid> is already in use.` で拒否される ([findings 2026-10-25](./2026-10-25-fork-with-session-id.md))
- キャッシュも S から引き継がれた。S の `cache_creation_input_tokens` 61,026 に対し、F1 は `cache_read_input_tokens` 61,026 / `cache_creation_input_tokens` 333、F2〜F4 は 61,351 / 8 (F1 作成キャッシュの読み取り) だった。`--session-id` の有無でキャッシュ挙動に差はない

## 実用的な示唆

- DR-0064 の U4 は案 (a)「渡す」を採用できる。btw の起動入力では `fork_session` に `session_id` を含め、既存の入力整合性チェック (`launchMakesSession` と `session_id` 有無の一致) をそのまま維持できる
- daemon は事前に fork ID を把握でき、stream の `init.session_id` と突合できる
- 非永続 fork では `claude` が ID 重複を拒否しないため、一意性担保は生成側 (daemon のランダム UUID) の責務となる。仮に重複しても transcript は作成されず、元セッションの transcript も破損しない
