---
title: older で読み切った Timeline では live tail の push ごとに重い
status: open
category: bug
created: 2026-11-05T17:40:00+09:00
origin: older-tab-freeze の調べ (2026-11-05)
---

# older で読み切った Timeline では live tail の push ごとに重い

## 概要

older で先頭まで読み切った Timeline を開いたまま turn が進むと、push 1 回ごとに 150ms〜1.3s の long task が発生する。17 MB の transcript で短い turn 3 回 (約 13 秒) の間に main thread が計 17.7 秒ふさがり (初回読み込み直後のみなら 0)、忙しいセッションを表示しているとタブがほぼ応答不能になる。

初期計測: [2026-11-05-older-tab-freeze.md](../findings/2026-11-05-older-tab-freeze.md) §2。その後の 2 回の計測と修正 (2026-11-15 CSS layout 修正、2026-11-19 memo 化修正) で push 負荷は大幅に削減済みだが、検索装飾 effect 等の残りコストを追うかの判断を残している。

## 初期調査の知見 (2026-11-05)

- 内訳は layout (`useStickToBottom` の `scrollHeight` 読み取り、`ScrollHold.toBottom`) と markdown 再 parse で、いずれも読み込み量に比例する。
- 行への `content-visibility: auto` 適用では改善せず、末尾追従も壊れるため不採用とした。

## 修正第 1 弾: CSS layout の超線形・2 乗悪化を解消 (2026-11-15)

数値と手順の正本: [2026-11-15-timeline-base-cost.md](../findings/2026-11-15-timeline-base-cost.md)、[2026-11-12-in-view-search-range-cost.md](../findings/2026-11-12-in-view-search-range-cost.md)「TL の基準の重さ」。

- **条件**: headless 環境、過去分を読み切った長い TL (要素数 約 4.7 万)。開いた直後 (約 3,300 要素) は 30〜50ms で問題なし。v0.256.0 でも同値のため最近の劣化ではない。

| 操作 | Chromium (修正前 → 後) | WebKit (修正前 → 後) |
|---|---|---|
| push 1 回 | 5,577 → 約 235ms | 1,234 → 約 330ms |
| fold の開閉 | 5,398 → 約 50ms | 1,020 → 約 93ms |
| TL 内の 1 か所変更 | 3,533 → 約 32ms | 981 → 約 41ms |

- **原因と修正**: エンジンごとに別の CSS が原因だった。
  - **Chromium**: 各吹き出しの ☰ が同一 `anchor-name` を持ち、同名 anchor の増加で layout が超線形に悪化していた。v0.267.0 で親要素に `anchor-scope` を追加して解消 (☰ メニューが最後の ☰ の下に開く不具合も同時解消)。
  - **WebKit**: 縦並び flex 列 (`.tl-lines`) 内に「自身が flex で絶対配置の子孫を持つ行」が並ぶと layout が行数の 2 乗で悪化していた。v0.269.0 で `.tl-lines` を `grid` に変更して解消 (全状態で矩形差 0・画素差 0)。
- **見送り案の整理**: 画面外 group の仮想化は不要となった。scroll 計測の新規行限定も trace 上の強制 layout が小さいため効果薄と見込む。
- **未特定**: エンジンの中でなぜ超線形・2 乗になるかは未特定。

## 修正第 2 弾: push ごとの全吹き出し再 parse を解消 (2026-11-19)

数値と手順の正本: [2026-11-19-timeline-push-script-cost.md](../findings/2026-11-19-timeline-push-script-cost.md)。

- **原因**: push に残っていた 200〜300ms の script 時間の大部分は、既存吹き出し全体の markdown 再 parse と再描画だった。
  - `LinkedMarkdownView` が描画ごとに linker を新規生成し、`MarkdownView` の `useMemo` が毎回無効化されていた。
  - 吹き出しコンポーネント自体が memo 化されておらず、push ごとに全体が再描画されていた。
  - 同様の全再 parse が、約 5 秒後の `peers` push (`ctx` を peer 行の identity で memo していた) と、新規吹き出しのパス存在確認応答 (cache 通知が全吹き出しに配信されていた) でも発生していた。
- **修正**: linker と `ctx` を値ベースで memo 化、cache 通知に該当パスを載せて対象吹き出しのみ再描画、`Timeline` の `ctx` およびユーザ発言・assistant 吹き出しを memo 化し、テストで固定した。
- 「候補」のうち「markdown の parse を行ごとに使い回す」は、行ごとの memo (`MarkdownView` の `useMemo`) が効くよう修正して実現した。

| ブラウザ (状態 B 相当) | push の sync (前 → 後) | push の settle (前 → 後) | 約 5 秒後の長いフレーム (前 → 後) |
|---|---|---|---|
| Chromium | 284 → 25ms | 407 → 174ms (パス付き push: 619 → 171ms) | 250ms → なし |
| WebKit | 401 → 107ms | 537 → 232ms (パス付き push: 804 → 230ms) | 337ms → なし |

## 残課題・判断待ち

- 画面内検索の装飾 effect が push ごとに全単位を再処理している (両エンジンで約 19ms、描画後の別 task)。検索語の既定値で検索が常時有効なため。
- `useTranscriptModel` の窓全体の走査コスト (Chromium で約 8ms)。
- WebKit の commit 後に次 task まで約 67ms の空きがある (layout / 描画と推定、未分離)。
- `session_status` の push 時の再描画コスト、ccmsg 吹き出しが多い TL での計測、実機 Safari・有画面 Chrome での計測は未実施。
- 修正方針の判断を DR-0009 / DR-0005 の該当節に反映する。
- 本 issue は、残りの script 時間を追跡するかを決定した時点で close する。
