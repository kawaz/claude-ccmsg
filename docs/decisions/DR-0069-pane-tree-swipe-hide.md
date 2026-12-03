# DR-0069: スマホの幅で、セッションのタブの左ペインを sessions と同じ左スワイプで隠す

- Status: Accepted (2026-11-30、kawaz) — ✅ 実装済み (webui の `App.tsx` の `#layout` の `data-sidebar-away`、`layout-mode.ts` の `scrolledToEnd`、`PaneTreeToggle.tsx` の `usePaneHideOnScrollEnd`、`TimelinePanes.tsx` / `FilesPanes.tsx` の `.session-panes` の scrollend、app.css の 720px の @media の `.session-panes` の横スクロールの箱)
- Date: 2026-11-30

## Context

セッションの Timeline タブのエージェントのリストと Files タブのツリー (左ペイン、`session-pane-tree`) は、セッションのヘッダの ☰ とペインの下の隠すボタンで出し入れする ([DR-0025](./DR-0025-workflow-drilldown.md) §6)。状態は store の `paneTreesOpen` で、覚えるのは窓の中だけ (sessionStorage)。スマホの幅で左ペインを出している間は、本文 (TL、ファイルビューア) が残りの幅に縮んで横に並ぶ (同 §6)。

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
- 隠した時に、箱の位置を左端 (左ペインのスナップ点) に戻す。左ペインが在るかの持ち主は `paneTreesOpen` だけで、箱の位置は指の動きの途中の値にすぎない。ブラウザは箱が横にスクロールしなくなった (左ペインが隠れた、sessions が出た) 間も箱の位置を覚えていて、また箱になった時にその位置から始めるので、右端のまま残すと、次に出した左ペインが画面の左の外に出て本文が残りの幅に縮むだけになる (Chromium で実測、kawaz 2026-12-03 の報告)
- 隠れた後は左ペインが無いので箱は横にスクロールせず、右スワイプは外の `#layout` に渡って sessions が出る
- sessions が出ている間は箱にしないので、左スワイプは今のまま `#layout` のもので sessions を隠す
- 止まっている間の見え方は箱でない時と同じにする。左ペインの幅は比率から決まり (下限 `--pane-list-min`、本文に `--pane-body-min` を残す上限)、本文は残りの幅。本文の右に左ペインとスプリッターと同じ幅の空きを置いて、本文の左端を画面の左端までスクロールできるようにする。スクロールの途中は、本文が残りの幅のまま左へ動き、右に空きが見える。止まって左ペインが隠れると、本文が画面の幅に広がる
- 比率から決まる幅は、component が `.session-panes` に CSS の変数 `--pane-tree-basis` で渡し、左ペイン・本文・空きの幅を app.css が同じ変数から決める
- 箱の中の要素の `overscroll-behavior-x` を、箱の間だけ `auto` に戻す (`#layout *` は `contain`)。中の横スクロールの区画が端に着いた後の動きと、箱の外 (`#layout`) への右スワイプを受け渡すため。Chromium は `overflow: hidden` の箱 (左ペイン・本文の外枠) も受け渡しの途中に数えるので、これが無いと左ペイン・本文の上の指の動きが箱に届かない (実測)
- scrollend は Safari 26.2 から使える

## Alternatives Considered

- **JS のタッチの event で距離と角度を判定して隠す**: 指についてこない、閾値と始める場所の判定を自前で持つ、と sessions と違う振る舞いになる。kawaz の「sessions にならえ」と合わない
- **箱の間、本文を画面の幅 (100%) にする** (sessions の本文と同じ形): スクロールの途中で本文の幅が変わらず、止まった時の広がりも無い。ただ、左ペインを出して止まっている間も本文が画面の幅になり、左ペインの幅の分が画面の右の外に出る。DR-0025 §6 の「本文が残りの幅に縮む」と合わないので採らない

## Consequences

- スマホの幅で sessions が隠れている時、セッションの画面のどこから始めた左スワイプでも、左ペインが出ていれば左ペインを隠す (TL の上からでも)
- スワイプで左ペインが隠れる最後に、本文が残りの幅から画面の幅に広がる (止まった時に 1 度)
- Chromium (playwright の CDP のタッチの入力) では、セッションの画面とサイドバーの上の指の動きが `#layout` を動かさない (`overflow: hidden` の箱と `#layout *` の `contain` で受け渡しが止まる)。sessions を指で出し入れする動きは Chromium の e2e では確かめられない

## 関連

- [DR-0025](./DR-0025-workflow-drilldown.md) §6 — 左ペインの ☰ と隠すボタン、`paneTreesOpen` の覚え方、狭い幅で本文が残りの幅に縮む並び
- [DR-0054](./DR-0054-timeline-day-bands.md) §4 — TL の末尾の active agents の行 (☰ と同じ操作)
- `packages/webui/src/client/components/PaneTreeToggle.tsx` (`usePaneHideOnScrollEnd`)、`packages/webui/src/client/components/App.tsx` (`data-sidebar-away`)
- `packages/webui/test/pane-scroll-hide.dom.test.ts`、`packages/webui/e2e/pane-swipe.e2e.ts`、`packages/webui/e2e/agent-list-return.e2e.ts`
