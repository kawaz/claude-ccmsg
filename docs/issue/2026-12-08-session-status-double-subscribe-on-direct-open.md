---
title: "セッションの URL を直接開いた直後に、session_status_subscribe が 2 回送信される"
status: idea
category: task
created: 2026-12-08
---

# セッションの URL を直接開いた直後に、session_status_subscribe が 2 回送信される

## 現象

セッションの URL を直接開いた場合 (リロード・新しいタブ)、`SessionView` は `peers` の応答の前に `statusSource` が `null` のまま 1 回目の `session_status_subscribe` を送信し、`peers` の応答で `statusSource` が確定すると、effect が再実行されて 2 回目を送信する。経路と計測は [end-agents の E2E の issue](archive/2026-12-08-end-agents-e2e-webkit-row-box-null.md) に記録した (daemon の受信の記録では、接続ごとに 2 回が 92 件、1 回が 28 件)。

表示への影響 (張り直しの間に状態が削除され、行が作り直されること) は v0.492.0 で解消した。残るのは daemon の費用のみである。

## 残る費用

daemon は購読のたびに transcript を解決し直す。live の fold が同じ transcript とルートを示す場合は fold を再利用して snapshot のみを作るが、live の fold が無いセッションでは transcript を 1 回走査する (`getSessionStatus`)。

## 未確認

- 2 回目の購読で transcript の走査が実際に発生する条件 (live の fold が無いのに `peers` で `statusSource` が確定するセッションがあるか)。発生しないなら、費用は snapshot の作成のみで、対応は不要
- 1 回目の購読を `peers` の応答まで遅らせた場合に、状態の表示がどれだけ遅れるか

## 次に行うこと

- 上の条件を daemon の記録で確認し、走査が発生する場合のみ、`statusSource` が変わらない場合に購読を張り直さない形を検討する
