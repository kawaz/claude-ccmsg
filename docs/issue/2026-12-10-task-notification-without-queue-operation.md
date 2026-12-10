---
title: "background の task の終了の通知が queue-operation の行に無く、user の行か queued_command の行にだけある時、fold が通知を読まず、task が running のまま残る"
status: open
category: bug
created: 2026-12-10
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

## 次に行うこと

- 読む行の種類を決める。`origin.kind` と `commandMode` は Claude Code が書く印で、利用者が入力した文字列の行と区別できるかを確かめる
- 同じ通知が複数の行にある時の `ended_at` を決める (`queue-operation` の行の時刻を保つか、最初に読んだ行の時刻を保つか)
- `origin` の無い `user` の行 (古い版の形) を対象にするかを決める
