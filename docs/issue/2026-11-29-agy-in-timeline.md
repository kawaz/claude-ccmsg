---
title: "agy の会話を webui の Timeline とエージェントの一覧で読めるようにする"
status: open
category: request
created: 2026-11-29
origin: "kawaz 2026-11-29: 「agy ツールについて今は tl に何も出ないのがつまらない。ccmsg や sendmessage のように中身が見れる形にして欲しい」「agy のトランスクリプトのありかなども分かってるだろうから、エージェントリストに載せて、可能な限り agy のトランスクリプトも今の tl のコンポーネントに載せて tl が読める様になってくれると嬉しい。全部は無理でも部分的に徐々に対応していけると楽しそう」"
---

# agy の会話を webui の Timeline とエージェントの一覧で読めるようにする

## 目的

セッションが agy に頼んだ依頼と、agy の会話の中身 (応答・道具の呼び出し) を、SendMessage や ccmsg の send と同じように webui で人が読めるようにする。

## 今の姿

- 依頼は `mcp__ccmsg-v1__agy` の tool 呼び出しとして transcript に残るが、TL では汎用の tool のカードになる
- 応答は `agyid:<agyid> から:` の印の付いた plugin_note として会話に足される。4096 bytes 以上は `output is <N> bytes, file: <path>` になり、本文は TL に出ない
- agy 自身が会話ごとの transcript を `~/.gemini/antigravity-cli/brain/<agyid>/.system_generated/logs/` に残している。`transcript_full.jsonl` (全文) と `transcript.jsonl` (長い所を切り詰め、`truncated_fields` 付き) で、1 行が 1 step: `type` が `USER_INPUT` (依頼)・`PLANNER_RESPONSE` (`content`・`thinking`・`tool_calls`、step ごとの `model` と使用量)・`GENERIC` (道具の結果)。道具の長い出力は同じ会話の `.system_generated/steps/<n>/`、会話の DB は `~/.gemini/antigravity-cli/conversations/<agyid>.db`
- daemon の置き場 `<stateDir>/agy/<agyid>/` には、`conversation.json` (記録)、`request-<seq>.json` (依頼)、`response-<seq>.txt` (応答の全文) と、走らせたプロセスの stream-json の写し `run-<…>/stdout.jsonl` (`step_update` は本文の差分 `text_delta` が 1 行ずつ並ぶ) がある

## 段階

1. TL の本体の会話に、agy への依頼 (run) と応答を、SendMessage / ccmsg の send と同じ形の吹き出しで出す。応答は全文を出す (file に逃がした本文も daemon から読む)
2. エージェントの一覧に、そのセッションが始めた agy の会話を載せ、選ぶとその会話の TL を開ける
3. agy の会話の TL: agy 自身の `transcript_full.jsonl` を正本として、今の TL の部品 (本文・thinking・道具の呼び出しと結果) に写して描く。走っている途中でまだ transcript に載っていない分は daemon の `stdout.jsonl` から出す。道具ごとの対応 (`run_command` を Bash のカードに等) は部分的に、少しずつ増やす

## 済んだこと

- v0.440.0: 段階 1・2 と、段階 3 の最初の版 (transcript を開いた時に 1 度読む。`run_command` / `read_file` / `write_file` / `edit_file` を Bash / Read / Write / Edit のカードに、ほかは汎用のカード)
- 切り詰められた道具の出力: transcript が `steps/<n>/output.txt` に逃がした出力を、daemon の op `agy_step_output_read` で読んで道具のカードに全文で出す (読めるまでは agy の preview、読めなければ preview と理由)
- 走っている会話の追従: agy の会話の TL は開いている間 transcript を購読し (`agy_transcript_subscribe`)、daemon が agy の出力の行を読むたびに伸びた分の行を送る (Claude Code の TL の `transcript_push` を合図に読み直す形に合わせた)
- 道具の対応: `invoke_subagent` を Agent のカード (名前は Role、種類は TypeName)、`send_message` を SendMessage のカード (宛先は会話 id を `agyid:` と頭 8 文字で) にし、結果はその後ろに出す (実データ 192 会話の呼び出し 7316 回の内訳で、写していなかった中で多い 2 つ)

## 残り

- 走っている会話の途中の分 (step の終わる前の本文の差分) を `stdout.jsonl` から出す
- 道具の対応を増やす (残りで多いのは `manage_subagents` 46・`schedule` 14・`finish` 9・`manage_task` 7・`search_web` 5・`run_workflow` 5 回。どれも写す先の部品が今の TL に無く、汎用のカード)
- WebKit の e2e を流す (画面が消えていて流れていない)
