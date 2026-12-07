---
title: セッション一覧のセクション再設計 (Paused / Disappeared / 生存統合)
status: open
category: design
created: 2026-09-06T19:57:35+09:00
origin: 自リポ TODO
---

# セッション一覧のセクション再設計 (Paused / Disappeared / 生存統合)

## 概要

kawaz 裁定 (2026-09-06 r278) を反映し、セッション一覧のセクション構成を再設計する。

想定並び順: `Pinned` → `Waiting` (dialog / error) → `生存` (最終活動順、管理外はその直後) → `Paused` → `Disappeared`。

### 設計方針

1. **セクション名は英語とする**: 意図的に止めた行 (旧「Stopped」案、SS-Q1 = a+c) は **Paused**、daemon が見失った行 (旧「前回稼働中」) は **Disappeared** の 2 セクションに分ける (`Exited` は復帰予定が伝わらないため不採用)。
2. **Busy と Idle は分けない**: 生存中のセッションを 1 セクションに統合し、最終活動順で並べる (SS-Q2 β = b)。
3. **「ccmsg 未起動」セクションを廃止する**: ccmsg の有無は分類や並び順に使わず、行マークで示す (接続待ち: 過去に接続未観測 / 途絶: `last-live-sessions.json` に記録あり)。ccmsg も hyoui も無い行は「Busy (管理外)」として生存セクションの直後に置く。
4. **Busy / Idle の判定元**: llm-gateway の request / response イベントを使う ([2026-09-06-session-status-from-sessions-json.md](./archive/2026-09-06-session-status-from-sessions-json.md) に依存)。

SS-Q1 の実装内容 (`last-live-sessions.json` への `stopped_at` 追加、`session_kill` の `retain: true`、前回稼働中 → Paused ボタン) は維持する。

## 受け入れ条件

- [ ] セクションを `Pinned` / `Waiting` / `生存` (Busy + Idle 統合、最終活動順) / `Paused` / `Disappeared` の構成に再設計する
- [ ] 「ccmsg 未起動」セクションを廃止し、行マーク (接続待ち / 途絶 / 管理外) に置き換える
- [ ] `last-live-sessions.json` のエントリに `stopped_at` フィールドを追加する
- [ ] Busy の Status に一時停止ボタン (`session_kill` の `retain: true`) を追加する
- [ ] 前回稼働中の行に「Paused へ移す」ボタンを追加する
- [ ] Paused / Disappeared エントリが消える条件 (同 sid 再接続 / ✕) を実装する
- [ ] Busy / Idle 判定を [2026-09-06-session-status-from-sessions-json.md](./archive/2026-09-06-session-status-from-sessions-json.md) の実装完了後に接続する
