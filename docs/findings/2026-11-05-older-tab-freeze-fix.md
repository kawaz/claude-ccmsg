# older 読了後の画面内タブ切替フリーズ: 原因の切り分け、v0.213.0 修正の検証、スクロール位置保持の統合

- Date: 2026-11-05
- 前提: [Timeline の older を先頭まで読んだ時のタブの重さの計測](2026-11-05-older-tab-freeze.md) の続編。v0.213.0 で導入された修正（scroll イベントで位置を記録し、画面遷移時に要素を読まない）の背景はそちらの §3 を参照
- 対象: Chrome for Testing 1243（playwright の Chromium、headless）および playwright の WebKit（headless）、1280x900
- 比較したビルド:
  - 修正前: v0.212.1（画面遷移直前に `querySelectorAll("*")` の全要素の `scrollTop` / `scrollLeft` を読む `capture`）
  - 修正後: v0.213.0（view root の capture phase の scroll イベントで位置を記録し、再表示時に書き戻す）
  - 統合後: v0.213.0 の上で、保持セッションの表示を sid 順に描画して DOM 移動をなくし、位置の記録と書き戻しを削除した版（`sessionViewMountOrder`）
- 方法:
  - 実 daemon の URL（`/s/b4f3e54c-…/timeline/head`、transcript 11 MB）を読み取り専用で開いた。older を先頭まで押下し、画面内タブ（Terminal / Files / Status）をクリックした。修正前は実 daemon v0.212.1 時に、修正後は v0.213.0 更新後に同手順で計測した
  - 同一条件でビルドを入れ替えて比較するため、隔離 daemon（verify skill の手順、`HOME` も一時ディレクトリ）の `$HOME/.claude-fixture/projects/` に同じ transcript のコピーを配置し、localStorage の pin で開いた（peer がないため Terminal タブは非表示。Files / Status で計測）
  - long task は PerformanceObserver、CPU 内訳は CDP Profiler で取得した。WebKit は long task を取得できないため、クリックから次描画までの時間で計測した
  - スクロール位置保持は隔離 daemon に transcript コピーを 3 本（A / B / C）置いて確認した。A の TL で fold を開き、内部の横スクロール要素（`pre.md-code`）の `scrollLeft` を 29 に設定してセッション・タブ間を往復した後の値を読み取った

## 結果の要約

- 修正後は kawaz の手順（older で読み切る → 画面内タブをクリック）でフリーズしない。実 daemon でのクリック応答時間は Timeline → Terminal が 108,748 ms → 265 ms、Files が 109,881 ms → 267 ms、Status が 102,170 ms → 165 ms に短縮された
- フリーズは次の 2 要因が重なって起きていた:
  - 画面遷移のたびに全要素の `scrollTop` を読み取る処理があった
  - Chromium では閉じた `<details>`（Timeline の fold）内の要素の `scrollTop` を読むたびに document 全体の layout が発生する（先頭まで読んだ TL で 1 回 85 ms。それ以外の要素は 3,000 回で 2 ms）
  - 閉じた fold 内の要素が 1,188 個あるため、85 ms × 1,188 ≈ 100 秒に達していた。WebKit では 1 回 0.15 ms のためフリーズしない
- 修正後も別セッション経由で戻った際、復帰時点で非表示タブにあるスクロール要素の位置が 0 に戻るケースが残っていた（例: A の TL 内をスクロール → A の Status → B → A の Status → A の Timeline）。修正前からあった挙動であり修正による退行ではない。統合後ではこのケースも保持された（§4）
- 統合後のタブ切替・セッション切替の所要時間は v0.213.0 と同等水準（§6）。セッション復帰時の long task 合計のみ Chromium で約 250 ms 増加した

## 1. 修正前の再現（実 daemon、v0.212.1、Chromium）

| 操作 | DOM ノード | クリック応答まで | 最長 long task |
|---|---|---|---|
| 初回読み込み (head) | 2,660 | — | 75 ms |
| older 2 回（先頭） | 14,770 | — | 371 ms |
| Timeline → Terminal | 14,736 | 108,748 ms | 108,294 ms |
| Terminal → Timeline | 14,773 | 802 ms | 731 ms |
| Timeline → Files | 15,317 | 109,881 ms | 109,587 ms |
| Files → Timeline | 15,317 | 672 ms | 615 ms |
| Timeline → Status | 15,559 | 102,170 ms | 102,058 ms |
| Status → Timeline | 15,559 | 971 ms | 614 ms |

Timeline → Terminal の 110 秒のプロファイルでは、自己時間 108,057 ms が bundle 内の 1 関数に集中していた。該当箇所は SessionView の `capture`（`BEFORE_NAVIGATION_EVENT` の listener、呼び出し元は `dispatchEvent`）だった。他タブから Timeline へ戻る方向が軽いのは、他タブ表示中は TL パネルが `display: none` であり、内部要素を読んでも layout が不要なためである。

## 2. 1 回の `scrollTop` 読み取りコスト（閉じた details 内外）

先頭まで読んだ状態で、表示中セッションの要素を「閉じた `<details>` の中（summary を除く）」と「それ以外」に分けて `scrollTop` 読み取り時間を計測した（実 daemon の URL）。

| エンジン | 閉じた details | 内部要素数 | 内部を 100 回読む | それ以外（約 1.3 万個）を 3,000 回読む |
|---|---|---|---|---|
| Chromium | 390 | 1,188 | 8,480 ms (1 回 84.8 ms) | 2 ms |
| WebKit | 390 | 1,188 | 15 ms (1 回 0.15 ms) | 0 ms |

- 読み取りごとに layout が再実行されるのは Chromium で閉じた details 内の要素を読む場合のみ。1 回あたりのコストは document サイズに比例する（head の 2,150 ノードでは修正前切替の long task は 120 ms）
- [前回 findings](2026-11-05-older-tab-freeze.md) §3 の「1 要素あたり約 26〜33 ms」は document 順に先頭から読んだ平均であり、閉じた fold 内外を区別していなかった。区別して測ると、重いのは閉じた fold 内の要素のみだった
- Chromium が閉じた details 内部をどう隠蔽しているか（`content-visibility` 相当の仕組みで読み取りごとに強制更新している等）は Chromium ソース未読のため未確認

## 3. 修正前後の比較

### 実 daemon（Chromium、older で先頭まで、DOM 約 1.48 万）

クリック応答まで (ms) / 最長 long task (ms)。

| 切替 | 修正前 (v0.212.1) | 修正後 (v0.213.0) |
|---|---|---|
| Timeline → Terminal | 108,748 / 108,294 | 265 / 113 |
| Terminal → Timeline | 802 / 731 | 651 / 590 |
| Timeline → Files | 109,881 / 109,587 | 267 / 117 |
| Files → Timeline | 672 / 615 | 596 / 548 |
| Timeline → Status | 102,170 / 102,058 | 165 / 124 |
| Status → Timeline | 971 / 614 | 607 / 556 |

### 隔離 daemon（同一 transcript のコピー）

クリック応答まで (ms) / 最長 long task (ms)。WebKit はクリックから次描画まで (ms)。

| 条件 | Timeline → Files | Files → Timeline | Timeline → Status | Status → Timeline |
|---|---|---|---|---|
| 修正前、Chromium、先頭まで (DOM 14,234) | 101,154 / 101,098 | 546 / 525 | 102,680 / 102,669 | 566 / 534 |
| 修正後、Chromium、先頭まで | 97 / 0 | 511 / 475 | 66 / 0 | 525 / 496 |
| 修正前、Chromium、head のまま (DOM 2,150) | 173 / 120 | 47 / 0 | 135 / 116 | 63 / 0 |
| 修正後、Chromium、head のまま | 72 / 0 | 51 / 0 | 50 / 0 | 47 / 0 |
| 修正前、WebKit、先頭まで (DOM 13,882) | 335 | 415 | 290 | 469 |
| 修正後、WebKit、先頭まで | 140 | 407 | 76 | 421 |

修正後に先頭まで読んだ TL から別セッション B の TL へ移ると 51 ms（long task 62 ms）、B から戻ると 954 ms（long task 519 ms）だった。修正前のセッション間移動は未計測だが、`capture` はセッション間移動の前にも実行されていた（コードで確認）。

- 残存する重さは Timeline が再表示される際の 0.5〜1 秒。プロファイルでは大半が native（layout）であり、`display: none` 解除に伴う約 1.4 万ノードの再 layout コスト。読み込み量に比例する

## 4. スクロール位置の保持

A の TL 内の `pre.md-code` の `scrollLeft` を 29 に設定し、各操作後に読み取った値。Chromium と WebKit で全欄一致した。

| 操作 | 修正前 (v0.212.1) | 修正後 (v0.213.0) | 統合後 |
|---|---|---|---|
| A 内でタブ往復 (Timeline → Status → Timeline) | 29 | 29 | 29 |
| A → B → 戻る（Timeline のまま） | 29 | 29 | 29 |
| A → B → C → A（リンク、Timeline のまま） | 29 | 29 | 29 |
| A → C → A の Status → A の Timeline | 0 | 0 | 29 |
| A の Status → B → A の Status → A の Timeline | 0 | 0 | 29 |

統合後の確認（Chromium・WebKit とも各操作後に 29 を保持）:

- A 内のタブ往復: 29
- A → B → 戻る: 29
- A → B → C → A: 29
- A → C → A の Status → A の Timeline: 29
- A の Status → B → A の Status → A の Timeline: 29（この場面で A の表示要素が DOM から外れないことを `session-view-mount-order.dom.test.ts` で固定した）

位置が 0 になっていた原因:

1. App は保持中のセッション表示（LRU、最大 3）を使用順に並べて描画するため、別セッションから戻ると該当セッションの `<main>` が DOM 内で移動する
2. 要素が DOM 内で移動すると、内部の全スクロール位置がブラウザによってリセットされる。Chromium・WebKit とも v0.212.1 から書き戻しのみ削った版で確認した（「A → B → 戻る」が 0 になった）
3. 修正前・修正後とも、書き戻しは表示が active になった瞬間に 1 回だけ実行される。その時点で非表示タブのパネル（`display: none`）内の要素に `scrollTop` / `scrollLeft` を書き込んでも反映されないため、復帰時に非表示だったタブ内の位置は 0 のまま残る

統合後ではセッション表示を sid 順に描画して DOM 内移動をなくした。祖先を `display: none` にして戻すだけであればブラウザがスクロール位置を保持する。単体ページで Chromium・WebKit とも確認済み（`scrollTop` 500 → 非表示中 0 → 再表示で 500、非表示・再表示とも scroll イベント発火なし）。そのため位置の記録も書き戻しも不要になった。

なお、Status タブ自体のスクロール位置はどのビルドでも別セッションから戻ると 0 になる（修正前の観測: 261 → 0）。これはセッション離脱時に Status 購読を停止して snapshot を破棄し、復帰時に「読み込み中」から再描画するためであり、上記の挙動とは無関係。

## 5. v0.213.0 の記録・書き戻しコードから読み取れる性質（未計測、統合で削除済み）

- 記録用 Map は active 化時に DOM から外れた要素を削除するのみ。表示中のまま TL 行が再描画されると、スクロール済み要素が外れても Map に残り、外れた subtree ごと次の active 化まで保持される
- 書き戻しは記録のある全要素に `scrollTop` / `scrollLeft` を書き込む。対象要素が閉じた fold 内にある場合、§2 と同様に Chromium で書き込みごとに layout が発生する見込み。記録対象は実際にスクロールした要素に限られるため数は少ないが、1 要素あたり約 85 ms 掛かる計算になる

## 6. 統合後と v0.213.0 の所要時間（隔離 daemon、older で先頭まで）

各 3 回計測。Timeline へのタブ戻りは「クリック応答まで (ms) / 最長 long task (ms)」。セッション戻りは、ページ内で `navigation.navigate` を呼んでから 2 フレーム後 (ms) / long task 合計 (ms)。WebKit は long task 取得不可。

| 操作 | エンジン | v0.213.0 | 統合後 |
|---|---|---|---|
| Files → Timeline（同一セッション） | Chromium | 502〜538 / 469〜500 | 500〜542 / 467〜505 |
| Files → Timeline（同一セッション） | WebKit | 399〜428 | 392〜420 |
| B → 先頭まで読んだセッション | Chromium | 674〜679 / 620〜624 | 677〜736 / 854〜909 |
| B → 先頭まで読んだセッション | WebKit | 934〜960 | 953〜999 |
| 先頭まで読んだセッション → B | Chromium | 29〜32 | 28〜29 |

- 同一セッション内のタブ戻りはどちらも書き戻しが走らないため差がない
- セッション戻りのプロファイル（各 1 回）では、v0.213.0 は書き戻しループ（`scrollTop` 書き込みによる強制 layout）に 444 ms、統合後は Timeline 末尾寄せ（`ScrollHold.toBottom`）に 450 ms かかっており、いずれも同じ layout コストが発生している。main thread 合計（idle 除く）も 959 ms と 961 ms で一致した
- 2 フレーム後までの時間は同水準だが、Chromium の long task 合計は統合後が約 250 ms 多かった（3 回とも）。v0.213.0 では layout が描画前の 1 task にまとまるのに対し、統合後は描画後の effect task に分割されて計測される。合計差がどの task に由来するかは未特定

## 設計判断への示唆

- フリーズは v0.213.0 で解消済み。実 daemon で kawaz の手順を 3 タブとも計測し、108 秒 → 0.3 秒以下を確認した
- セッションをまたぐと位置が戻らないケース（§4 の下 2 行）は修正前から存在し、原因は書き戻し方式ではなく表示要素の DOM 内移動だった。統合後は要素を動かさず、記録も書き戻しも持たない構成になった
- Timeline 再表示時の 0.5〜1 秒の遅延は、読み込み量に比例する DOM を全件保持していることに起因する。[push ごとの重さの issue](../issue/2026-11-05-timeline-push-cost-after-older.md) と同じ根本原因（読み込んだ全行を DOM として実体化保持）である
- 修正前の計測で 1 度だけ Timeline → Files 切替中に Chromium レンダラがクラッシュした（`Target crashed`）。同手順の 2 回目は 101 秒で復帰しクラッシュしなかった。クラッシュ原因は未調査

## 未検証

- Firefox（手元の playwright と Firefox のバージョンが合わず起動不可）
- 実ブラウザ（headed、拡張機能あり）および iPad Safari での同手順
- §5 の 2 点（統合により該当コード削除済み）
- §6 の long task 合計差の発生元
- 修正前のセッション間移動の所要時間
