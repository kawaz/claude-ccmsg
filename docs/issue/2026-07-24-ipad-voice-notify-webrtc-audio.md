---
title: iPad webapp への音声割り込み通知 (WebRTC audio track + TTS)
status: open
category: design
created: 2026-07-24T03:59:42+09:00
origin: 自リポ TODO
---

# iPad webapp への音声割り込み通知 (WebRTC audio track + TTS)

## 概要

iPad で ccmsg webapp を開いたまま別アプリ (読書等) を前面にして待機しているとき、仕事が止まったイベント (worker 完了 / 裁定依頼 / エラー) をきっかけに「声で話しかけられる」体験を実現する。Web Push は非同期通知として見落とされやすいため本命にせず、将来の保険として別枠で検討する。

## 背景

kawaz は iPad で ccmsg webapp を開いた後、別アプリを操作しながら待機する使い方をしている。現状は画面を見ないと状態変化に気づけない。iOS では Web Push がサイレント不可、SpeechSynthesis がバックグラウンド発話不可という制約があり、通常の通知手段では「別アプリ前面中でも音声で気づける」体験を作れない。

現実解として、ユーザアクション起点で開始した WebRTC の audio track を使う構想が出た。iOS の「音声再生中のページはサスペンドされない」仕様によりバックグラウンドでも接続を維持でき、server-side で合成した TTS 音声を流し込めば目的の体験を実現できる。

## 設計方向 (検討メモ)

1. webui にユーザアクション起点の「音声通知 ON」トグルを用意し、押下時に daemon との WebRTC PeerConnection (audio track + DataChannel) を確立する。audio session を保持することで、別アプリが前面でもページがサスペンドされない (iOS の音声再生中ページ維持仕様)。
2. daemon 側でイベント (メッセージ着信・裁定依頼等) が発生したら TTS 合成 (macOS `say` や `AVSpeechSynthesizer` 等) を行い、audio track へ流し込む。英略語のカタカナ変換規約 (`notification-tips` ルール相当) を適用して自然な読み上げにする。
3. [2026-07-10-webrtc-datachannel-transport.md](./2026-07-10-webrtc-datachannel-transport.md) の DataChannel 構想と統合可能。同一 PeerConnection に音声とデータを相乗りさせれば、WS 代替と keepalive 強化も兼ねられる。
4. 電池コストは別アプリ使用中 (画面オン) なら誤差程度、画面オフ常時維持で数 %/h 程度の見込み。今回の要件 (別アプリ使用中の待機) では問題ない想定。
5. ロック中に音声が止まる挙動は許容する。
6. tailnet 内での ICE / STUN 構成は要検討。同一 tailnet 内なら直結できて STUN 不要の可能性がある。

## 受け入れ条件

- [ ] webui にユーザ起点の音声通知 ON/OFF トグルがあり、ON にすると daemon との WebRTC 接続 (audio track) が確立する
- [ ] 別アプリを前面にしていても、daemon 発のイベントで音声が再生される (worker 完了 / 裁定依頼 👺 / エラー の少なくとも 1 種類で確認)
- [ ] ロック中は音声が止まる挙動が許容仕様として明記されている
- [ ] [2026-07-10-webrtc-datachannel-transport.md](./2026-07-10-webrtc-datachannel-transport.md) との統合可否 (同一 PeerConnection 化) の方針が決まっている
