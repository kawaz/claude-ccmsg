---
title: "agy.test.ts の「前の daemon のプロセスの終了を定期確認で検出する」テストが 1 回失敗した"
status: resolved
category: bug
created: 2026-12-08
close_reason: implemented
---

# agy.test.ts の「前の daemon のプロセスの終了を定期確認で検出する」テストが 1 回失敗した

## 現象

2026-12-08 の `just push` (v0.487.0 の 1 回目) の `coverage` で、次のテストが 1 件失敗した。

- ファイル: `packages/daemon/test/agy.test.ts`
- テスト: `an earlier daemon's process, on the host's process list (§9, §10) > is read on while it runs, and its end is seen by the periodic look without a run or status`
- 失敗した検証: 会話の記録の `process` が `undefined` であること (`expect(...).toBeUndefined()`)。実際には、fake の agy のプロセスの記録 (`pid`・`started_at`・`command`・`argv`・`run`・`offset`) が残っていた。
- 所要時間: 592.78 ms

直後に同じコミットで `just push` を再実行すると、全件通過した (7,821 pass、0 fail)。同じテストは、同日の `just ci` と `just push` の実行 (6 回以上) ではすべて通過していた。失敗した時間帯には、別の worker が同じマシンで並行して動作していた。

## 原因

テストの待機条件の不備。同一のテストプロセス内で、shutdown した 1 つ目のインスタンス (`first`) が動作を継続し、2 つ目のインスタンス (`second`) と同じ `conversation.json` を書く。テストは `second` の完了のみを待機して記録を読んでいた。

### 経路

- `AgyConversations.shutdown()` (`packages/daemon/src/agy.ts:1693-1708`) は tail の停止と stdin のクローズのみを行い、`watchExit` の連鎖 (`agy.ts:1243-1263`) を取り消さない。`Tail.read()` は停止後も 1 回読み取る (`agy.ts:366-369`)
- fake の agy が結果を出力して終了すると、`first` の `watchExit` が結果を読み、`onResult` が配送の後に `first` のメモリ上の記録 (`process` を含み、offset を進めたもの) を保存し (`agy.ts:1377-1378`)、続いて `ended` が `process` を除いた記録を保存する (`agy.ts:1319`)
- `second` は 20 ms 周期の `checkSurvivors` → `dropGone` (`agy.ts:1518-1559`) で終了を検出し、`ended` で `process` を除いた記録を保存してから、ログ「started by an earlier daemon, ended」を出力する
- 書き込みの直列化 (`agy.ts:533-564` の `writes`) と `endsRecorded()` (`agy.ts:1224-1241`) はインスタンスごとであり、インスタンスをまたぐ順序は保証されない
- テストは `deliveries.until(1)`・`log.until(...)`・`second.endsRecorded()` を待機して記録を読んでいた (固定時間の待機は無い)。`first.endsRecorded()` を待機していなかった

失敗する順序は次のとおり。`second` の定期確認が子プロセスの終了とほぼ同時に動作し、2 つのインスタンスの処理が並行した場合にのみ成立する (通常は `first` の処理が約 11〜15 ms 先に完了する)。

1. `second` の `ended` の保存 (`process` なし)
2. `first` の `onResult` の保存 (`process` あり)
3. テストの記録の読み取り
4. `first` の `ended` の保存 (`process` なし)

保存の時刻を記録する計測用のコピー (実装は変更せず、`AgyConversations` の deps の `recorded`・`log`・`deliver` で時刻を記録) で失敗した実行の該当部分 (単位は ms、テストの開始からの経過):

```
612.1 second deliver {"seq":1,...
613.6 first deliver {"seq":1,...
613.9 second saved conversation.json process=true
614.7 second saved conversation.json process=false
614.8 second log: agy: fake-69258-1796704213372 pid 69258, started by an earlier daemon, ended (0 live)
614.8 test log.until resolved
615.1 test READ process={"pid":69258,"started_at":"2026-12-08T04:30:13.000Z","command":"...","argv":[...],"run":"run-1796704213354-853184","offset":407}
615.1 first saved conversation.json process=true
616.3 first saved conversation.json process=false
616.3 first log: agy: fake-69258-1796704213372 pid 69258 exited 0 (0 live)
```

同じ計測で、全 310 回の実行で `first` と `second` の両方が seq 1 を配送しており、`deliveries.got[0]` が `first` の配送だった回数は 277 回だった。テストの「is read on while it runs」(`second` が読み継ぐこと) の検証は、多くの場合 `first` の配送を検証していた。

### 否定した候補

| 候補 | 判定 | 根拠 |
|---|---|---|
| B: `second` 自身の保存の順序が入れ替わる | 否定 | 同一インスタンス内は `writes` で直列化される (`agy.ts:554`)。`dropGone` は `tail.read()` を待機してから `ended` へ進む (`agy.ts:1549`・`agy.ts:1554`)。計測 310 回で `second` の `process=true` の保存が `process=false` の後になった例は無い |
| C: ログの待機が別の行に一致し、`ended` の前に記録を読む | 否定 | 失敗は `process` の検証で起きており、その前の「started by an earlier daemon, ended」の検証は通過している。このログは `await this.ended()` の後に出力される (`agy.ts:1554-1558`) |
| D: `second` の `ended` の後の tail の読み取りが `process` を復元する | 否定 | `advance` は `process` が無い場合に何もしない (`agy.ts:1334-1336`)。`ended` の後に `c.tail = undefined` とし、tail は停止済み |

## 再現の試行

該当テストのみを 1 回ごとに別プロセスで実行した (`bun test packages/daemon/test/agy.test.ts -t "its end is seen by the periodic look"`、`just test` と同じ環境変数の除外)。`--rerun-each` は preload の `afterAll` が 1 回目で run の一時ディレクトリを削除するため使用できない。負荷は `yes > /dev/null` (10 CPU のマシン)。

| 対象 | 条件 | 回数 | 失敗 |
|---|---|---|---|
| 修正前のテスト | 負荷なし、逐次 | 40 | 0 |
| 修正前のテスト | `yes` 8 本 + 4 並列のループ | 300 | 1 |
| 計測用のコピー | 負荷なし | 30 | 0 |
| 計測用のコピー | `yes` 12 本 | 40 | 0 |
| 計測用のコピー | `yes` 8 本 + 4 並列のループ | 240 | 1 |

修正前のテストの失敗の出力は、2026-12-08 の失敗と同じ形 (`process` に `pid`・`started_at`・`command`・`argv`・`run`・`offset: 407` が残る) だった。

## 修正

`packages/daemon/test/agy.test.ts`:

- `is read on while it runs, and its end is seen by the periodic look without a run or status`: `first` に専用の `deliver` を渡して配送先を `second` と分離し、記録を読む前に `second.endsRecorded()` に加えて `first.endsRecorded()` を待機する
- `a turn under way at shutdown goes on, and the next daemon delivers its response`: `first` に専用の `deliver` を渡す (計測で、shutdown 後の `first` も seq 1 を配送することを確認した。記録は読まないため、`first.endsRecorded()` の待機は追加しない)

期待値・設定値 (`survivorCheckMs` 等) は変更していない。同じ describe の他のテストで shutdown 後の `first` と状態ディレクトリまたは配送先を共有するものは、`first.endsRecorded()` を待機してから検証しているか、`first` が配送・記録の検証の対象に影響しない (未完の依頼が無い、`first` に専用の `deliver` を渡している、記録を読まない) ため変更していない。

## 修正後の検証

- 修正後のテストを `yes` 8 本 + 4 並列のループで 640 回実行し、検証の失敗は 0 件。うち 1 回はプロセスの終了コードが 0 以外だったが、出力は `1 pass`・`0 fail` でエラーの表示は無かった (終了コードの値は記録しておらず、原因は未特定。終了コードを記録した後半の 320 回では 0 件)
- `just lint` は通過
- `packages/daemon/test/agy.test.ts` の全件: 56 pass、0 fail

## 未特定

- 2026-12-08 の失敗した実行が上記の経路だったか。残っていた記録の形は一致するが、その実行の 2 つのインスタンスの保存の順序は記録が無く、確定できない。coverage モードと全件実行の条件では試行していない
- 修正後の検証の 1 回で、プロセスの終了コードが 0 以外になった原因

## 結論 (2026-12-08)

テストの待機条件の不備は修正済みとして close する。終了コードが 0 以外になった 1 回は、出力に失敗もエラーも無く、終了コードを記録した後半の 320 回では再現していないため、追跡を終える。再び発生した場合は、終了コードと stderr を記録して新しい issue にする。

## 関連

- 本番の daemon の入れ替わりで同じ上書きが起きうるか: `2026-12-08-agy-old-daemon-writes-after-successor-load.md`
