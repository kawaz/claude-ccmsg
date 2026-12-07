---
title: WebRTC DataChannel transport 構想
status: idea
category: design
created: 2026-07-10T18:16:15+09:00
origin: 自リポ TODO
---

# WebRTC DataChannel transport 構想

## 概要

ccmsg のメッセージ配送を WebRTC DataChannel に載せるプロトコル構想。静的アセット (UI 一式) を GitHub Pages / Cloudflare Pages 等にデプロイし、ICE candidate を含む URL で開いた peer 同士が接続を確立したうえで、passkey 認証を経てメッセージを送受信する。tailnet (Tailscale 等) に依存せず「どこでも繋げられる」構成を狙う。

```mermaid
flowchart LR
  Static["静的ホスティング (UI 一式)"] -->|"URL + ICE candidate 交換"| PeerA["Peer A (Browser)"]
  Static -->|"URL + ICE candidate 交換"| PeerB["Peer B (Daemon / Browser)"]
  PeerA <-->|"1. WebRTC DataChannel 確立\n2. passkey 認証\n3. ccmsg 送受信"| PeerB
```

## 背景

kawaz 発言 (2026-07-10) 由来の構想。一次資料は [2026-07-10-kawaz-webrtc-datachannel-vision.md](../research/2026-07-10-kawaz-webrtc-datachannel-vision.md) に verbatim で記録済み。

現行の ccmsg は中央デーモン方式と tailnet 経由アクセスを前提とする (関連: [2026-07-10-webui-https.md](./archive/2026-07-10-webui-https.md) の HTTPS 化検討)。本構想は異なる transport 層のアプローチであり、シグナリングを静的ホスティング経由で行い、実データ伝送を P2P DataChannel に逃がす。認証は passkey に委ねる。

## 受け入れ条件

- [ ] 一次資料 ([2026-07-10-kawaz-webrtc-datachannel-vision.md](../research/2026-07-10-kawaz-webrtc-datachannel-vision.md)) を読み直し、シグナリング方式 (ICE candidate の URL 埋め込み・交換手順) の実現可能性を検討する
- [ ] 現行の中央デーモン方式との共存・置換関係を整理する (transport の選択肢として並立させるか、将来的な移行先とするか)
- [ ] passkey 認証の組み込み方式 (認証タイミングと失敗時の挙動) を検討する
- [ ] 検討結果を DR として記録する
