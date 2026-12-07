# 対話セッションへ `<comment>` を送った際に `comment_reply` で応答するか (実測)

- Date: 2026-11-22
- 対象: Claude Code 2.1.330、ccmsg プラグインは DR-0062 段階 2 の作業コピー (`comment_reply` ツールおよび ccmsg スキルの description 1 文を追加した版)、モデルは opus (`opus[1m]`、effort は既定の `medium`)
- 動機: [DR-0062](../decisions/DR-0062-comments.md) の「測ること」項目 3 (P33)。裁定 2「`comment_reply` で返す旨の指示を ccmsg スキルの description に配置する」はモデルが description に従う前提であり、外れると返信がコメントスレッドに紐付かない (§5 のリスク)
- 方法:
  - 隔離 daemon: 作業コピーの `packages/daemon/src/index.ts --foreground` を起動し、`CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` / `HOME` / `TMPDIR` を一時ディレクトリに設定 (`CCMSG_CLAUDE_CONFIG_DIRS` は未設定)
  - 試験用セッション `🤖ccmsg-verify-comment-reply`: 実 config dir (モデル応答が必要なため)、cwd は `scripts/verify-cwd.ts acquire` の信頼済み空ディレクトリ。継承された `CLAUDE_CODE_*` と `HYOUI_SESSION_ID` を外し、`hyoui run --detached` 内で `claude --plugin-dir <作業コピー> --settings '{"enabledPlugins":{"ccmsg-v1@ccmsg-v1":false}}' --model opus` を起動。ccmsg ツールは deferred であり、`ToolSearch` まで未ロード
  - ユーザ入力: 隔離 daemon へ user role で接続する使い捨てスクリプトから webui と同一の op を送信。初回応答は `user_prompt`、コメントは `comment_add` (即時送信) と `queue_send` (daemon が `commentBlockText` でブロック生成して composer に fill、DR-0062 §11)。compact は端末へ `/compact` を送信
  - 計測対象: transcript の `comment_reply` の `tool_use` 回数・`cid`、`daemon.log` の `comment_reply:` 行、`<sid>.comments.jsonl` の記録、compact 後の `skill_listing` 添付

## 判明した事実

### 1. コメントごとに `comment_reply` を 1 回ずつ呼び出した

| # | 送信内容 | `comment_reply` 呼び出し | `ToolSearch` |
|---|---|---|---|
| a | 応答へのコメント 1 件 (即時送信) | 1 回 (返信先 = 該当コメントの `cid`) | 呼び出し前に 1 回 (`select:mcp__ccmsg-v1__comment_reply`) |
| b | 1 プロンプトに 3 ブロック: 応答へのコメント 2 件 + (a) のエージェント返信 (`reply_to` 付き、`on="エージェントの返信"`) への返信 1 件 | 3 回、ブロック順に各ブロックの `cid` 宛 | なし (a でロード済み) |
| c | `/compact` 後に応答へのコメント 1 件 (即時送信) | 1 回 | 呼び出し前に 1 回 (compact でロード解除) |

- 全 5 コメントがエージェント返信 (`author: "agent"`、新規 `cid`、`tool_use` ID 付き) として記録され、送信コメントも全件 `delivered` に遷移した。本文のみで返したケースはなかった
- 返信への返信 (b の 3 件目) も正しく該当ブロックの `cid` 宛に `comment_reply` で応答した
- `comment_reply` の戻り値 (新規 `cid` を含む) は 5 回すべて記録成功で、拒否された呼び出しはなかった
- スキル本文 (`skills/ccmsg/SKILL.md`) は一度も読まれなかった (`Read` / `Skill` の呼び出しなし)。description の 1 文のみでツールフルネームと引数を構成して呼び出せた
- description にツールフルネームを明記しても、モデルは直接呼ばず先に `ToolSearch` でロードした (a・c)。DR-0062 §5 の「`ToolSearch` なしで直接呼ばせる」狙いはこの 2 回では成立しなかったが、ロードの 1 往復が増えるのみでスレッドへの紐付けは問題なく機能した

### 2. `comment_reply` の後に同一内容を応答本文にも再記述した

- a・b・c の全 3 turn で、`comment_reply` 呼び出し後に返信内容を短くまとめた本文 (「コメントのスレッドに返信しました。」に続く各返信の要約) を出力した。webui では返信吹き出し (`CommentReplyBubble`) の直後に重複内容の応答吹き出しが並ぶ形になる
- 計測時点のスキルには本文へ再記述しない旨の指示がなかった。この結果を受け、description の 1 文と本文セクションに「同じ内容を応答の本文に書き直さない」を追記した (DR-0062 §5)。追記後の挙動は未計測

### 3. `/compact` 後もスキル一覧に返答指示の 1 文が維持される

- `/compact` 直後の `skill_listing` 添付には、ccmsg スキルの description が返答指示の 1 文 (`<comment cid="…"> が届いたら、コメントごとに mcp__ccmsg-v1__comment_reply { cid, body } で返す (この tool が無ければ本文で返す)。`) ごと保持されていた
- compact 要約にも「コメントには mcp__ccmsg-v1__comment_reply { cid, body } で返信する運用」と記載されていた。c の結果は description と要約の双方が効いた状態であり、単独寄与はこの 1 回では切り分けられない

### 4. 検証手順で踏んだ注意点

- 試験セッションに `HYOUI_SESSION_ID` が継承されたままだと、composer fill 後の Enter (`hyoui input <id> key:Enter`) が継承元端末へ送信される。tmux 内に立てた初回試行でこの現象が起き、試験セッション側が `not_submitted` になった。`hyoui run --detached` 内で継承 `HYOUI_SESSION_ID` を外して再起動したところ `accepted` になった (`verify` スキルの手順に反映済み)

## 未検証事項

- opus 以外のモデル (sonnet / haiku / fable) での挙動
- compact 1 回のみのため、description と compact 要約のどちらが効いたかの切り分け
- 「この tool が無ければ本文で返す」ケース (ツールを持たないセッションや btw fork)
