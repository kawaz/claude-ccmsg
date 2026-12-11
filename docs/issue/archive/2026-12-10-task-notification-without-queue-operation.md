---
title: "background の task の終了の通知が queue-operation の行に無く、user の行か queued_command の行にだけある時、fold が通知を読まず、task が running のまま残る"
status: resolved
category: bug
created: 2026-12-10
close_reason: implemented
close_ref: "DR-0020 Addendum 2026-12-11"
---

# background の task の終了の通知が queue-operation の行に無く、user の行か queued_command の行にだけある時、fold が通知を読まず、task が running のまま残る

## 現象

daemon の `packages/daemon/src/session-status.ts` の fold は、background の task (`Agent` の非同期の起動、`Bash` の `run_in_background`、`Monitor`) の終了の通知を、`queue-operation` (`enqueue`) の行からだけ読む (`foldNotification`)。

セッションの transcript では、終了の通知 (`<task-notification>`) が `queue-operation` の行に書かれず、次のどちらかの行にだけ書かれることがある。

- `user` の行で、`origin.kind` が `task-notification`、`message.content` が通知の文字列のもの
- `attachment` の行で、`attachment.type` が `queued_command`、`commandMode` が `task-notification`、`prompt` が通知の文字列のもの

この場合、fold は通知を読まないため、task は終了した後も `running` のまま残る。

## 確認できている事実

2026-12-10、Claude Code の transcript の実データ (2 つの設定ディレクトリの、`<task-notification>` を含むセッションの transcript 1,416 件、subagent の transcript を除く) を読み取りのみで、daemon の fold (`scanTranscript`) で読んだ。fold の `state.background` が `running` のままで、同じ task id の終了の通知 (`<status>` が `running` 以外) が transcript にある task は 138 件で、いずれも通知が `queue-operation` の行に無かった。通知があった行の種類は次のとおり。

| task の種類 | `user` の行 (`origin.kind` が `task-notification`) のみ | `queued_command` の行のみ | `origin` の無い `user` の行のみ |
|---|---|---|---|
| `Monitor` | 66 | 12 | 0 |
| `Bash` (`run_in_background`) | 18 | 14 | 2 |
| `Agent` (非同期) | 24 | 2 | 0 |

- 最初の通知の行の月は、2026-01 が 2 件、2026-05 が 10 件、2026-06 が 48 件、2026-07 が 7 件、2026-08 が 67 件、2026-09 が 1 件、2026-11 が 3 件。`origin` の無い `user` の行のみの 2 件は 2026-01 のもので、行の `message.content` は通知の文字列で始まる
- 同じ期間の大半の通知は `queue-operation` の行と、`user` の行または `queued_command` の行の両方に書かれている。どの条件で `queue-operation` の行が書かれないかは未確認
- 同じ終了の通知が `queue-operation` の行と、`user` の行または `queued_command` の行の両方にある 9,825 件では、後者の timestamp が前者と同じものが 2,540 件、遅いものが 7,141 件、早いものが 144 件だった

## 影響する箇所

- Status タブの background の一覧 (`session_status` の `background`): 終了した task が `running` と表示され続ける
- エージェントツリーの深さ 0 の agent: `readAgentTree` は fold の `running` を `active` と表示する

## 対応

決めたことは [DR-0020](../../decisions/DR-0020-session-status-tab.md) Addendum 2026-12-11 に書いた。`packages/daemon/src/session-status.ts` の fold を次のように変えた。

- 終了の通知を、`queue-operation` (`enqueue`) の行に加えて、`user` の行で `origin.kind` が `task-notification` のものと、`attachment` の `queued_command` の行で `commandMode` が `task-notification` のもの (`origin.kind` が `human` のものを除く) から読む。印は protocol のスキーマ (`TaskNotificationUserRowSchema`・`TaskNotificationQueuedCommandSchema`) で読む
- 印の無い `user` の行 (`origin` の無い古い版の形) は、利用者が入力した文字列と区別できないため読まない
- 1 つの通知は各行に同じ文字列で書かれるため、task の起動ごとに、その起動で読んだ通知の文字列の SHA-256 の集合を持つ。既に読んだ通知の行は、別の通知を挟んだ後でも `ended_at` を含めて何も変えない。まだ読んでいない通知は同じ task id の別の終了として、後に読んだ方の status にする。`ended_at` は後戻りさせない。同じ task id の新しい起動は集合を空から始める
- 起動の結果の行より前の通知の保持 (`earlyTaskEnds`) と、書き直された起動の行で終了した task を `running` に戻さない扱いは、3 種類の行に同じように効く

## 修正後の確認

2026-12-11、3 つの設定ディレクトリの、`<task-notification>` を含むセッションの transcript 1,421 件 (subagent の transcript を除く) を、修正の前と後の fold (`scanTranscript`) で読み取りのみで読んだ。

| task の種類 | 修正前に `running` のまま残り終了の通知がある task | 修正後に終了した task | 修正後も `running` のまま残る task |
|---|---|---|---|
| `Monitor` | 78 | 78 | 0 |
| `Bash` (`run_in_background`) | 34 | 32 | 2 |
| `Agent` (非同期) | 26 | 26 | 0 |

- 修正後も残る 2 件は、通知が `origin` の無い `user` の行にだけあるもの (2026-01 の transcript、Claude Code 2.1.17 と 2.1.25)
- 修正の前に終了していた task で、修正の後に status が変わったものと `running` に戻ったものは 0 件。`ended_at` が変わったものは 3 件 (`Bash` 1、`Monitor` 2) で、いずれも同じ通知が `queue-operation` (`enqueue`) の行に 2 回書かれており、修正の前は後の行の時刻、修正の後は最初に読んだ行の時刻 (前の時刻) になった
- `origin.kind` が `human` で `commandMode` が `task-notification` の `queued_command` の行は 0 件
- 修正の後に `ended_at` が `started_at` より前の task は 0 件
