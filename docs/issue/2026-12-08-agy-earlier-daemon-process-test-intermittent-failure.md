---
title: "agy.test.ts の「前の daemon のプロセスの終了を定期確認で検出する」テストが 1 回失敗した"
status: open
category: bug
created: 2026-12-08
---

# agy.test.ts の「前の daemon のプロセスの終了を定期確認で検出する」テストが 1 回失敗した

## 現象

2026-12-08 の `just push` (v0.487.0 の 1 回目) の `coverage` で、次のテストが 1 件失敗した。

- ファイル: `packages/daemon/test/agy.test.ts`
- テスト: `an earlier daemon's process, on the host's process list (§9, §10) > is read on while it runs, and its end is seen by the periodic look without a run or status`
- 失敗した検証: 会話の記録の `process` が `undefined` であること (`expect(...).toBeUndefined()`、1094 行付近)。実際には、fake の agy のプロセスの記録 (`pid`・`started_at`・`command`・`argv`・`run`・`offset`) が残っていた。
- 所要時間: 592.78 ms

## 確認できている事実

- 直後に同じコミットで `just push` を再実行すると、全件通過した (7,821 pass、0 fail)。
- 同じテストは、同日の `just ci` と `just push` の実行 (6 回以上) ではすべて通過していた。
- 失敗した push に含まれる変更 (プロンプトなし起動) は、`packages/daemon/src/agy.ts` とこのテストのファイルを変更していない。
- 失敗した時間帯には、別の worker (調査と文書の起草) が同じマシンで並行して動作していた。

## 未特定

- 失敗の原因。プロセスの終了の検出がテストの検証の時点までに完了していなかったと読めるが、検出の契機 (定期確認) とテストの待機の条件の関係は確認していない。
- マシンの負荷との関係。

## 次に確認すること

- テストが、プロセスの終了の検出を何で待機しているか (状態の変化の待機か、固定の時間か)。
- daemon の定期確認の間隔と、テストでの設定値。
- 負荷を与えた状態での再現 (同じテストの繰り返し実行)。

原因を特定するまで、テストの期待値・待機時間は変更しない。
