---
title: "seek=true の位置が見つからないエントリでの末尾への移動の繰り返しを固定するテストが、修正前のコードでも通過する"
status: resolved
category: task
created: 2026-12-08
close_reason: discarded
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

## 検証の結果 (2026-12-08)

テストは変更せず、`usePositionPin.ts` のみを差し替えて対象のテストを実行した (`bun test test/timeline.dom.test.ts -t "transcript does not have"`)。

修正は DR-0075 のコミット (`wqspwruuoskp`) に squash されている。squash 前の修正のコミットは `lkuupzwukmtz` (`ec86f6454acb`、hidden) で、その親は `4aae76f3699c`。この差分のうち、繰り返しを止めているのは次の 2 か所。

- ガード: seek の分岐の `if (seekingRef.current === key) return;` に `|| sentBackRef.current === key` を追加した
- sendBack 化: 読み終えた後の `backToHead()` を `sendBack()` に変更した (sendBack は `sentBackRef` で同じ位置を 1 回のみ戻す)

| 差し替えたコード | 結果 |
|---|---|
| 修正後 (現在) | 通過 |
| `wqspwruuoskp-` (DR-0075 の親) | 失敗。700 行 `expect(navigations).toEqual([])` (URL が head に書き換えられる) |
| `4aae76f3699c` (squash 前の修正の親) | 失敗。700 行 (同上。テストの navigation の stub に `currentEntry` が無く、`currentEntryIsNewArrival()` が true を返すため) |
| 現在のコードからガードと sendBack 化の両方を戻す | 失敗。706 行 `Expected: 50` / `Received: 800` (行の追加で末尾へ移動する)。3 回実行して 3 回とも同じ |
| 現在のコードから sendBack 化のみを戻す | 失敗。706 行 (同上) |
| 現在のコードからガードのみを戻す | 通過 |

修正前の実リビジョン 2 つでは、繰り返しではなく URL の書き換えで 700 行が失敗する。修正の部分を戻すと、末尾への移動の繰り返しが happy-dom の上でも `scrollTop` の変化 (50 → 800) として観測され、706 行が失敗する。

ガードのみを戻した状態では、行の追加のたびに `seekOlder` と `onMissing` が再実行される (「確認できている事実」のログはこの状態と一致する)。ただし外から観測できる違いは無い。

- `loadOlderUntil` (`useTranscriptLoader.ts`) は、読み込み済みの窓が transcript の先頭に届いている (`atStart`) 場合は要求を送らずに null を返す。読み込みの要求の回数は増えない
- `onMissing` は同じ値の setState なので、描画は変わらない
- `sendBack` は `sentBackRef` のガードで止まるため、末尾へは移動しない

## 結論

ユーザに見える不具合 (末尾への移動の繰り返し) は、既存のテストの 706 行が固定している。ガードはこの状況では無駄な処理の省略で、外から見える振る舞いを変えない。テストは変更しない。
