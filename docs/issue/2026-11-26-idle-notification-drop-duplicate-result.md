---
title: "teammate の待機通知の result を、報告が別に届いている時は落とす"
status: open
category: idea
created: 2026-11-26
origin: "kawaz の案 (2026-11-26)"
---

# teammate の待機通知の result を、報告が別に届いている時は落とす

## 概要

teammate の待機通知 (`idle_notification`) は、ターン末尾に teammate が書いた本文を `result` に載せて統括へ届く。teammate が `SendMessage` で報告を送ってから停止した場合、統括は `SendMessage` の報告と待機通知の `result` で同じ内容を 2 度読むことになり、長い `result` がコンテキストを消費する。

通知自体は届かせつつ、重複する `result` 部分を落とす方針 (kawaz、2026-11-26)。

## 判明している事実

- `SendMessage` の報告と `result` は意味的に重複するが、文面は一致しない (`result` は `SendMessage` 後の締めの要約になるため、文字列一致では判定できない)。
- 待機通知の受信イベント (`session.receive`) で `text` を書き換えると、書き換え後の文面が teammate の封筒の中身として会話へ入る ([2026-11-26-idle-notification-events.md](../findings/2026-11-26-idle-notification-events.md))。

## 設計案

文面の比較ではなくイベント履歴で判定する。前回の待機通知以降にその teammate が統括へ `SendMessage` を 1 通でも送っていれば、今回の待機通知から `result` を除去する (`from`・`idleReason` 等は残す)。送っていなければ唯一の報告となるため `result` をそのまま残す。

## 懸念点 (トレードオフ)

- `SendMessage` で途中経過のみ送り、最終結論を本文にだけ書いて停止した teammate の結論が落ちる (本文自体は teammate の transcript に残る)。

## 着手前の確認事項

- [ ] `session.receive` で `result` を除去した際、通知によるターン起動が従来どおり動くか
- [ ] TUI および webui の表示 (「Teammate finished」等) が崩れないか
- [ ] teammate ごとに「前回の待機通知以降に `SendMessage` が届いたか」を hooks module が正確に判定できるか
