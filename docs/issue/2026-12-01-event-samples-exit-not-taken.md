---
title: プロセスが終わる時の session.end で、イベントの見本の知らせ (event_samples) が daemon に断られる
status: open
category: bug
created: 2026-12-01
origin: "DR-0070 の実装の /verify (2026-12-01、Claude Code 2.1.333)"
---

# プロセスが終わる時の session.end で、イベントの見本の知らせが daemon に断られる

## 観測 (2.1.333、隔離 daemon、試験用セッション)

- `claude -p` の終わりと、対話セッションの `/exit` の session.end で、hooks module は `$TMPDIR/ccmsg-event-samples-<sid>.json` を書けたが、op `event_samples` は `{"code":"unknown_peer","msg":"process <pid> is not a Claude Code session in a config dir this daemon reaches"}` で断られた
- 同じセッションの /clear の session.end の知らせは届き、daemon の `<stateDir>/sessions/<sid>.event-samples.json` ができた
- 対話セッションを終えた後、試験用の config dir の `sessions/` は空だった。debug log では、同じプロセスの数十 ms 前の `POST /op` (transcript_push 等) は 200 で答えられている

`packages/daemon/src/op-http.ts` の `sessionOf` は、依頼のプロセスを `<config dir>/sessions/<pid>.json` でセッションと照合する (DR-0046)。session.end の時にはこのファイルが消えていて、照合できないと読める (消える時機そのものは engine の debug log に出ないので未確認)。

## 影響

DR-0070 §5 の「session.end で書き出して daemon に知らせる」は、/clear・/resume では効き、プロセスの終わりでは効かない。1 時間に満たないセッションの見本は daemon に残らない (`$TMPDIR` のファイルは残る)。プロセスの終わりに `POST /op` を出す他の依頼 (終わり際の transcript_push 等) も同じ照合を通るので、同じ形で断られている可能性がある (未確認)。

## 案 (裁定待ち)

推し: 1。

1. **op-http の照合に、同じプロセスが前に照合された sid を使う道を足す**: `PeerSessions` (sidecar_reply が前の sid で答えるための記録) に config dir も持たせ、`sessions/<pid>.json` が無くてもプロセスが生きていて前にその sid と照合されていれば、`event_samples` を受ける。DR-0046 の照合の決まりに 2 つ目の例外を足すことになる
2. **終わりの知らせを daemon.sock 経由 (`ccmsg` の CLI) にする**: hooks module が `process.run` で CLI を呼んで知らせる。CLI にサブコマンドが増える
3. **daemon が後から拾う**: 知らせが無くても、daemon が `$TMPDIR` のパスを前もって知っていて (session.start 等で受けておく)、セッションの終わりを見つけた時に読む。依頼が 1 つ増え、読む時機の決め方が要る
