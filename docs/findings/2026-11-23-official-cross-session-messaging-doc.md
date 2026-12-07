# 公式ドキュメント「Message your other Claude Code sessions」と既存 findings の差分

- 日付: 2026-11-23
- 対象: <https://code.claude.com/docs/en/cross-session-messaging> (2026-11-23 取得)、Claude Code 2.1.330
- 関連: `2026-08-27-native-cross-session-messaging-vs-ccmsg.md` (実機比較)、`2026-09-08-claude-code-messaging-socket.md` (bundle 静的解析)

## 判明した事実

実機で確認した項目 (2.1.330、`personal` 面の 1 セッション):

- `ListAgents` が同一マシンの peer を 17 件返した
- Bash に `CLAUDE_CODE_MESSAGING_SOCKET=/tmp/cc-socks/<pid>.sock` と `CLAUDE_CODE_MESSAGING_TOKEN` が export されている
- user settings に `crossSessionInbound: "accept"` が設定されている

公式ドキュメントの記述 (実機未確認):

- 受信ソケットは「スクリプトや hook からセッションへ投稿する口」として正式に文書化された。パスは `/status` の `Peer address` 行および `CLAUDE_CODE_MESSAGING_SOCKET`、トークンは `CLAUDE_CODE_MESSAGING_TOKEN`
- 接続 1 行目の `{"type":"auth","token":"<token>"}` は macOS / Linux では任意、native Windows では必須。完全な 1 行を 30 秒以内に送らない接続は切断される
- 自身の子プロセス (hook、Bash) からの投稿は `crossSessionInbound` 未設定でも届く。macOS では投稿プロセスが生存中のみプロセス情報で検証し、終了後は auth 行のトークンで検証する。いずれも無い場合は permission class 未申告の通常投稿扱いとなり、bypass セッションでは承認待ちになる
- 受信制御は `crossSessionInbound` (`accept` / `hold` / `refuse`)。未設定時は送受信双方の permission mode の組み合わせで決まる (`bypass` 同士とそれ以外。`auto` / `acceptEdits` / `dontAsk` は「それ以外」)。`hold` の保持上限は 100 通、承認ダイアログの有効期限は `dialogExpiry` (既定 5 分)
- 受信メッセージは承認の代替にならず、設定変更も行わず、`/compact` 等のコマンドも実行されない
- 別マシン・クラウドセッションへは Remote Control 接続時に Anthropic サーバ経由で到達する (2.1.225 以降)。`isolatePeerMachines: true` でマシン外送信に承認を要求可能。コンテナ⇔ホスト間および WSL 2⇔native Windows 間は到達しない
- `notify_when_idle` は 2.1.236 以降、メイン会話から同一マシンのセッションに対してのみ利用可能で、12 時間で失効する
- `@<セッション名>` メンションによる宛先指定が可能 (2.1.232 以降)
- `claude -p` もソケットを bind する (bare mode は bind しない)
- 上限仕様: 同一マシンではシリアライズ後約 100 万文字。受信側には送信元ごとのレート制限、短時間内の同一本文ドロップ、Claude の読み取り待ち行列上限 50 通がある

## 既存 findings との差分

| 項目 | 既存 findings | 公式ドキュメント | 確認状況 |
|---|---|---|---|
| auth 行 | 必須 (2.1.263 静的解析) | macOS / Linux は任意 | 実機未確認 |
| 受信キュー上限 | 256 (同上) | 50 | 実機未確認 |
| トークン取得元 | `sessions/<pid>.<hash>.key` の `peerToken` | 環境変数 `CLAUDE_CODE_MESSAGING_TOKEN` | 環境変数は実機確認済み。key ファイルとの一致は未確認 |
| `CLAUDE_CONFIG_DIR` 跨ぎの到達 | 不可 (2026-08-27 実測) | 記述なし | 再確認未実施 |

## 未文書化のままの項目

- メッセージ本体のフレーム形式 (`{"type":"user","message":{…}}`、`priority`、`from` 等)。公式ページに記載があるのは auth 行と 30 秒タイムアウトのみで、本体形式は静的解析の知見のまま
- 送達確認 (ack) の形式
