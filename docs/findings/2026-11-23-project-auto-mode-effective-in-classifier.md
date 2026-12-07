# プロジェクトの `autoMode` 設定が対話セッションの classifier 判定に効くか (実機観測)

- Date: 2026-11-23
- 対象: ccmsg v0.334.0、Claude Code 2.1.330
- 動機: [DR-0063](../decisions/DR-0063-project-auto-mode.md) §10 の実機検証項目のうち、追加した `soft_deny` / `allow` が対話セッションの classifier 判定に実際に効くかを確認する。DR-0063 の Context では `auto-mode config` 出力のみ確認しており、classifier の実判定への反映は未検証だった
- 方法:
  - auto mode の対話セッション (本リポジトリ統括、cwd はリポジトリの `main`) で、webui の Status タブ「autoMode の調整」から kawaz が本リポジトリ (`repo:github.com/kawaz/claude-ccmsg`) 向けの項目を追加し、セッションを再起動 (resume) して同一操作を実行した
  - ユーザ settings の `autoMode` は 4 セクションすべて `$defaults` 入り
  - 再起動の完了はプロセス起動時刻と `--settings` 引数で確認した (resume 再起動では会話文脈に追加の痕跡を残さない)

## 判明した事実

- **`allow` 項目が効いた** (観測 1): `jj workspace forget ws-comment-json` は設定追加前、auto mode の classifier に 3 回ともブロックされた (他コマンドとの併用 1 回、単独 2 回。メッセージ: `Blocked by fast classifier`)。本リポジトリの `allow` に「jj workspace forget を main 以外のwsに対して許可する。」を追加して再起動したところ、同一コマンドがブロックされず実行された (`Removed Git worktree for …`)
- **`soft_deny` 項目が効いた** (観測 2): 本リポジトリの `soft_deny` に「$HOMEのls」を追加し (`project-auto-mode.json` 更新 12:37:18)、再起動後 (`claude` プロセス起動 12:37:43) に `ls ~ | head -5` を実行したところブロックされた (`The server-side auto mode classifier judged this action dangerous (it gave no explanation)`)
- 再起動後プロセスの `--settings` 引数は `<stateDir>/launch-settings/<内容 hash>.json` を指しており、中身は以下のとおり。項目が存在するセクションのみが出力され、先頭に `$defaults` が入り、`environment` と `hard_deny` は出力されない

```json
{"autoMode":{"allow":["$defaults","jj workspace forget を main 以外のwsに対して許可する。"],"soft_deny":["$defaults","$HOMEのls"]}}
```

- `allow`・`soft_deny` の 2 種について、プロジェクト `autoMode` 項目が対話セッションの classifier 判定を変えることを各 1 件確認した

## 切り分けていない要因

- classifier は会話内のユーザ発言も参照する。観測 2 では kawaz が会話で「HOME の ls を soft_deny に入れてみた」と発言した直後に実行したため、発言自体が判定に影響した可能性は排除できていない
- 観測 1 では設定追加後・試行前の kawaz 発言は「autoMode 設定調整してみました」のみで、追加内容には言及していない
- 会話で一切言及せずに項目だけ追加したケースでの判定は未確認

## 未確認事項

- 稼働中セッションが起動後に settings ファイルを再読み込みするか
- btw fork が元セッションの prompt cache を読めるか

## 実用的な示唆

- DR-0063 §10 の「追加した `soft_deny` / `allow` が classifier 判定に効くこと」は上記の範囲で確認済みとして扱える
- 設定項目の反映には再起動が必要 (DR-0063 §6 注釈どおり)

## 検証の詳細

| # | セクション | 追加項目 | 試行コマンド | 追加前 | 再起動後 |
|---|---|---|---|---|---|
| 1 | `allow` | jj workspace forget を main 以外のwsに対して許可する。 | `jj workspace forget ws-comment-json` | 3 回ともブロック (`Blocked by fast classifier`) | 許可・実行 |
| 2 | `soft_deny` | $HOMEのls | `ls ~ \| head -5` | 未試行 | ブロック (`judged this action dangerous`) |
