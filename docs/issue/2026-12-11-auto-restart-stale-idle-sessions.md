---
title: "版の古い、長く止まっているセッションを daemon が自動で再起動する"
status: open
category: design
created: 2026-12-11
---

# 版の古い、長く止まっているセッションを daemon が自動で再起動する

## 背景

resume はプロンプトを与えなければ request を 1 度も送らないため、止まっているセッションを再起動しても、キャッシュの書き込みの費用は発生しない。これを使い、古い版の ccmsg の module や Claude Code で動いたまま放置されているセッションを daemon が新しい版に上げる。古い版の module のための互換の口を残す期間も短くできる。

## 決定 (kawaz 2026-12-11)

- daemon が 1 時間に 1 回くらいの頻度で見回り、次をすべて満たすセッションを再起動する (プロンプト無しの resume)
  - ccmsg の module の版か Claude Code の版の、どちらかが入っている最新より古い
  - 本体の最後の `turn.complete` から 6 時間以上経っている
- 再起動したセッションは hyoui で開く (ccmsg は hyoui を前提にしてよい)
- 外したいセッションを指定する手段は設けない (resume はコンテキストに影響しないため)
- 確認のダイアログが出たまま止まっているセッション、端末の入力欄の打ちかけの文は考慮しない
- 次のものを持つセッションは、追えているなら自動の再起動から外す
  - background の task (`run_in_background` の Bash、Monitor)
  - Cron / ScheduleWakeup の予定
  - in-process の teammate、動いている subagent
  - `watch` の登録 (`owner` によらない)。ずっと静かでキャッシュが切れている時に、resume の後に `watch` の通知がコンテキストに足されると、全部の書き込みが発生するため

## 次に行うこと

除外の条件の追い方と判定の材料は [DR-0079](../decisions/DR-0079-auto-restart-stale-sessions.md) にまとめた。

- DR-0079 の「統括の確認が要る判断」(A1〜A22) を確定する (A14・A16・A17 は裁定待ち)
- DR-0079 の段 1 (判定の材料) を実装する
- `restartSession` と `session_restart` の handler を変えている作業の合流の後に、段 2 (見回りと再起動) と段 3 (Web UI) を実装する
- DR-0071 段 6 (古い版の口の削除) は、段 2 で古い版のセッションを再起動した後に行う (DR-0079 A8)
