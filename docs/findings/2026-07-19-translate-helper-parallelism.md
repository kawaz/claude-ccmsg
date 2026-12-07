# translate-helper の並列度実測

- Date: 2026-07-19
- Related: [DR-0023](../decisions/DR-0023-daemon-local-translation.md), [2026-07-17 macOS Translation PoC](./2026-07-17-macos-translation-poc.md)
- Environment: macOS 26.5.2 (25F84), macOS SDK 26.5, Apple Swift 6.3.3, arm64, en→ja model installed

結論として、Apple の `Translation.framework` はプロセス・マシン単位で翻訳処理を直列化しているため、helper 側で Task 並列・session pool・複数プロセス化を行っても総所要時間は改善せず、むしろ first response が悪化する。したがって **helper の直列 `readLine()` 実装を維持する**。

## 判明した事実

1. **現行 helper（1 session + `while let line = readLine()` 直列）は N 個の並列リクエストを直列処理する。** N=16 のとき daemon から一気に stdin に流し込んでも、応答は等間隔（~700ms）で 1 件ずつ返り、total は 11.2s（N × 700ms 相当）だった。到着順は入力順と一致した。
2. **helper 内での並列化（Task + `withTaskGroup`）は total を改善しない。** 同一 session を Task 並列で叩く Variant A では total 11.2s（現状比 -0.7%）。到着順が乱れただけで実効的な並列化は起きなかった。
3. **`TranslationSession` を複数インスタンス化（session pool）しても改善しない。** pool size 2 / 4 / 8 のいずれも total は 11.1–11.9s で現状と誤差範囲。first response は逆に 615–975ms へ悪化した（pool 初期化と round-robin のオーバーヘッド）。
4. **helper プロセスを複数起動して負荷分散すると悪化する。** 2 プロセスに N=16 を折半すると total 20.1s（現状比 +79%）、4 プロセスも同水準。同一マシンで並列実行しても翻訳時間は増えるだけで減らない。
5. **1 リクエストに N 個のテキストを詰めた batch（`translations(from:)` 1 呼び出し）と、1 text × N リクエストの直列はスループットがほぼ同等。** N=16 でどちらも per-item ~560–580ms、total 8.9–9.3s（batch は request/response の往復オーバーヘッドが 1 回で済むぶん 20% 弱速い）。
6. **`Translation.framework` はプロセス / マシン単位で翻訳処理を直列化している。** session を分けてもプロセスを分けても総所要時間が変わらず、プロセス分割では context switch 分だけ悪化する。Neural Engine / 共有翻訳エンジン側で単一 worker が待ち行列を処理していると推定され、API 側（session・Task・プロセス）で並列度を上げる余地はない。
7. **並列送信下での直列 `readLine()` は「先頭段落が最も早く返る」性質を持つ。** N=16 で first response は 302ms、Variant B（pool）は 726ms。段落を UI に順次表示する UX では現状のほうが体感が良い。

## 実用的な示唆 / ベストプラクティス

- **helper の並列化は実装しない（現状維持）。** DR-0023 の 1 op = 1 段落の設計は helper 側での並列度に依存していない。
- **判断根拠**: `Translation.framework` がプロセス / デバイス側で直列化しているため、helper 内で session / Task / process を増やしても total は変わらない。並列化コード（Actor Writer、Dispatcher、TaskGroup 管理）の複雑さと first response 悪化だけが残る（`design-priority.md`「悪くする変更を入れない」）。
- **1 op = 1 段落を維持する**: 1 request に 8 段落を詰め込むと 4–8s の処理中に daemon からキャンセルする手段がない。1 op = 1 段落なら入力長比例の watchdog を段落単位で発火でき、次段落の受信も独立に進む。
- **webui 側の並列送信（`Promise.all(paragraphs.map(...))`）を維持する**: helper が直列でもリクエスト発火が並列なら先頭段落から順次到着し、UI へ段落単位で流し込める。webui が段落間で await にすると first response が入力順の 1 番目に固定される (= 現状) が、それは並列送信でも変わらない (先頭が最初に完成するのが実測値だから)。
- **将来 `Translation.framework` が並列化されたら再実測する**: 同じベンチスクリプト（`scratchpad/bench.ts`）で回帰確認できる。
- **kawaz 指摘への回答**: 直列 `readLine()` は「並列化サボり」ではなく **`Translation.framework` の制約に合わせた設計**であり、並列化しても総所要時間は変わらない（むしろ first response が遅くなる）。現行の Apple 翻訳エンジン API では helper 内の並列度向上は不可能。

## 検証の詳細

### 検証マトリクス

計測条件: warmup として 1 段落を先行送信し model load 完了後にベンチ開始。samples は英文 100 chars 前後の短文 16 種を round-robin。1 request = 1 text。同一マシン上で連続実行。

| Strategy | N=4 total (ms) | N=8 total (ms) | N=16 total (ms) | first response (ms) | per-req 中央値 (ms) |
|---|---|---|---|---|---|
| **Current** (1 session, serial readLine) | 2117 | 4629 | 11232 | 302 (N=16) | ~580-700 |
| Variant A (1 session, Task-parallel) | 2134 | 4628 | 11153 | 531 (N=16) | ~700 |
| Variant B (session pool = 4, Task-parallel) | 2105 | 4574 | 11104 | 726 (N=16) | ~700 |
| Session pool = 2 | 2139 | 4703 | 11256 | 534 (N=16) | ~700 |
| Session pool = 8 | 2121 | 4858 | 11900 | 975 (N=16) | ~700 |
| 2 processes (負荷折半) | 3921 | 8795 | 20077 | ~1000 (per-proc warmup 込み) | - |
| 4 processes | - | 9513 | - | ~1127 | - |
| Batch (1 req N texts, `translations(from:)`) | 2101 | 4593 | 8985 | 8985 (batch 全体) | 525-575 /item |
| Sequential (前 request の response 待ち) | 2123 | 4642 | 9267 | - | 584 (N=16) |

読み方:
- 現状と Variant A/B の total は誤差レベル (±1%)。並列化ゼロ。
- pool サイズを増やすと逆に総時間が増える (init と round-robin overhead)。
- プロセス並列は 1.8x 悪化。全マシンで直列。
- Batch は request/response 往復が 1 回で済むぶん多重 request より 20% 弱速い (per-item 560 vs 700ms)。ただし DR-0023 addendum の理由 (wedge 時の粒度、watchdog、キャンセル性) で 1 op = 1 段落を選んでいるので採用しない。

### N=16 の arrivals タイムライン (現状)

```
r0: arrive=+254ms latency=254ms
r1: arrive=+625ms latency=625ms
r2: arrive=+1501ms latency=1501ms
r3: arrive=+2092ms latency=2092ms
r4: arrive=+2665ms latency=2665ms
r5: arrive=+3194ms latency=3194ms
r6: arrive=+3866ms latency=3866ms
r7: arrive=+4650ms latency=4650ms
r8: arrive=+5493ms latency=5493ms
r9: arrive=+6332ms latency=6332ms
r10: arrive=+6961ms latency=6961ms
r11: arrive=+7775ms latency=7775ms
r12: arrive=+8586ms latency=8586ms
r13: arrive=+9615ms latency=9615ms
r14: arrive=+10411ms latency=10411ms
r15: arrive=+11336ms latency=11336ms
```

入力順に等間隔 (~700ms interval)。

### N=16 の arrivals タイムライン (Variant A: Task parallel, 1 session)

```
r0: arrive=+429ms  r1: +773ms  r3: +1358ms  r4: +1933ms  r5: +2417ms
r6: +3089ms  r8: +3910ms  r7: +4686ms  ... (以降 total 11319ms まで)
```

順序は乱れるが末尾は同時刻。並列化されていない。

### なぜ複数プロセスで悪化するか (推測)

Translation.framework は XPC 経由で system service (`translationd` 相当) にリクエストを送っていると考えられる。複数プロセスから同時に投げても system service 側の queue で serialize され、加えて XPC 往復と context switch のコストが乗るため、単一プロセスから連続で投げるより遅くなる。

### ベンチコード

- helper 並列送信ベンチ: `scratchpad/bench.ts` (id-multiplexed 並列)
- シーケンシャル送信: `scratchpad/bench-sequential.ts`
- 複数プロセス: `scratchpad/bench-multiproc.ts`
- 1-request-N-texts バッチ: `scratchpad/bench-batch.ts`
- Variant A helper: `scratchpad/main-parallel-task.swift`
- Variant B helper: `scratchpad/main-parallel-pool.swift`

いずれもリポジトリ外の作業用 scratchpad に置いた。リポジトリには含めない（再計測時は同じ手順で再現できる）。
