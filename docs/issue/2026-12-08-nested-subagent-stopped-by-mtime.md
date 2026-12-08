---
title: "深さ 1 以上の subagent は、transcript の更新が 2 分無いと stopped (終了) と判定され、エージェントツリーで灰色に表示される"
status: open
category: bug
created: 2026-12-08
---

# 深さ 1 以上の subagent は、transcript の更新が 2 分無いと stopped (終了) と判定され、エージェントツリーで灰色に表示される

## 現象

daemon の `packages/daemon/src/session-status.ts` (`readAgentTree` の state の決定) は、親を持つ subagent (深さ 1 以上) の state を、transcript のファイルの更新時刻のみで決める。更新から `AGENT_LIVE_MTIME_WINDOW_MS` (2 分) 以内なら `active`、それ以外は `stopped` とする。

そのため、時間のかかる tool (テストの実行、ビルド、長い Bash など) を実行中の孫の agent は、2 分後に `stopped` になる。エージェントツリーの行のデザインの変更 ([issue](2026-12-08-agent-tree-row-redesign.md)) で、終了した行はラベルを灰色にするため、点の色のみで示していた時より誤りが目立つ。

深さ 0 の subagent は、fold の背景タスクの状態か、記録が無い場合は `unknown` (灰色にしない) になる。

## 確認できている事実

- 上記の判定はコードの読解による (エージェントツリーの行のデザインの変更のレビューで判明)。実データでの発生は観測していない

## 未確認

- 深さ 1 以上の subagent の終了を、mtime 以外で判定できる記録があるか (親の transcript の tool の結果、meta.json 等)

## 次に行うこと

- 終了を示す記録で判定できるかを調べ、できない場合は、更新が無い間を `stopped` ではなく `unknown` (終了と断定しない) にするかを検討する
