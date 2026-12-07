# DR-0069: スマホの幅で、セッションのタブの左ペインを sessions と同じ左スワイプで隠す

- Status: Accepted (2026-11-30、kawaz) — ✅ 実装済み (webui の `App.tsx` の `#layout` の `data-sidebar-away`、`layout-mode.ts` の `scrolledToEnd`、`PaneTreeToggle.tsx` の `usePaneHideOnScrollEnd`、`TimelinePanes.tsx` / `FilesPanes.tsx` の `.session-panes` の scrollend、app.css の 720px の @media の `.session-panes` の横スクロールの箱)
- Date: 2026-11-30

## Context

セッションの Timeline タブのエージェントのリストと Files タブのツリー (左ペイン、`session-pane-tree`) は、セッションのヘッダの ☰ とペインの下の隠すボタンで出し入れする ([DR-0025](./DR-0025-workflow-drilldown.md) §6)。状態は store の `paneTreesOpen` で、覚えるのは窓の中だけ (sessionStorage)。スマホの幅では、左ペインを出している間も本文 (TL、ファイルビューア) は画面の幅のままで、左ペインはその左に並び、本文の右の左ペインの幅の分が画面の外に出る (同 §6)。

スマホの幅 (app.css の 720px の @media の内側) では、`#layout` が `overflow-x: auto; scroll-snap-type: x mandatory` の横スクロールで、サイドバー (sessions) と本文がスナップ点になる。sessions の出し入れはこのブラウザの横スクロールで、JS のスワイプの判定ではない。指について動き、離した位置と勢いでどちらかのスナップ点に止まる。判定の距離・角度はブラウザに任せている。sessions が隠れている時は `#layout` が右端までスクロールしきっていて、それより左へは動かない。

左ペインの出し入れを左右のスプリッターと表示ボタンにした時に、AI がその場で「sessions の操作と被るのでスワイプは入れない」と判断して残していなかった。kawaz の決めたことではない。

kawaz の案 (2026-11-30): 「sessions サイドバーが既に非表示で、かつ左スワイプで左ペインを非表示にする。右スワイプで再表示はせず、左の非表示化だけの対応に止め、再表示はボタンのみ」。動きは「sessions を隠す動きで満足してるんだから、それにならえ」(kawaz 2026-11-30)。

## 目的

スマホの幅で、左ペインを、sessions を隠すのと同じ指の動きで隠せるようにする。隠した結果は隠すボタンで隠した時と同じで、出す口は今のボタンのまま。

増やしたくないもの:

- **左ペインの状態の種類**: スワイプで隠れても `paneTreesOpen` が false になるだけで、別の状態・別の覚え方を作らない
- **sessions と違う振る舞い**: 指の動きの判定 (始める場所、距離、角度、選択中か) を自前で持たない。ブラウザの横スクロールとスナップに任せる
- **出す口**: 右スワイプで左ペインを出す操作を作らない

## Decision

### 1. 決まり

左ペインを隠す左スワイプは、sessions のサイドバーを隠す時と同じ振る舞いにする (kawaz 2026-11-30)。違うのは次の 2 点だけ (kawaz 2026-11-30 の案):

- 隠すのは sessions が既に隠れている時だけ。sessions が出ている時の左スワイプは今のまま sessions を隠す
- 右スワイプで左ペインは出さない。右スワイプは今のまま sessions を出す。左ペインを出すのはボタン (☰ と、TL の末尾の active agents の行 ([DR-0054](./DR-0054-timeline-day-bands.md) §4)) だけ

始める場所は制限しない (kawaz 2026-11-30)。sessions が `#layout` のどこから始めた左スワイプでも隠れるのと同じく、セッションの画面 (`.session-panes`) のどこから始めた左スワイプでも左ペインは隠れる。中の要素 (Files のツリーの区画、TL のコードブロック等) が横にスクロールできる時は、ブラウザの横スクロールの受け渡しのとおり、それが先にスクロールし、端に着いた後の指の動きで外が動く。

### 2. 作り

スマホの幅で、sessions が隠れていて (`#layout` が右端まで来ている) 左ペインが出ている間だけ、`.session-panes` を、左ペインと本文をスナップ点にした横スクロールの箱にする (`overflow-x: auto; scroll-snap-type: x mandatory`)。本文のスナップ点 (箱の右端) でスクロールが止まった (scrollend) ら、隠すボタンと同じ操作 (`paneTreesOpen` を false にして sessionStorage に書く) で左ペインを隠す。

- sessions が隠れているかは、`#layout` の scroll の event で右端 (1px のずれまで) にいるかを読み、`#layout` の属性 `data-sidebar-away` に出す。CSS はこの属性と、左ペインが `hidden` でないことで箱にするかを決める
- 隠した時に、箱の位置を左端 (左ペインのスナップ点) に戻す。左ペインが在るかの持ち主は `paneTreesOpen` だけで、箱の位置は指の動きの途中の値にすぎない。ブラウザは箱が横にスクロールしなくなった (左ペインが隠れた、sessions が出た) 間も箱の位置を覚えていて、また箱になった時にその位置から始めるので、右端のまま残すと、次に出した左ペインが画面の左の外に出て見えない (Chromium で実測、kawaz 2026-12-03 の報告)
- 隠れた後は左ペインが無いので箱は横にスクロールせず、右スワイプは外の `#layout` に渡って sessions が出る
- sessions が出ている間は箱にしないので、左スワイプは今のまま `#layout` のもので sessions を隠す
- 本文の幅は、箱の間も箱でない間も、sessions の時の本文 (`#layout` の中で画面の幅) と同じく `.session-panes` の幅 (画面の幅) にする (kawaz 2026-12-03「スマホでは保つ」)。左ペインとスプリッターは本文の左に並び、止まっている間は本文の右のその幅の分が画面の外に出る。箱の右端 (本文のスナップ点) は本文の左端が画面の左端に来る位置で、空きを足さずに済む。スクロールの途中も、左ペインが隠れた後も、本文の幅は変わらない
- 左ペインの幅は比率から決まり (下限 `--pane-list-min`、画面に見える本文に `--pane-body-min` を残す上限)、component が `.session-panes` に CSS の変数 `--pane-tree-basis` で渡したものを app.css が使う。箱でない間 (sessions が出ている) も同じ並びで、`.session-panes` は横にはみ出した本文の右を `overflow-x: clip` で切る (スクロールの箱にしないので、左スワイプは `#layout` に渡る)
- 箱の中の要素の `overscroll-behavior-x` を、箱の間だけ `auto` に戻す (`#layout *` は `contain`)。中の横スクロールの区画が端に着いた後の動きと、箱の外 (`#layout`) への右スワイプを受け渡すため。Chromium は `overflow: hidden` の箱 (左ペイン・本文の外枠) も受け渡しの途中に数えるので、これが無いと左ペイン・本文の上の指の動きが箱に届かない (実測)
- scrollend は Safari 26.2 から使える

## Alternatives Considered

- **JS のタッチの event で距離と角度を判定して隠す**: 指についてこない、閾値と始める場所の判定を自前で持つ、と sessions と違う振る舞いになる。kawaz の「sessions にならえ」と合わない
- **止まっている間は本文を残りの幅にし、本文の右に左ペインの幅の空きを置いてスクロールさせる**: 左ペインを出している間に本文の全体が画面に見える。ただ、スクロールの途中は残りの幅の本文の右に空きが見え、左ペインが隠れた所で本文が画面の幅に 1 度広がる。sessions の時の動きと違うので採らない (kawaz 2026-12-03「スマホでは保つ」)

## Consequences

- スマホの幅で sessions が隠れている時、セッションの画面のどこから始めた左スワイプでも、左ペインが出ていれば左ペインを隠す (TL の上からでも)
- スマホの幅では本文の幅が左ペインの有無で変わらず、左ペインを出している間は本文の右 (Files のプレビューのヘッダの右端のボタン等) が画面の外に出る。見るには左ペインを隠す
- Chromium (playwright の CDP のタッチの入力) では、セッションの画面とサイドバーの上の指の動きが `#layout` を動かさない (`overflow: hidden` の箱と `#layout *` の `contain` で受け渡しが止まる)。sessions を指で出し入れする動きは Chromium の e2e では確かめられない

## 関連

- [DR-0025](./DR-0025-workflow-drilldown.md) §6 — 左ペインの ☰ と隠すボタン、`paneTreesOpen` の覚え方、スマホの幅で本文が画面の幅のままの並び
- [DR-0054](./DR-0054-timeline-day-bands.md) §4 — TL の末尾の active agents の行 (☰ と同じ操作)
- `packages/webui/src/client/components/PaneTreeToggle.tsx` (`usePaneHideOnScrollEnd`)、`packages/webui/src/client/components/App.tsx` (`data-sidebar-away`)
- `packages/webui/test/pane-scroll-hide.dom.test.ts`、`packages/webui/e2e/pane-swipe.e2e.ts`、`packages/webui/e2e/agent-list-return.e2e.ts`
