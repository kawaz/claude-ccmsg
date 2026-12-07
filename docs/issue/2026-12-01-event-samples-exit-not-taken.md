---
title: プロセスが終わる時の session.end で、イベントの見本の知らせ (event_samples) が daemon に断られる
status: open
category: bug
created: 2026-12-01
origin: "DR-0070 の実装の /verify (2026-12-01、Claude Code 2.1.333)"
---

# プロセスが終わる時の session.end で、イベントの見本の知らせが daemon に断られる

## 概要

プロセス終了時の `session.end` において、hooks module が送る `event_samples` op が daemon に `unknown_peer` で拒否される。`session.end` の発火時点で `<config dir>/sessions/<pid>.json` がすでに削除されているためとみられる。

## 観測 (Claude Code 2.1.333、隔離 daemon、試験用セッション)

- `claude -p` の終了時および対話セッションの `/exit` による `session.end` で、hooks module は `$TMPDIR/ccmsg-event-samples-<sid>.json` の書き出しには成功したが、`event_samples` op は `{"code":"unknown_peer","msg":"process <pid> is not a Claude Code session in a config dir this daemon reaches"}` で拒否された。
- 同一セッションの `/clear` による `session.end` では正常に受理され、daemon の `<stateDir>/sessions/<sid>.event-samples.json` が作成された。
- 対話セッション終了後、試験用 config dir の `sessions/` は空になっていた。一方 debug log では、同一プロセスからの数十 ms 前の `POST /op` (`transcript_push` 等) は 200 で受理されていた。

`packages/daemon/src/op-http.ts` の `sessionOf` は、呼び出し元プロセスを `<config dir>/sessions/<pid>.json` と照合してセッションを特定する ([DR-0046](../decisions/DR-0046-module-op-over-http.md))。`session.end` 発火時にはすでに同ファイルが消えており照合に失敗していると推定される (削除タイミング自体は engine の debug log に出力されないため未確認)。

## 影響

[DR-0070](../decisions/DR-0070-mods-event-samples.md) §5 の「`session.end` で書き出して daemon へ通知する」仕様が、`/clear`・`/resume` では機能する一方、プロセス終了時は機能しない。そのため 1 時間未満で終了したセッションの見本は daemon に取り込まれない (`$TMPDIR` のファイルは残る)。終了際の `transcript_push` 等、同じ照合を通る他の `POST /op` も同様に拒否されている可能性がある (未確認)。

## 対応案 (裁定待ち・推し: 案 1)

1. **`op-http` の照合で過去の照合済み sid を許容する (推し)**: `PeerSessions` (`sidecar_reply` が前の sid で応答するための記録) に config dir も保持させ、`sessions/<pid>.json` が消えていても同一プロセスが生存しており過去にその sid で照合済みであれば `event_samples` を受理する。DR-0046 の照合規則に 2 つ目の例外を追加する形になる。
2. **終了時通知のみ `daemon.sock` (CLI) 経由にする**: hooks module が `process.run` で `ccmsg` CLI を呼び出して通知する。CLI サブコマンドが増える。
3. **daemon がセッション終了を検知して後から拾う**: `session.start` 等で `$TMPDIR` のパスを事前に伝え、セッション終了検知時に daemon 側から読み込む。op が 1 つ増え、読み込みタイミングの設計が必要になる。
