---
title: "background の task の終了の通知が、起動の結果の行より前に書かれると、fold が通知を破棄し、task が running のまま残る"
status: open
category: bug
created: 2026-12-09
---

# background の task の終了の通知が、起動の結果の行より前に書かれると、fold が通知を破棄し、task が running のまま残る

## 現象

daemon の `packages/daemon/src/session-status.ts` の fold は、background の task (`Agent` の非同期の起動、`Bash` の `run_in_background`、`Monitor`) を、起動の tool_result の行を読んだ時点で `state.background` に `running` として追加し、その後の `queue-operation` (`enqueue`) の `<task-notification>` の行で終了の状態にする (`foldNotification`)。`foldNotification` は `state.background` に無い task id の通知を破棄する。

セッションの transcript では、終了の通知の行が、同じ task の起動の tool_result の行より前に書かれることがある (task がすぐに終了した場合と推定。未検証)。この場合、fold は通知を破棄した後に起動の結果で `running` を追加するため、task は終了した後も `running` のまま残る。

## 確認できている事実

2026-12-09、Claude Code の transcript の実データ (2 つの設定ディレクトリの、`<task-notification>` を含むセッションの transcript 1,399 件) を読み取りのみで、daemon の fold (`scanTranscript`) で読んだ。fold の `state.background` が `running` のままで、同じ task id の終了の通知 (`<status>` が `running` 以外) が transcript にある task は次のとおり。

| task の種類 | 通知の行が起動の結果の行より前 | 通知の行が起動の結果の行より後 |
|---|---|---|
| `Monitor` | 45 | 0 |
| `Bash` (`run_in_background`) | 94 | 18 |
| `Agent` (非同期) | 17 | 1 |

- 「通知の行が起動の結果の行より後」の 19 件は、本 issue の順序の問題では説明できない (原因は未特定)
- `state.workflows` にも `running` のまま終了の通知がある workflow が 1 件あるが、行の順序は確認していない

## 影響する箇所

- Status タブの background の一覧 (`session_status` の `background`): 終了した task が `running` と表示され続ける
- エージェントツリーの深さ 0 の agent: `readAgentTree` は fold の `running` を `active` と表示するため、`Agent` の 17 件は終了した後も `active` と表示され続ける。孫以下の終了の判定の見直し ([issue](2026-12-08-nested-subagent-stopped-by-mtime.md)) で深さ 0 の判定も変わる場合は、その結果に合わせて影響を見直す
- `Monitor` と `Bash` の task は、エージェントツリーに表示されないため、Status タブのみが影響を受ける

## 次に行うこと

- 修正の方針を決める (例: `state.background` に無い task id の終了の通知を保持し、起動の結果で task を追加する時に適用する)。fold の状態の持ち方と、`snapshot` が `state.background` を出力する箇所への影響を確認する
- 「通知の行が起動の結果の行より後」の 19 件の原因を調べる
