# DR-0056: スクロール演出を発生原因で統一する (ユーザ操作は短い smooth、機械的移動は即時)

- Status: Accepted (2026-11-17、kawaz 指示) — ✅ 実装済み (`scroll-motion.ts` の `ScrollCause` / `scrollBehaviorFor`、`useScrollHold.ts` の `ScrollHold` の `cause` 引数と `movingTo` / `centerTop`、`components/timeline/toolbar-offset.ts` の `nearestBelowToolbar`、`components/timeline/context.ts` の `TimelineScrollHoldContext`、呼び出し側は §4 の表)
- Date: 2026-11-17

## Context

TL の日付帯の ↑ / ↓ (DR-0054 §9) は押下時に一瞬で移動するため、どちらの方向へどれだけ動いたか目で追えなかった。kawaz の指示 (2026-11-17):

> 機械的に行うスクロールは一瞬で。ボタンを押すなどユーザインタラクションをトリガーにスクロールするときは一瞬で良いのでスムーススクロールにしろって言ってるだろ。

> 日付横の矢印が押した瞬間にスクロールしてることがわかりにくい

「一瞬で良いので」は過剰に待たせない意図であり、対象は日付矢印に限らず webui 内の全スクロール処理とする。

## 目的

ユーザの押下・選択・キー操作による移動では方向と到達先を目で追えるようにし、機械的な位置合わせ (末尾追従・位置復元・高さ変化への追従) は従来どおり無遅延で即時完了させる。

増やしたくないのは待ち時間と箇所ごとのアドホックな分岐である。呼び出し側は原因を 1 語 (`"user"` / `"machine"`) で渡すだけとし、`behavior: "smooth"` を各地へ散らさない。

## Decision

```mermaid
flowchart LR
  C["呼び出し側 (cause: 'user' | 'machine')"] --> B["scrollBehaviorFor(cause)"]
  B -->|"machine / reduced-motion / scrollend非対応"| I["scrollTo({ behavior: 'instant' })"]
  B -->|"user (通常環境)"| S["scrollTo({ behavior: 'smooth' })"]
  S -->|"移動中: 高さ変化による上書きを保留"| E["scrollend 到達確認"]
  E -->|"ずれがあれば最終補正"| I
  S -->|"ユーザ介入 (wheel/touch/key/scrollbar)"| STOP["現在位置へ instant で即停止・保持解放"]
```

### 1. 機械的なスクロールは即時 (`instant`)

以下は遅延や重なりを防ぐため必ず即時移動とする:

- **末尾追従**: 行追記、初期表示、タブ再表示、「更新」後 (`useStickToBottom`)、room 末尾保持 (`RoomView`)
- **位置復元**: 直リンク・戻る/進む・再オープン時の URL 位置着地 (`usePositionLanding`)、room 直リンク着地、Files ビューア位置復元
- **高さ変化への位置維持**: 過去分読込 (日付帯 ↑ 探索中の読込含む)、fold 開閉、画像・markdown・highlight・翻訳の後伸長 (`useScrollHold` の再適用すべて)
- **フィルタ切替の位置維持**: DR-0050 §6 (`useFilterScroll`)

### 2. ユーザ操作起点のスクロールはブラウザ標準 smooth

押下・選択・キー操作で別位置へ移る処理 (§4 の `user` 行) はブラウザ標準の smooth を用いる。

- OS の「視差効果を減らす」(`prefers-reduced-motion: reduce`) 有効時はユーザ操作でも即時移動とする (Chromium 143 / WebKit 27.2 では programmatic な smooth に設定が自動反映されないため `scrollBehaviorFor` で明示判定する)
- `scrollend` イベント非対応ブラウザ (Safari 26.1 以前。Chrome 114+ / Safari 26.2+ は対応) では着地完了を検知できないため即時移動へフォールバックする (§3)

### 3. smooth の実行と着地確認

- アニメーションはブラウザ標準の `scrollTo({ behavior: "smooth" })` に委ね、`requestAnimationFrame` の自前補間は作らない。即時移動は要素 CSS の `scroll-behavior` の影響を避けるため `behavior: "instant"` を明示する
- TL と room のスクロールは既存の `useScrollHold` に集約し、smooth 開始と着地確認も同フックが一元管理する。呼び出し側は目標 `scrollTop` 算出関数と `cause` を渡す
- 初回移動時のみ `cause === "user"` かつ現在位置と目標位置が異なる場合に smooth を開始する (同位置への smooth は `scrollend` が発火しないため)
- smooth 移動中は内容高さ変化による上書きを行わず、`scrollend` 到達後に現在レイアウトで目標位置を再計算し、ずれがあれば即時補正してから通常の位置保持へ移行する
- **途中発火 `scrollend` への対策**: Chromium は直前の即時スクロール由来や wheel 由来の `scrollend` を smooth 開始直後に出し、WebKit は scroll anchoring 調整の `scrollend` を途中に出す。そのため開始位置から動き出す前の `scrollend` は無視し、動いた後でも未到達なら次フレームで移動継続中か確認する
- 開始前に内容縮小で目標位置と一致した場合や、移動中にタブ切替で scroller が非表示になった場合 (`scrollend` が発火しない、両エンジン確認済み) は `ResizeObserver` で移動終了扱いとし、再表示時に即時補正する
- `await scrollTo(...)` の Promise は Chrome 150+ 専用 (Safari 非対応) のため使用しない

### 4. 箇所ごとの `cause` 分類

未指定時の既定は安全な `"machine"` とする。

| 場所 | 契機 | cause |
|---|---|---|
| TL ツールバーの ⤒ ⤓ (`Timeline.tsx`) | 押下 | user |
| TL 日付帯の ↑ ↓ 着地および端の ⤒ ⤓ 相当 (`useDayJump.ts`) | 押下 | user |
| 日付帯 ↑ の探索読込中の位置維持 (`scrollAnchor.ts`) | 読込 | machine |
| TL 画面内検索の前へ・次へ (閉じた fold 展開後含む、`useInViewSearch.ts`) | 押下 / キー | user |
| フィルタ項目のクリックによる TL 移動着地 (`usePositionPin.ts` `landOn` → `usePositionLanding`、[DR-0058](./DR-0058-timeline-bookmarks.md) §6) | 押下 | user |
| URL 位置着地 (直リンク・戻る/進む・再オープン、`usePositionLanding`) | 復元 | machine |
| Bash の command / result 間リンク (`tools.tsx`) | 押下 | user |
| fold 左端縦線で閉じた時の summary 寄せ (`folds.tsx`) | 押下 | user |
| 末尾追従・開いた時・初回読込・タブ再表示・「更新」後 (`useStickToBottom.ts`) | 機械 | machine |
| 「過去分を上に / 下に読み込む」の位置維持 (`Timeline.tsx`、`scrollAnchor.ts`) | 読込 | machine |
| フィルタ入退場時の寄せ (`useFilterScroll.ts`) | 位置維持 | machine |
| room 末尾保持・初回末尾 (`RoomView.tsx`) | 機械 | machine |
| room 直リンク着地 (ログ読込完了まで、`RoomView.tsx`) | 復元 | machine |
| 描画済み room 内の別メッセージ遷移 (リンク・戻る/進む、`RoomView.tsx`) | 押下 | user |
| Markdown 目次・文書内リンクで見出しへ (`markdown-view.tsx`) | 押下 | user |
| 狭幅でのサイドバーと本文の往復 (☰、`App.tsx`) | 押下 | user |
| 狭幅の初期横位置 (`App.tsx`) | 初期表示 | machine |
| Files ビューア位置復元 (`FileViewer.tsx`) | 復元 | machine (`instant` 明示) |
| Files ビューア検索の前後 (`FileViewer.tsx`) | 押下 | user (preview は CSS `scroll-behavior: smooth`、視差効果減では即時) |
| Files ビューア行番号と本文の同期 (`FileViewer.tsx`、`CodeEditor.tsx`) | 機械 | machine |

agent TL リンク (`/timeline/agent/...`) は別 TL を開く遷移のため、初期表示 (末尾) は `machine` とする。

### 5. smooth 途中の割り込み

- **ユーザ介入** (wheel・touch・キー・スクロールバー `pointerdown`): 保持を解放し、現在位置への即時スクロールで進行中の smooth を明示停止する (Chromium 143 / WebKit 27.2 では wheel 後も programmatic smooth が元目標へ引き戻すため)
- **新たな移動・追記追従・セッション切替**: 旧 smooth を停止して新しい移動へ切り替える
- **タブ切替**: §3 の非表示処理で終了し、再表示時に即時補正する
- **末尾追従の誤発火防止 (`useStickToBottom`)**: smooth 途中は現在位置ではなく目標位置 (`movingTo()`) で最下部付近かを判定し、追記追従も行わない (末尾から ↑ で上へ動き出した直後に追記で引き戻されるのを防ぐ。⤓ 移動中の追記は `scrollend` 後の再計算で伸びた末尾へ着地する)。room の末尾判定も同様

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| scroller に CSS `scroll-behavior: smooth` を常設する | 末尾追従や位置維持まで smooth になり遅れる。途中割り込みや着地補正も CSS では制御できない |
| `requestAnimationFrame` で自前アニメーションを実装する | ブラウザ標準機能の再実装になりエンジン差を自前で抱える (kawaz「基本自分で制御する系はゴミ」) |
| 長距離移動は手前まで即時ワープし末尾 1 画面だけ smooth にする | ブラウザ標準仕様をそのまま受け入れ、標準外の速度制御は作り込まない (kawaz 2026-11-17「別にブラウザの仕様ならそれで良いよ」) |
| smooth 途中の高さ変化のたびに smooth で行き先を差し替える | Chromium で再始動ごとに延びて長くなる (2 回目だけで約 0.87 秒)。着地後の即時補正の方が短い |

## Consequences

- 標準 smooth 所要時間の実測 (headless 静的 HTML、開始〜`scrollend`、各 3 回・ぶれ 10ms 以内):

| 距離 | Chromium 143 | WebKit 27.2 |
|---|---|---|
| 200px | 250ms | 216ms |
| 800px | 483ms | 216ms |
| 2,000px | 758ms | 216ms |
| 5,000px | 1,192ms | 216ms |
| 20,000px | 1,509ms | 216ms |
| 60,000px / 150,000px | 1,517ms | 216ms |

- WebKit は距離非依存で約 0.2 秒、Chromium は約 `17ms × √距離` で 1.5 秒上限となる (3,500px 超の移動は 1 秒超)
- 実 TL (822 行 fixture、1280×900) 実測: 隣の日付帯 (約 1,200〜1,600px) は Chromium 630〜700ms / WebKit 約 260ms、⤒/⤓ (約 22,000px) は Chromium 約 1,530ms / WebKit 250〜280ms、画面内検索次へ (約 14,000px) は Chromium 約 1,560ms / WebKit 約 270ms。着地誤差 0〜1px
- 途中 wheel での即停止、移動中の追記着地、連続 ↑ 押下での目標切替、`prefers-reduced-motion` での即時移動を実ブラウザで確認済み
- 移動中の途中位置は読書位置 (`rememberTimelinePosition`) に記録せず、着地後のスクロールで更新する
- headed ブラウザ・実機 iOS / macOS Safari の所要時間は未計測

## 関連

- [DR-0054](./DR-0054-timeline-day-bands.md) §9 — 日付の帯の ↑ / ↓
- [DR-0050](./DR-0050-timeline-notification-badges.md) §6 — フィルタの切り替えの位置合わせと「TL に移動」
- [DR-0022](./DR-0022-in-view-search.md) §2.2 — 画面内検索の前へ・次へ
- [DR-0004](./DR-0004-webui-architecture.md) §5 — room の直リンクの着地
