# Timeline の older を先頭まで読んだ際のタブ負荷計測

- Date: 2026-11-05
- 対象: ccmsg v0.212.0 の webui、playwright の Chromium（headless）および WebKit（headless）
- 動機: kawaz 2026-11-05 の報告。older を何度か押下（先頭まで読み込む等）すると高確率でタブがフリーズする。再現手順: older で先頭まで読み切る → この時点ではスクロールは正常 → Terminal や画面内の別タブ（Files / Status 等）をクリックした瞬間に完全に固まる
- 方法:
  - 隔離 daemon（verify skill の手順）に Messages API モックで動く試験セッションを置き、個人面の大きな transcript のコピーを resume した（58 MB の 1 本と、49 MB の 1 本を `--fork-session` した 17 MB の 1 本）
  - playwright で TL を開き older を先頭まで押下した。押下ごとに DOM ノード数、`performance.memory.usedJSHeapSize`、long task（PerformanceObserver）を記録し、CDP Profiler で CPU 内訳を取得した。内訳を読むため、計測時のみ webui bundle を minify せずビルドした（確認後に復元）
  - 先頭まで読んだ状態で対象セッションに短い turn（Bash を 1 回使用）を 3 回連続実行し、その間の long task を合計した。比較のため初回読み込みのみの状態でも同じ 3 turn を流した

## 判明した事実

### 1. older を先頭まで読み込むまで

17 MB（Chromium）:

| older の回数 | DOM ノード | JS heap | 押下から描画開始まで | その回までの最長 long task |
|---|---|---|---|---|
| 1 | 6,073 | 34 MB | 411 ms | 183 ms |
| 2 | 8,035 | 57 MB | 411 ms | 183 ms |
| 3 | 23,879 | 94 MB | 597 ms | 1,411 ms |
| 4 (先頭) | 24,533 | 125 MB | 1,496 ms | 1,411 ms |

58 MB（Chromium）は 12 回で先頭に到達した。DOM ノード 14,860、JS heap は 150〜430 MB の間を上下し（GC タイミング依存）、押下から落ち着くまで 0.2〜1.8 秒だった。WebKit（17 MB）も 4 回で先頭に到達し、DOM ノード 23,959、1 回の描画の最大間隔は 1.4 秒だった。

- どちらのエンジンでも、先頭まで読み込む操作自体ではタブはフリーズしなかった
- 58 MB で 1 度、先頭読了直後の計測が 77〜79 秒停止したが、Profiler では計測側コード（全 button を `innerText` で探索する処理）が原因だった。`innerText` は強制 layout を起こすため 2 万ノードの TL ではこれだけで固まる。`textContent` に変更すると再現せず、webui 自身の long task ではなかった

### 2. 先頭まで読んだ状態で turn が流れた時

17 MB、3 turn（約 13 秒）:

| 状態 | DOM ノード | long task 件数 | 最長 | 合計 |
|---|---|---|---|---|
| 初回読み込みのみ (head) | 402 | 0 | 0 ms | 0 ms |
| older で先頭まで | 24,533 | 34 | 1,314 ms | 17,685 ms |

- 先頭まで読んだ TL では、live tail の push 1 回ごとに 150 ms〜1.3 秒の long task が発生し、3 turn の間に main thread が計 17.7 秒ブロックされた。turn が続く限りこの状態が継続するため、活発なセッションを表示しているとタブはほぼ無応答になる
- 同じ状態で `.tl-lines > .tl-line` に `content-visibility: auto` を適用しても（playwright で style を追加）改善しなかった（23 件、最長 2,730 ms、合計 19,717 ms）

CPU 内訳（先頭まで読んだ状態で 3 turn を流した 14 秒間、自己時間）:

| 箇所 | 時間 |
|---|---|
| `(program)`（layout・style 等の native） | 8,288 ms |
| `useStickToBottom` の `measure`（`scrollHeight` 読み取り = 強制 layout） | 2,728 ms |
| `MarkdownView` の `parseMarkdownDocument` 以下（合計時間） | 1,426 ms |
| `ScrollHold.toBottom`（合計時間） | 715 ms |

### 3. 読み切った後の画面内遷移によるフリーズ（kawaz の手順）

17 MB を older で先頭まで読み込み（DOM ノード 46,640）、Files タブのリンクをクリックした。playwright-core を直接使い、クリック後にページへ式を評価させて応答時間を計測した。フリーズ中の JS 実行位置は事前に Debugger を有効化して `Debugger.pause` で取得した。

| | クリックからページ応答まで | フリーズ中の stack |
|---|---|---|
| 修正前 | 60 秒超で無応答（Profiler 停止も 30 秒で返らない） | `capture` (SessionView) ← `navigation.ts` の `BEFORE_NAVIGATION_EVENT` dispatch（3 回中 3 回同一） |
| 修正後 | 335 ms（`/files` へ遷移完了） | — |

- 原因: SessionView は再表示時にスクロール位置を復元するため、画面内遷移（タブ切替、別セッションへの移動）のたびに `BEFORE_NAVIGATION_EVENT` で view 内の全要素（`querySelectorAll("*")`）を走査し、各要素の `scrollTop` / `scrollLeft` を読み取っていた
- `scrollTop` 読み取りは強制 layout を伴う。読み切った TL では 1 要素あたり約 26〜33 ms かかり（先頭 100 要素で 2.6 秒、1,000 要素で 32.7 秒、3,000 要素で 53.9 秒）、view 内の約 2.5 万要素を読み終えるまで main thread が解放されない
- 修正方針: 位置は要素の scroll イベント（view root の capture phase で監視）から記録して保持し、遷移時には要素を読まない。再表示時に保持要素のうち DOM に残存するもののみ位置を復元する

## 設計判断への示唆

- 負荷の根源は「読み込んだ量に比例する DOM を全件実体化保持している」点にある。push ごとの layout（scroll 位置計測と末尾追従）と markdown 再 parse が読み込み量に比例して重くなる
- kawaz の報告した「固まって死ぬ」事象は §3（読み切り後の画面内遷移）であり、遷移時の全要素 `scrollTop` 読み取りが原因だった。修正後は 335 ms で遷移する
- §2 の push ごとの負荷は別途残存する（読み込み量に比例する全 DOM 保持による）

## 未検証

- 実ブラウザ（headed、拡張機能あり）および iPad Safari での同計測
- LRU が複数の大型 TL を非表示保持している際のメモリ消費
- push ごとに `MarkdownView` の parse が既存行でも再実行されているか（新規行のみか）。`useMemo` の deps に毎回変化する値があるかは未確認
