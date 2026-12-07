# DR-0069: モバイル幅でセッションタブの左ペインを sessions と同じ左スワイプで隠す

- Status: Accepted (2026-11-30、kawaz) — ✅ 実装済み (webui の `App.tsx` の `#layout` の `data-sidebar-away`、`layout-mode.ts` の `scrolledToEnd`、`PaneTreeToggle.tsx` の `usePaneHideOnScrollEnd`、`TimelinePanes.tsx` / `FilesPanes.tsx` の `.session-panes` の scrollend、app.css の 720px の @media の `.session-panes` の横スクロールの箱)
- Date: 2026-11-30

## Context

セッションの Timeline タブのエージェント一覧および Files タブのファイルツリー (左ペイン、`session-pane-tree`) は、セッションヘッダの ☰ とペイン下部の非表示ボタンで出し入れする ([DR-0025](./DR-0025-workflow-drilldown.md) §6)。開閉状態は store の `paneTreesOpen` で持ち、ウィンドウ単位 (sessionStorage) で記憶する。モバイル幅では、左ペインを表示中も本文 (TL、ファイルビューア) は画面幅いっぱいのまま保ち、左ペインをその左側に配置して、本文の右端が左ペイン幅ぶん画面外へはみ出すレイアウトになっている (同 §6)。

モバイル幅 (app.css の 720px `@media` 内) では、`#layout` が `overflow-x: auto; scroll-snap-type: x mandatory` の横スクロールコンテナになっており、サイドバー (sessions) と本文がスナップ点となる。sessions の開閉はこのブラウザ標準の横スクロールを利用しており、JS によるスワイプ判定は行っていない。指の動きに追従し、離した位置と勢いでスナップ点に収まるため、距離や角度の判定はブラウザ任せである。sessions が隠れている状態では `#layout` が右端までスクロールしきっており、それ以上左へは動かない。

以前、左ペインの開閉 UI を左右スプリッターと表示ボタンに変更した際、AI がその場の判断で「sessions の操作と競合するためスワイプは入れない」として未実装のまま残していた。これは kawaz の決定ではない。

kawaz の案 (2026-11-30): 「sessions サイドバーが既に非表示で、かつ左スワイプで左ペインを非表示にする。右スワイプで再表示はせず、左の非表示化だけの対応に止め、再表示はボタンのみ」。挙動は「sessions を隠す動きで満足してるんだから、それにならえ」(kawaz 2026-11-30)。

## 目的

モバイル幅で、sessions を隠すのと同じ指の動きで左ペインを閉じられるようにする。閉じた後の状態は非表示ボタンと同じにし、再表示の入口は既存のボタンのみとする。

増やしたくないもの:

- **左ペインの状態の種類**: スワイプで閉じても `paneTreesOpen` が `false` になるだけで、別の状態や保存方式を増やさない
- **sessions と異なる操作感**: 開始位置・距離・角度・選択中判定といったスワイプ判定を JS で自前実装せず、ブラウザの横スクロールとスナップに委ねる
- **再表示の入口**: 右スワイプで左ペインを出す操作は作らない

## Decision

### 1. 仕様

左ペインを閉じる左スワイプは、sessions サイドバーを閉じる時と同じ振る舞いにする (kawaz 2026-11-30)。相違点は次の 2 点のみ (kawaz 2026-11-30 の案):

- 閉じられるのは sessions が既に非表示の時のみ。sessions 表示中の左スワイプは従来どおり sessions を閉じる
- 右スワイプで左ペインは開かない。右スワイプは従来どおり sessions を開く。左ペインの再表示はボタン (☰ および TL 末尾の active agents 行 ([DR-0054](./DR-0054-timeline-day-bands.md) §4)) のみで行う

スワイプの開始位置は制限しない (kawaz 2026-11-30)。sessions が `#layout` のどこから始めても閉じるのと同様に、セッション画面 (`.session-panes`) のどこから始めた左スワイプでも左ペインが閉じる。内部要素 (Files ツリーの横スクロール領域、TL のコードブロック等) が横スクロール可能な場合は、ブラウザ標準のスクロール連鎖に従い内部要素が先にスクロールし、端に達した後に外側が動く。

### 2. 実装構造

モバイル幅で、sessions が非表示 (`#layout` が右端までスクロール済み) かつ左ペインが表示されている間だけ、`.session-panes` を左ペインと本文をスナップ点とする横スクロールコンテナにする (`overflow-x: auto; scroll-snap-type: x mandatory`)。本文のスナップ点 (コンテナの右端) でスクロールが停止 (`scrollend`) したら、非表示ボタンと同じ操作 (`paneTreesOpen` を `false` にして sessionStorage に保存) で左ペインを閉じる。

- **sessions 非表示の検知**: `#layout` の `scroll` イベントで右端 (誤差 1px 以内) に達しているかを判定し、`#layout` の `data-sidebar-away` 属性に出力する。CSS はこの属性と、左ペインが `hidden` でないことを条件に横スクロールを有効化する
- **スクロール位置の初期化**: 左ペインを閉じたタイミングで、コンテナのスクロール位置を左端 (左ペインのスナップ点) に戻す。左ペインの表示状態の正本は `paneTreesOpen` のみであり、スクロール位置はジェスチャー途中の一時値にすぎない。ブラウザは横スクロール無効中 (左ペイン非表示・sessions 表示中) もスクロール位置を記憶し、再度有効化した際にその位置から再開するため、右端のまま残すと次に開いた左ペインが画面左外に隠れて見えなくなる (Chromium 実測、kawaz 2026-12-03 報告)
- **閉じた後の右スワイプ**: 左ペインが消えてコンテナが横スクロールできなくなるため、右スワイプは外側の `#layout` に伝播して sessions が開く
- **sessions 表示中**: 横スクロールコンテナにしないため、左スワイプは従来どおり `#layout` が受けて sessions を閉じる
- **本文幅の維持**: スクロール有効中・無効中を問わず、本文幅は sessions 表示時の本文 (`#layout` 内の画面幅) と同じく `.session-panes` の幅 (画面幅) に保つ (kawaz 2026-12-03「スマホでは保つ」)。左ペインとスプリッターは本文の左に並び、静止中は本文の右端が左ペイン幅ぶん画面外に出る。コンテナの右端 (本文のスナップ点) が本文左端 = 画面左端になるため余白を足す必要が無く、スクロール途中も閉じた後も本文幅が変化しない
- **左ペイン幅とクリップ**: 左ペイン幅は比率から算出し (下限 `--pane-list-min`、画面に見える本文に `--pane-body-min` を残す上限)、コンポーネントが `.session-panes` に CSS 変数 `--pane-tree-basis` として渡した値を app.css で使う。スクロール無効中 (sessions 表示中) も同じ並びを維持し、`.session-panes` は右にはみ出した本文を `overflow-x: clip` でクリップする (スクロールコンテナにしないため左スワイプは `#layout` に渡る)
- **スクロール連鎖の許可**: スクロール有効中のみ、コンテナ内要素の `overscroll-behavior-x` を `auto` に戻す (通常 `#layout *` は `contain`)。内部の横スクロール要素が端に達した後の動きや、外側 `#layout` への右スワイプを連鎖させるため。Chromium では `overflow: hidden` の要素 (左ペイン・本文の外枠) も連鎖経路に数えるため、この設定が無いと左ペインや本文上の指操作がコンテナに届かない (実測)
- `scrollend` イベントは Safari 26.2 以降で利用可能

## Alternatives Considered

- **JS のタッチイベントで距離と角度を自前判定して閉じる**: 指に追従せず、閾値や開始位置の判定も独自実装となり sessions と操作感が食い違う。kawaz の「sessions にならえ」に反する
- **静止中は本文を残り幅に縮め、本文の右側に左ペイン幅ぶんの余白を置いてスクロールさせる**: 左ペイン表示中に本文全体が収まる利点はあるが、スクロール途中に右側の余白が見え、閉じた瞬間に本文幅が画面幅へガクッと広がる。sessions の挙動と異なるため不採用 (kawaz 2026-12-03「スマホでは保つ」)

## Consequences

- モバイル幅で sessions が閉じている間、セッション画面のどこから始めた左スワイプでも左ペインが閉じる (TL 上からの操作も含む)
- モバイル幅では左ペインの有無で本文幅が変わらないため、左ペイン表示中は本文の右側 (Files プレビューヘッダの右端ボタン等) が画面外に出る。閲覧するには左ペインを閉じる必要がある
- Chromium (Playwright の CDP タッチ入力) では、セッション画面やサイドバー上の指操作が `#layout` を動かさない (`overflow: hidden` の要素と `#layout *` の `contain` でスクロール連鎖が止まるため)。sessions のスワイプ開閉自体は Chromium の E2E では検証できない

## 関連

- [DR-0025](./DR-0025-workflow-drilldown.md) §6 — 左ペインの ☰・非表示ボタン、`paneTreesOpen` の保存方式、モバイル幅で本文幅を保つレイアウト
- [DR-0054](./DR-0054-timeline-day-bands.md) §4 — TL 末尾の active agents 行 (☰ と同じ操作)
- `packages/webui/src/client/components/PaneTreeToggle.tsx` (`usePaneHideOnScrollEnd`)、`packages/webui/src/client/components/App.tsx` (`data-sidebar-away`)
- `packages/webui/test/pane-scroll-hide.dom.test.ts`、`packages/webui/e2e/pane-swipe.e2e.ts`、`packages/webui/e2e/agent-list-return.e2e.ts`
