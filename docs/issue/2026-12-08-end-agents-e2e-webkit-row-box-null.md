---
title: "end-agents.e2e.ts の WebKit の「行のどこを押しても Timeline へ移動する」テストが、行の位置を取得できずに失敗することがある"
status: open
category: bug
created: 2026-12-08
---

# end-agents.e2e.ts の WebKit の「行のどこを押しても Timeline へ移動する」テストが、行の位置を取得できずに失敗することがある

## 現象

`packages/webui/e2e/end-agents.e2e.ts` の `the active agents at the end of the Timeline in webkit > a press anywhere on an agent's row goes to its Timeline` が、次のエラーで失敗することがある。

```text
338 |           if (box === null) throw new Error("the row's box");
error: the row's box
```

動作中の行 (`.agent-tree-row:has(.status-teammate-dot-active)`) の表示を待機した直後の `boundingBox()` が `null` を返している。所要時間は約 150 ms。

## 確認できている事実

- v0.490.0 の `main` で、このファイルのみを 4 回実行し、2 回失敗した (8 pass が 2 回、7 pass・1 fail が 2 回)。失敗したのは 2 回とも同じ WebKit のテスト
- room の機能の削除 (DR-0076) の workspace でも、全体の実行で 1 回、このファイルのみの 3 回の実行で 1 回、同じテストが失敗した
- v0.489.0 の取り込みの前の `just e2e` の全体の実行 (1 回) では、失敗しなかった
- Chromium の同じテストの失敗は観測していない

## 未特定

- `boundingBox()` が `null` を返す原因。待機した行が、位置の取得までの間に描画し直されて別の要素に置き換わった可能性があるが、確認していない
- 2026-12-08 の変更 (ブラウザの履歴の積み方 DR-0075、ログインの警告の表示 DR-0074) との関係。それ以前の版での実行による比較はしていない

## 次に確認すること

- v0.488.0 以前の版で同じファイルを繰り返し実行し、失敗の有無を比較する
- 待機から位置の取得までの間の、エージェントツリーの行の再描画の有無

原因を特定するまで、テストの期待値・待機時間は変更しない。
