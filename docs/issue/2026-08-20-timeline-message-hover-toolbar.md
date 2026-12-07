---
title: Timeline のメッセージバブル hover ツールバー設計
status: open
category: design
created: 2026-08-20T17:31:59+09:00
origin: 自リポ TODO
---

# Timeline のメッセージバブル hover ツールバー設計

## 概要

resume / compact 後に応答が英語へ流れる問題 (hook 側は対応済み) の緩和策として、応答バブルにも thinking と同様の翻訳タブを付ける提案から、Timeline UI の再構成案へ発展した (kawaz との議論まとめ)。決定した設計 3 項目のうち「1. メッセージ単位の hover ツールバー」は v0.110.0 で実装済み、「2. セッション設定パネル」「3. TL 全体ツールバー再構成」は未着手。

## 設計 (進捗込み)

### 1. メッセージ単位の hover ツールバー (v0.110.0 で実装済み)

対象: assistant 応答バブル (`AssistantBubble`、`Timeline.tsx` 2198 行付近)。

- **常時非表示、hover で出現** (JSON 文字列コピーボタン・`SessionSearchPanel` の resume / pin ボタンと同じ思想、実装済み)。タッチ端末には hover がないため、常時薄表示 (`opacity: 0.45`) で到達可能
- **軽い操作 (即時反映、実装済み)**:
  - **翻訳タブ**: `original` / `ja(host)` / `ja(browser)`。`ThinkingSegment` (`Timeline.tsx` 1071 行〜) の翻訳インフラ (`translateThinkingTextOnHost` / `translateThinkingTextInBrowser`、`ThinkingTab` 型) を再利用。thinking と異なり自動選択せず、既定は常に `original` (kawaz)
  - **md / source 切替**: レンダリング済み markdown 表示と生 markdown テキスト (コピペ用) の 2 状態切替ボタン
- **重い操作 (実装済み)**: 誤操作防止のため hover だけでは発火させず、ツールバー内の ☰ ハンバーガーメニューでもう 1 段階の操作を要求する。TL 右サイドの float パネル (`ForkAction` / `DumpFileAction`、`Timeline.tsx` 4400 行台) にあった fork・dump をここに統合し、`currentPosition` 紐付けを維持したままハンバーガー展開を明示選択として扱う

### 2. セッション設定パネル (次回レイヤ、未着手)

auto-open (`Timeline.tsx` の自動オープン設定 fieldset) は「メッセージ単位のアクション」ではなく「セッション表示の恒常設定」であり、float パネルに同居しているのは暫定配置 (kawaz: 「それはアクション作ったときに適切な置き場がないからとりあえずで置いたせい」)。独立したセッション設定パネル (TL ヘッダー付近の歯車アイコン等) へ切り出す方針 (配置位置は未決)。

### 3. TL 全体ツールバー再構成 (次回レイヤ、未着手・要望段階)

- 検索系 UI (`SearchBar`、👤 user-nav) は普段使わないため、既定で隠してもよいのではないか (kawaz)
- 検索ワード入力欄が狭いため、より大きなフォームで検索したい
- 検索ワードごとに個別ジャンプしたい (現在は全体の `[N/M]` 送り 1 本)

## 実装時の注意点

- fork / dump は `currentPosition` (URL 選択状態) に紐づく不可逆・重い操作のため、明示選択を維持し hover のみでは発火させない方針で実装済み
- タッチ端末は hover がないため、常時薄表示 (`opacity: 0.45`) でハンバーガーメニューへの到達経路を確保済み
- 翻訳判定ロジック (段落の日本語比率、閾値 0.1 に確定済み) は再利用可能
- 翻訳対象からのコードブロック除外は不要 (kawaz 裁定: 誤翻訳されても `original` に戻せるため対応しない)

## 受け入れ条件

- [x] メッセージ単位 hover ツールバー (翻訳タブ・md/source 切替・重い操作へのハンバーガー導線) が実装される (v0.110.0)
- [ ] セッション設定パネルが独立した置き場に切り出される (次回レイヤ)
- [ ] TL 全体ツールバーが再構成される (次回レイヤ)

## 関連

- r135 room (ccmsg) に一連の議論ログあり
- 翻訳の日本語判定ロジック: `packages/webui/src/client/translate.ts`
- 参考実装 (hover ツールバーの前例): `packages/webui/src/client/json-string-token.ts`、`useJsonStringCopy.tsx` (v0.106.0 で実装済み)
- fork / dump の float パネル現状: `packages/webui/src/client/components/Timeline.tsx` の `ForkAction` / `DumpFileAction` 実装 (4400 行台)
