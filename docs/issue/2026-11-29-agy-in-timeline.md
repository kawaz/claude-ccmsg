---
title: "agy の会話を webui の Timeline とエージェントの一覧で読めるようにする"
status: open
category: request
created: 2026-11-29
origin: "kawaz 2026-11-29: 「agy ツールについて今は tl に何も出ないのがつまらない。ccmsg や sendmessage のように中身が見れる形にして欲しい」「agy のトランスクリプトのありかなども分かってるだろうから、エージェントリストに載せて、可能な限り agy のトランスクリプトも今の tl のコンポーネントに載せて tl が読める様になってくれると嬉しい。全部は無理でも部分的に徐々に対応していけると楽しそう」"
---

# agy の会話を webui の Timeline とエージェントの一覧で読めるようにする

## 目的

セッションから `agy` へ送った依頼と、`agy` の会話内容 (応答・ツール呼び出し) を、`SendMessage` や ccmsg の `send` と同様に webui で読めるようにする。

## 現状のデータ構造

- **依頼**: `mcp__ccmsg-v1__agy` のツール呼び出しとして transcript に記録されるが、TL では汎用ツールカードとして表示される。
- **応答**: `agyid:<agyid> から:` 付きの `plugin_note` として会話に追加される。4096 bytes 以上は `output is <N> bytes, file: <path>` となり本文が TL に直接表示されない。
- **agy 自身の transcript**: `~/.gemini/antigravity-cli/brain/<agyid>/.system_generated/logs/` に `transcript_full.jsonl` (全文) と `transcript.jsonl` (長文切り詰め、`truncated_fields` 付き) がある。1 行 1 step で、`type` は `USER_INPUT` (依頼)・`PLANNER_RESPONSE` (`content`・`thinking`・`tool_calls`、step ごとの `model` と使用量)・`GENERIC` (ツール結果)。長いツール出力は `.system_generated/steps/<n>/`、会話 DB は `~/.gemini/antigravity-cli/conversations/<agyid>.db` に置かれる。
- **daemon の保存領域**: `<stateDir>/agy/<agyid>/` に `conversation.json` (メタ記録)、`request-<seq>.json` (依頼)、`response-<seq>.txt` (応答全文)、および実行プロセスの stream-json ログ `run-<…>/stdout.jsonl` (`step_update` に本文差分 `text_delta` が 1 行ずつ並ぶ) を保持している。

## 実装段階

1. **本体 TL での入出力表示**: `agy` への依頼 (`run`) と応答を、`SendMessage` / ccmsg `send` と同形の吹き出しで表示し、ファイルへ退避された長文応答も daemon 経由で全文表示する。
2. **エージェント一覧への掲載**: セッションが開始した `agy` 会話をエージェント一覧に表示し、選択するとその会話の TL を開けるようにする。
3. **agy 会話の TL 表示**: `transcript_full.jsonl` を正本とし、既存の TL コンポーネント (本文・thinking・ツール呼び出しと結果) へ写して描画する。実行中で transcript 未反映の差分は daemon の `stdout.jsonl` から補い、ツール専用カード (`run_command` → Bash カード等) は段階的に拡充する。

## 完了済み

- **v0.440.0**: 段階 1・2 および段階 3 の初版を実装 (開いた時点で transcript を 1 度読み込み、`run_command` / `read_file` / `write_file` / `edit_file` を Bash / Read / Write / Edit カードへ、その他を汎用カードへ対応付け)。
- **切り詰め出力の全文表示**: transcript が `steps/<n>/output.txt` へ逃がしたツール出力を daemon op `agy_step_output_read` で取得して全文表示 (取得前は preview、失敗時は preview と理由を表示)。
- **実行中会話のリアルタイム追従**: agy 会話 TL を開いている間 `transcript_subscribe` に `agyid` を付けて購読し、daemon が agy の出力行を読むたびに増分を `ev:"transcript"` で配信 (読み込みは `transcript_read` に `agyid` を付け、本体の TL と同じく末尾の範囲のみ読み込み、過去分はボタンで読み込む、DR-0073 §11) (Claude Code TL の `transcript_push` による再読み込み方式に揃えた)。
- **ツールカードの拡充**: 実データ (192 会話・7316 呼び出し) のうち未対応で頻度の高かった `invoke_subagent` を Agent カード (名前は Role、種類は TypeName)、`send_message` を SendMessage カード (宛先は `agyid:` + 先頭 8 文字) に対応させ、結果を直後に表示。

## 残タスク

- [ ] 実行中ステップの途中差分 (`step` 完了前の本文差分) を `stdout.jsonl` から表示する
- [ ] ツールカードのさらなる拡充 (残りの上位: `manage_subagents` 46・`schedule` 14・`finish` 9・`manage_task` 7・`search_web` 5・`run_workflow` 5 回。いずれも対応コンポーネントが未実装のため汎用カード表示)
- [ ] WebKit の e2e テストを実行する (ディスプレイ消灯により未実行)
