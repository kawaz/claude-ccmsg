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
- 会話の中身は daemon の置き場 `<stateDir>/agy/<agyid>/` にある: `conversation.json` (記録)、`request-<seq>.json` (依頼)、`response-<seq>.txt` (応答の全文)、`run-<…>/stdout.jsonl` (agy の stream-json。`init`・`step_update`・`result`)。`step_update` には `step_type` (`user_input` / `agent_response` / `tool`)、`text_delta`、`tool_name`・`tool_info` (`parameters`・`output`) が入る。プロセスの出力は終わって読み終えてから 7 日で消える (DR-0066 §4)
- agy 自身の置き場は `~/.gemini/antigravity/conversations/<id>.pb` (protobuf) と `~/.gemini/antigravity-cli/brain/<agyid>/` (道具の長い出力)

## 段階

1. TL の本体の会話に、agy への依頼 (run) と応答を、SendMessage / ccmsg の send と同じ形の吹き出しで出す。応答は全文を出す (file に逃がした本文も daemon から読む)
2. エージェントの一覧に、そのセッションが始めた agy の会話を載せ、選ぶとその会話の TL を開ける
3. agy の会話の TL: `stdout.jsonl` の `step_update` を、今の TL の部品 (本文・道具の呼び出しと結果) に写して描く。道具ごとの対応 (`run_command` を Bash のカードに等) は部分的に、少しずつ増やす
