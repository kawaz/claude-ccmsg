# iOS キーボード表示中のフローティング入力欄スワイプでページが動く問題: visual viewport 追従への転換

- Date: 2026-11-21
- 対象: ccmsg v0.302.0 の webui (`html` / `#app`、`.session-input-panel` = セッション宛入力の FAB パネル、`ModalDialog` = GLOBALS の userscript 編集ダイアログ等、`useDraggable`)。計測は Playwright 1.66 の WebKit (Safari 27.2 相当) と Chromium (いずれも headless)
- 動機: kawaz の iPad Safari で、ソフトウェアキーボード表示中に FAB パネルの textarea 内で上スワイプすると、ページ全体が指に追従して動き (上端の `#topbar` が画面外へ消える)、textarea のキャレットが文字位置からずれて描画された。userscript 編集ダイアログでも同様の現象が発生した。v0.302.0 では `touchmove` の既定動作を止める JS で抑止したが、textarea の範囲選択ハンドル (両端の丸) が動かせなくなる副作用が出た (kawaz 実機確認)
- 方法: 隔離 daemon に試験用 config dir (`sleep` の pid による `sessions/<pid>.json` と 30 往復の transcript) を読み込ませ、`/s/<sid>` を開いて計測した。修正前は `main` (v0.302.0) の jj workspace の daemon、修正後は作業コピーの daemon で同一 fixture を使用した。画面サイズは iPad 11 インチ縦 (834x1194)・横 (1194x834)・iPhone (430x932) を `isMobile` + `hasTouch` + DPR 2 で、加えて横サイズのデスクトップ条件で計測した。headless では実キーボードを出せないため、`addInitScript` で `window.visualViewport` をモック (テストから高さと `offsetTop` を操作し、`resize` / `scroll` を発火) してキーボード表示状態を再現し、配置は実エンジンのレイアウトで計測した

## 原因 (層ごとの挙動)

1. 動いているのは背景要素ではなく visual viewport そのもの。iOS Safari はキーボード表示時も layout viewport (初期包含ブロック。`100dvh` や `position: fixed` の基準) を縮小せず、visual viewport だけを縮小し、文書内での移動を許可する。ダイアログの modal (`inert`) は背面のイベント反応を止めるだけで、viewport の移動は止めない
2. 移動可能幅は「初期包含ブロックの高さ − visual viewport の高さ」であり、文書の中身サイズや `overflow: hidden` では消せない。WebKit bug 240860 (NEW) で Simon Fraser は「visual viewport が小さいときは拡大時に閉じ込められないようスクロールを許可しているが、文書全体へ許可してしまっている。理想は layout viewport 内のみ」と述べている。外部観測 (`leaperone/vibeface` PR #95 の iOS 26.5 Simulator プローブ) では、キーボード表示時に `visualViewport.height=377 offsetTop=337 scrollY=337` となり、アプリ高さを 377 に縮めても文書高さは初期包含ブロックの 714 のままだった。そのため高さだけ合わせた版では「アプリが文書上端に残り、visual viewport 内に空白が出る」結果になった。`meta/astryx` issue #10718 (iOS 26.2 Simulator) でも `innerHeight + offsetTop` が初期包含ブロックの 714 に保たれると報告されている
3. iOS 27 でも、キーボード表示中は「スクロール不可領域から開始したスワイプ」が文書全体をパンする (WebKit bug 332417、2026-11-19、NEW: `html, body { overflow: hidden }` で溢れていない文書上の、溢れていない textarea・非スクロール要素・toolbar からのスワイプ。スクリプトで戻すと指追従パンと競合して揺れる)
4. フローティング層上のスワイプを層内で止める CSS は存在しない。`overscroll-behavior` は仕様上、溢れていないスクロールコンテナにも効くが、WebKit は溢れている要素でしか効かせない (bug 176454 comment 62)。`touch-action` の適用範囲はタッチ要素から最寄りスクロールコンテナまでであり、textarea は自身がスクロールコンテナのため溢れの有無で切り替えられない
5. フローティング層 (FAB・パネル) は `position: fixed` で layout viewport 下端に配置されていたため、キーボード表示時にキーボード背面へ隠れていた。visual viewport が移動すれば、層は visual viewport に対してずれて動く

## v0.302.0 の修正で外した点・残した点

- `touchmove` の既定動作を止める処理 (`useContainTouchPan`) は、viewport 移動 (原因 1) ではなくタッチジェスチャ自体を無効化していたため、textarea の範囲選択ハンドルのドラッグまで止まっていた。これを削除した
- 「原因 2 の移動を止めればキャレットずれも解消する」という方針は、JS でジェスチャを取り消す以外に手段がないという前提に立っていた。visual viewport の移動自体は止めず、画面側を visual viewport に追従させれば、移動しても画面と表示領域がずれない
- 残した CSS: `html { overflow: hidden; overscroll-behavior: none }` (キーボード非表示時の文書スクロールとラバーバンド抑止) およびフローティング層子孫の `overscroll-behavior: contain` (溢れている textarea やダイアログ本文が端に到達した後のスクロール連鎖抑止)。いずれもジェスチャを取り消さないため選択操作を阻害しない

## 修正内容 (構造)

パン自体は抑止できない (抑止する CSS がなく、JS でのジェスチャ取り消しは選択ハンドルを壊す)。そこで iOS による visual viewport 移動は許容したまま、画面 (`#app` とフローティング層) を visual viewport に追従させる構造へ変更した。根拠は WebKit bug 240860 (キーボード表示中は `overflow: hidden` を無視して文書全体へのスクロールを許可)、bug 332417 (iOS 27 でも非スクロール領域からのスワイプが文書全体をパンし、スクリプトでの巻き戻しは揺れる)、および `vibeface` PR #95 の iOS 26.5 Simulator 観測 (高さ合わせのみでは空白が生じ、`offsetTop` 追従で解消)。

- 画面を visual viewport に追従させる (`packages/webui/src/client/visible-area.ts`、`App` から `useVisibleAreaFit` で購読): `visualViewport` の `resize` / `scroll` を Effect で購読し、キーボード表示中 (ピンチ拡大していないにもかかわらず、visual viewport が初期包含ブロックより狭いか下方へずれている間) に限り、`:root` に `--visible-top` (`offsetTop`)、`--visible-height` (visual viewport 高さ)、`--visible-bottom` (キーボード被覆高さ、初期包含ブロック基準) を設定する。キーボード非表示時やピンチ拡大中は設定せず (設定済みなら削除)、CSS 既定値のままにする
- `#app` を `position: fixed; top: var(--visible-top, 0px); height: var(--visible-height, 100dvh)` とし、visual viewport の位置・高さ双方に追従させる (高さだけでは原因 2 の空白が生じる)
- `#app` に `contain: layout` を指定する。これにより配下の `position: fixed` 要素 (FAB・パネル・TL つまみ・画像 lightbox・メッセージメニュー) の包含ブロックが `#app` となり、キーボード表示時は visual viewport (= キーボード上端まで) に配置される。キーボード非表示時は `#app` が画面全体と一致するため配置は変わらない
- dialog は top layer のため `#app` の外 (layout viewport 基準) に置かれる。`.modal-dialog { inset-block: var(--visible-top, 0px) var(--visible-bottom, 0px) }` と、`max-height` および狭幅時の `height` を `--visible-height` で visual viewport に合わせる。広幅では visual viewport 中央、狭幅では visual viewport 全体へ配置される
- `useDraggable`: 位置計算を包含ブロック (fixed 要素の `offsetParent`、ここでは `#app`) からの距離基準に改め、その範囲内へ clamp する (visual viewport の offset 加算は廃止。包含ブロック自体が visual viewport になったため二重計上になる)。移動後に包含ブロックが縮んだ場合 (キーボード出現時) は `ResizeObserver` で範囲内へ再調整する。未移動時は CSS の `right` / `bottom` により包含ブロックへ自動追従する
- `window.scrollTo(0, 0)` で visual viewport を戻す方式は採用しない。原因 3 の通り、指操作中のパンと競合して揺れるためである。iOS がフォーカス中の入力欄を見せるため visual viewport を下へずらした場合 (`offsetTop > 0`) も、`#app` が追従するため戻す必要がない

## 修正前後比較 (headless)

キーボード非表示時。修正前 (`main`) と修正後で、WebKit・Chromium の全 4 サイズとも一致 (配置は `clientRect`、小数 1 桁):

| 項目 | 834x1194 | 1194x834 | 430x932 |
|---|---|---|---|
| `#app` 上端 / 高さ | 0 / 1194 | 0 / 834 | 0 / 932 |
| 文書の `scrollHeight` / `clientHeight` | 1194 / 1194 | 834 / 834 | 932 / 932 |
| `--visible-*` | なし | なし | なし |
| 開いたパネル下端 (WebKit) | 1174.8 | 814.8 | 912.8 |
| テスト用 `.modal-dialog` 上端〜下端 (WebKit) | 534.4〜659.6 | 354.4〜479.6 | 0〜932 |

- `position: fixed` 要素すべての rect も修正前と同一 (WebKit・Chromium、834x1194 / 1194x834 の `.tl-auto-open-float`・`.session-input-fab`)。差異は `#app` 自身が `fixed` になった点のみ

キーボード表示時 (`visualViewport` モックで高さを 40% 削減)。`#app` の位置は WebKit・Chromium で一致:

| 状態 | 834x1194 | 1194x834 | 430x932 |
|---|---|---|---|
| visual viewport (`offsetTop`=0) | 0〜716 | 0〜500 | 0〜559 |
| `#app` 上端〜下端 | 0〜716 | 0〜500 | 0〜559 |
| パネル (WebKit) | 444.1〜696.8 | 228.1〜480.8 | 272.1〜539.8 |
| visual viewport (`offsetTop`=120) | 120〜836 | 120〜620 | 120〜679 |
| `#app` 上端〜下端 | 120〜836 | 120〜620 | 120〜679 |
| パネル (WebKit) | 564.1〜816.8 | 348.1〜600.8 | 392.1〜659.8 |
| dialog (WebKit) | 415.4〜540.6 | 307.4〜432.6 | 120〜679 |
| キーボード終了後の `#app` / `--visible-*` | 0〜1194 / なし | 0〜834 / なし | 0〜932 / なし |

- パネル・dialog はいずれの条件でも visual viewport 内 (キーボード上) に収まった。Chromium でも同様 (パネル高さのみ描画差で 12px 異なる)
- パネルのドラッグ移動 (Chromium、デスクトップ、visual viewport 120〜620): (-30, -40) ドラッグするとちょうど同量移動し、始点ジャンプなし。下へ 2000px 引いても下端は `#app` の下端 620 で停止
- 移動済みパネル (下端 804.8) の状態でキーボードを表示 (Chromium): パネルが `#app` 内へ移動して下端 500 になり、`offsetTop=120` では下端 620 (= visual viewport 下端) となる
- 実 `visualViewport` (モックなし): Chromium でピンチ拡大 (CDP `Input.synthesizePinchGesture`、scale 2、`offsetTop` 300) しても `--visible-*` は設定されず、`#app` は 0 / 1194 を維持した。WebKit・Chromium でウィンドウ高さを 1194 → 700 に変えると、`#app` は 0 / 700 (`100dvh` 追従、`--visible-*` なし)
- headless WebKit ではデスクトップサイズでのマウス click / drag による FAB 展開・パネル移動ができなかった (修正前 `main` でも同様で、パネルドラッグで閉じてしまう)。WebKit のドラッグ挙動は未計測

## viewport の meta (`interactive-widget`)

- `interactive-widget=resizes-content` はキーボード表示時に layout viewport ごと縮小する指定である。これが機能すれば visual viewport と layout viewport が一致し、`offsetTop` が 0 かつ高さが初期包含ブロックと等しくなるため、`visibleAreaOf` は `null` を返して `--visible-*` を設定しなくなる (CSS 既定の `100dvh` がそのまま縮小後 layout viewport に合う)。Chrome 108+ / Firefox 132+ が対応済み
- Safari: WebKit bug 259770 (RESOLVED FIXED) comment 11 (Apple の Tim Nguyen、2026-11-06) によると実装は iOS 27.3 beta であり、27.2 には入っていない。27.3 beta でも `resizes-content` 指定時に入力欄がキーボードに隠れる報告がある (同 bug comment 13)
- 公開版 Safari が未対応のため追加を見送った (`interactive-widget` 選定判断基準日: 2026-11-21)。Safari 27.3 リリース後に `resizes-content` を試験導入し、iPad でキーボード表示中の `visualViewport.offsetTop` が 0 を維持して `--visible-*` が書かれなくなれば `visible-area.ts` を削除できる

## iPad 実機での確認手順

1. Safari で webui を再読み込みする (旧 CSS / JS が残らないよう topbar の再読み込みボタンまたはアドレスバーから再読み込み)
2. セッションを開き、右下の + (FAB) を押してパネルを開く。textarea をタップしてソフトウェアキーボードを表示する (textarea は 1〜2 行程度)
   - 期待結果: パネルがキーボード直上に配置され (下端が隠れない)、`#topbar` が画面上端に見えている
3. textarea 内で上下にスワイプする
   - 期待結果: 画面 (`#topbar`・TL・パネル) が表示範囲から外れない。iOS のパンに一瞬遅れて追従する揺れが生じる可能性 (未検証) があるため、その程度も確認する
   - キャレットが文字位置に正しく描画されたままになっている
4. textarea に 20 行ほど入力して内部スクロール可能な状態にし、同様にスワイプする
   - 期待結果: textarea 内部がスクロールする
5. パネル内のボタン (送信等) や宛先 select 上から開始したスワイプでも、画面が表示範囲から外れないことを確認する
6. パネルの枠 (textarea 外の余白) をドラッグして移動できること、およびキーボード表示中はキーボード背面へ入らず上端で止まることを確認する
7. textarea 内で長押ししてキャレット移動・文字選択を行い、両端の選択ハンドル (丸) をドラッグして選択範囲を伸縮できることを確認する (v0.302.0 で壊れていた箇所)
8. キーボードを閉じる (キーボードの閉じるボタンまたはパネル外タップ)
   - 期待結果: 画面が元の高さに戻る (TL が画面下端まで、FAB / パネルが画面右下)
9. パネルを画面下方へ移動してから textarea をタップしてキーボードを表示する
   - 期待結果: パネルがキーボードの上へ収まる
10. GLOBALS を開き、userscript の edit からダイアログを開く。textarea をタップしてキーボードを表示し、手順 2〜8 と同様に確認する (ダイアログがキーボード上に収まり、選択ハンドルが動作すること)
11. キーボードを閉じた状態で、topbar やサイドバー見出しなどの非スクロール領域を上下スワイプする
    - 期待結果: ページ全体がバウンス (ラバーバンド) しない
12. 二本指でピンチ拡大したまま textarea をタップしてキーボードを表示する
    - 拡大中は visual viewport 追従を行わない (拡大のたびに再レイアウトされるのを避けるため)。キーボード上に入力欄が見えるか、拡大解除後に元配置へ戻るかを確認する

## 実機確認結果

- v0.302.0 (スワイプ抑止 JS): 手順 1・2・4 は OK だったが、範囲選択の両端ハンドルを動かせなかった (kawaz、iPad、2026-11-21)
- v0.303.0 (visual viewport 追従構造): 範囲選択ハンドルが動作するようになった。スワイプ中の画面揺れも気にならず、キーボード終了後に元の高さへ戻り、userscript ダイアログでも同様に動作した (kawaz、iPad、2026-11-21)

## 残課題・留意点

- visual viewport 移動自体 (原因 2・3) は止めていない。`#app` が追従するため表示は維持される見込みだが、iOS のパンは別スレッドで描画され `visualViewport` の `scroll` イベントは後着するため、高速スワイプ中に一瞬遅れて揺れる可能性がある (未検証。実機手順 3 で確認)
- ピンチ拡大中のキーボード表示時は追従を行わない (手順 12)。その間の配置は修正前と同一
- 文書に `overscroll-behavior: none` を設定しているため、ブラウザ標準の pull-to-refresh が効かなくなる可能性がある (未検証)。再読み込みは topbar の再読み込みボタンを使用する
- キャレットずれが visual viewport 移動起因だったか (WebKit bug 176896 と同型か) は実機未確認
- メッセージメニュー (`.tl-msg-menu`、anchor positioning) の基準が `#app` に変わった。キーボード非表示時は `#app` が画面と同一サイズのため配置は変わらない見込みだが、本 fixture では `☰` が出ず未計測
- 一次資料: WebKit bug 240860 / 332417 / 176454 / 259770 (`bugs.webkit.org`)、`leaperone/vibeface` PR #95、`meta/astryx` issue #10718 (GitHub、iOS 26 Simulator 観測値)。`useDraggable` が依存する `offsetParent` は、headless の WebKit・Chromium において、`contain: layout` の祖先配下にある fixed 要素ではその祖先を、該当祖先がない fixed 要素では `null` を返すことを確認した (仕様文言との突き合わせは未確認。happy-dom は `undefined` を返すため `null` と同等に扱う)
