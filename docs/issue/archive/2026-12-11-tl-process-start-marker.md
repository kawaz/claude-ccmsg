---
title: "Timeline に、今のプロセスの起動時刻を示す項目を 1 つ出す"
status: resolved
category: request
created: 2026-12-11
close_reason: implemented
---

# Timeline に、今のプロセスの起動時刻を示す項目を 1 つ出す

## 決定 (kawaz 2026-12-11)

webui の Timeline に、そのセッションの今の Claude Code のプロセスが起動した時刻を示す項目を足す。

- transcript の行ではなく、セッションの起動の時刻の情報 (`sessions/<pid>.json` の `startedAt` 等) から、Timeline の時刻の並びの中に差し込む
- 出すのは今のプロセスの 1 つだけ。新規の起動なら先頭、再起動や resume の直後なら一番下、続いているセッションでは途中に 1 つ出る
- 再起動した時は、前のプロセスの起動の位置からは消え、新しいプロセスの起動の位置 (その時点の一番下) に移る

## 統括の判断 (2026-12-11)

- 同じ session id で 2 つのプロセスが動いている時は、後から起動した方の 1 つだけを出す
- 起動の時刻が、読み込んだ Timeline の範囲より古い時 (older を読む前) は、その範囲の中には出さず、older で読み込んだ時に正しい位置に出る

## 実装 (2026-12-11)

[DR-0054](../../decisions/DR-0054-timeline-day-bands.md) §12 に記録した。起動の時刻は webui に既に届いている agents の行 (`AgentInfo.startedAt`、`sessions/<pid>.json` の `startedAt`) から取り、新しい配信の経路は足していない。置き場所は `packages/webui/src/client/process-start.ts`、描画は `components/timeline/ProcessStartMark.tsx`。
