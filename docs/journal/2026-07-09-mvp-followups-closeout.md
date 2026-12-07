# mvp-followups の一括解消 + README 実態同期 + CI 新設

3 ワーカー並列 (CLI `leave` / CI 新設 / version mismatch テスト) とメイン (docs 系) で実施し、v0.0.3 として push した。

## 実施内容

- **README (ja / en) の Status 実態同期**: 「Pre-MVP / 実装未着手 / DR-0001 Proposed」という古い記述を実態 (DR-0001..0003 Accepted、daemon / cli / protocol 実装済み、webui 未着手) へ更新し、plugin としての install / update 手順を追記した。
- **`marketplace.json` の `metadata.license` 除去**: `claude plugin validate` の `"Unknown field"` 警告を根治。`claude-plugin-reference` で裏取りし、ライセンス表明は `plugin.json` + `LICENSE` が正であることを確認した。
- **CLI `leave` サブコマンド追加** (`mvp-followups` 受け入れ条件 3): 既存の daemon `leave` op に対して CLI 配線・ヘルプ同期・`SKILL.md` 追記を実施。テスト未整備だった daemon `leave` op には統合テスト 4 件 (退出反映 / `not_a_member` 拒否 / エラー系 / jsonl 永続化と再起動後復元) を新設した。
- **version mismatch 自動テスト** (受け入れ条件 2): テスト専用環境変数シーム 2 つ (`CCMSG_VERSION_OVERRIDE` / `CCMSG_DAEMON_ENTRY`) を導入し、[DR-0002](../decisions/DR-0002-daemon-supervision.md) §4 の upgrade 経路 3 輪郭をカバー。本番シグネチャ汚染を避けるため DI パラメータや module mock は不採用 (根拠はコード側)。
- **GitHub Actions CI 新設**: ubuntu / macos matrix で lint / typecheck / test を実行し、ubuntu で `flock.ts` の Linux (`libc.so.6`) 経路を恒常検証できるようにした (受け入れ条件 1 の担保)。

## ハマり所と判断

- **DR-0003 §4 と issue の矛盾**: DR には「CLI `leave` は未提供 (必要が観測されたら追加)」とあったが、`mvp-followups` 受け入れ条件 3 (追加する) と食い違っていた。後発の issue を意図とみなして実装し、[DR-0003](../decisions/DR-0003-wire-protocol.md) §4 を現状に合わせて更新した。
- **version mismatch テストのシーム**: `bun test` 実行時は `process.argv[1]` が test runner を指すため、`daemonSpawnCmd` の自動判定だけでは respawn 経路をテストから叩けない。既存の `CCMSG_*` 環境変数パターンに揃え、`CCMSG_DAEMON_ENTRY` で entry を明示する形にした。
- **`just push` の `on-success-release`**: ローカルに ccmsg marketplace が未登録のため plugin update が警告を出した (push 自体は成功)。dogfood 開始時に `claude plugin marketplace add kawaz/claude-ccmsg` が必要。

## 残タスク

- CI の green を確認後、[2026-07-03-mvp-followups.md](../issue/archive/2026-07-03-mvp-followups.md) を close する (受け入れ条件 1 は ubuntu CI の初回 green で判定)。
- webui は未着手のまま (後 phase)。着手前に [2026-07-03-locator-syntax-for-rooms-and-messages.md](../issue/archive/2026-07-03-locator-syntax-for-rooms-and-messages.md) の `#tNN` における `t` の意味を kawaz に確認する。
