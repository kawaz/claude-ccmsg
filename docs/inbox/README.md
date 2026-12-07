# docs/inbox/ — 雑メモ・指示の一時置き場

kawaz がエージェントの作業とは無関係に、**AI エージェントに拾ってほしいメモや指示**を体裁を気にせず置く一時ディレクトリ。

## エージェントの運用

- `jj status` 等で新規ファイルに気づいたら内容を確認する
- 確認後は **すぐ対応する** か **`docs/issue/` に正式起票する**（`/local-issue:write`）
- 処理を終えたら **inbox 内のファイルを削除する**（記録はコミットメッセージ・issue・DR に残し、inbox は常に空を定常状態とする）
- 緊急の指示はこの経路には置かれない前提のため (急ぎは ccmsg / プロンプト直)、手が空いたタイミングで処理してよい

## 位置づけ

- `docs/issue/`（`claude-local-issue` プラグイン管理、frontmatter + INDEX + archive）とは別物。inbox は plugin 管理外の一時置き場
- ccmsg リポジトリでの先行運用（kawaz 裁定 2026-07-16）。手応えが良ければ `claude-rules-personal` でルール化して他リポジトリへ展開する
