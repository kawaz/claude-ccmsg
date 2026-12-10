---
title: "background の task の終了の通知が、起動の結果の行より前に書かれると、fold が通知を破棄し、task が running のまま残る"
status: resolved
category: bug
created: 2026-12-09
close_reason: implemented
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
- エージェントツリーの深さ 0 の agent: `readAgentTree` は fold の `running` を `active` と表示するため、`Agent` の 17 件は終了した後も `active` と表示され続ける。孫以下の終了の判定の見直し ([issue](../2026-12-08-nested-subagent-stopped-by-mtime.md)) で深さ 0 の判定も変わる場合は、その結果に合わせて影響を見直す
- `Monitor` と `Bash` の task は、エージェントツリーに表示されないため、Status タブのみが影響を受ける

## 「通知の行が起動の結果の行より後」の 19 件の原因

19 件はすべて、同じ task の起動の tool_use と tool_result の行が、終了の通知の後に、もう一度 transcript に書かれていた。2 回目の行は 1 回目と同じ uuid と timestamp を持つ (Claude Code が会話の以前の行を transcript の下流に書き直したもの)。`queue-operation` の行は書き直されないため、fold は 2 回目の起動の結果で、終了した task を `running` に戻していた。

`state.workflows` の 1 件は、通知の行が起動の結果の行より前の形だった。この例では、起動の結果の行の timestamp は通知の行の timestamp より前だが、行は通知の後に書かれていた。

## 対応

`packages/daemon/src/session-status.ts` の fold を次のように変えた。

- `state.workflows` と `state.background` のどちらにも無い task id の終了の通知を、`earlyTaskEnds` (task id から status と時刻) に保持する。起動の結果で task を加える時 (`launchTask`。`Monitor`・`Bash`・`Agent`・`Workflow` で共通) に、その task が `running` になる場合は保持した status と時刻を適用し、保持を消す
- 保持は新しい順に `MAX_EARLY_TASK_ENDS` (64) 件までとし、古いものから捨てる。起動が transcript に無い task の通知は起動の結果と結び付かないため、この上限でのみ捨てられる。実データでは、通知を保持してから適用するまでの間に保持された他の通知は最大 3 件だった
- 起動の結果が、`tasks` に既にある同じ task id の entry と同じ起動の時刻 (`started_at`) を持つ場合は、同じ起動が再び現れたものとして entry を変えない。起動の時刻が違う場合は、同じ task id の新しい起動として扱う
- `earlyTaskEnds` は `snapshot` に出力しない。`snapshot` の形は変わらない

既存の状態だけで表す案として、通知の `<tool-use-id>` で起動中の呼び出し (`pendingToolUse`) と結び付ける形を調べたが、現行の版の Claude Code でも `<tool-use-id>` の無い終了の通知があり (`Agent` と `Monitor`)、通知の行が起動の結果の行より前の 161 件中 3 件 (`Bash` 2、`Monitor` 1) を直せないため採らなかった。

## 修正後の確認

同じ 2 つの設定ディレクトリの、`<task-notification>` を含むセッションの transcript (2026-12-10 時点で 1,416 件、subagent の transcript を除く) を、修正の前と後の fold (`scanTranscript`) で読んだ。修正の後に新たに `running` のまま残る task は 0 件。

| task の種類 | 修正前に `running` のまま残り、修正後に終了した task | うち通知の行が起動の結果の行より前 | うち起動の行が書き直されたもの |
|---|---|---|---|
| `Monitor` | 47 | 47 | 0 |
| `Bash` (`run_in_background`) | 114 | 96 | 18 |
| `Agent` (非同期) | 18 | 17 | 1 |
| `Workflow` | 1 | 1 | 0 |

修正の後、`queue-operation` (`enqueue`) に終了の通知があるのに `running` のまま残る task は 0 件。

終了の通知があるのに `running` のまま残る task は、他に 138 件 (`Monitor` 78、`Bash` 34、`Agent` 26) ある。これらは終了の通知が `queue-operation` の行に無く、`user` の行 (`origin.kind` が `task-notification`) か `attachment` の `queued_command` の行 (`commandMode` が `task-notification`) にだけある。本 issue の順序の問題とは原因が別のため、[別の issue](../2026-12-10-task-notification-without-queue-operation.md) にした。
