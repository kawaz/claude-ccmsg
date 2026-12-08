---
title: "seek=true の位置が見つからないエントリでの末尾への移動の繰り返しを固定するテストが、修正前のコードでも通過する"
status: open
category: task
created: 2026-12-08
---

# seek=true の位置が見つからないエントリでの末尾への移動の繰り返しを固定するテストが、修正前のコードでも通過する

## 現象

DR-0075 の実装で、「戻る / 進む」またはリロードで到達した `?seek=true` の位置が transcript に存在しない場合に、行の追加のたびに末尾への移動が実行される不具合を修正した (`packages/webui/src/client/components/timeline/usePositionPin.ts`。失敗した位置を記録し、同じ位置では読み込みと移動を繰り返さない)。

この修正を固定するために追加した DOM テスト (`packages/webui/test/timeline.dom.test.ts` の「a seek position the transcript does not have, reached by 戻る: the tail once, not again as rows come」) は、修正前のコードでも通過する。

## 確認できている事実

- 修正前のコードでは、行の追加のたびに seek と「見つからない」の処理が再実行されることを、ログの出力で確認した。修正後は再実行されない
- happy-dom の上では、末尾への移動を `scrollTop` の変化として観測できなかった

## 次に行うこと

- 末尾への移動の実行を観測できる形 (スクロールの関数の呼び出しの回数、または実ブラウザの E2E) で、修正前のコードで失敗するテストにする
