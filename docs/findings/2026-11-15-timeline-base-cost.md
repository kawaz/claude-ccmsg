# TL の基礎コスト（検索と無関係な 1 操作ごとの負荷）

issue `2026-11-05-timeline-push-cost-after-older` および findings `2026-11-12-in-view-search-range-cost` の「TL の基準負荷」の続編。TL 行数が増えた際に push・TL 外 DOM 変更・TL 内 1 箇所変更がそれぞれどれだけ掛かるかを 3 状態で計測し、CSS 注入で原因を切り分けた。

## 判明した事実

- 通常オープン直後（状態 A、要素約 3,300）は全操作が 1〜3 フレームで完了する。重いのは過去分読了状態（B）と本文全件 mount 状態（C）
- 通常構成のセッションを読み切った状態 B（要素約 4.7 万、吹き出し 1,035、fold 741）は C（要素約 3 万）より重い。Chromium では push 1 回 3.7〜5.6 秒、TL 内テキスト 1 箇所変更＋強制 layout 約 3.5 秒、TL 外 DOM 変更約 330ms。WebKit では push 約 1.2 秒、TL 内 1 箇所変更約 1 秒、TL 外変更 16ms（2 フレーム未満）
- Chromium では全状態で push 時間の大半が描画フェーズ（LoAF の `renderStart` 以降）にあり、script は 150〜210ms
- Chromium の負荷原因は、assistant 吹き出しごとの ☰（`.tl-msg-menu-toggle`）がすべて同一の `anchor-name: --tl-msg-menu` を持つこと。同名 anchor 数に対して layout 時間が超線形に増加する（合成ページで anchor 125 → 1,000 個で 37ms → 1,613ms、行と anchor を同時倍増させると 1 段ごとに 7〜15 倍）。anchor ごとに別名を付けるか、`anchor-scope` でスコープを ☰ ラッパーへ閉じると anchor 1,000 個でも 5〜7ms へ戻る。flex column は無関係（すべて `block` でも同負荷）
- 同一原因で、☰ メニューは押下した ☰ ではなく文書末尾の ☰ の下に開いていた（Chromium・WebKit とも）。状態 B で 401 番目の ☰ を押すと、☰ は `y=493` にあるのにメニューは `y=88,294`（末尾 ☰ の下、画面外）に表示された
- `.tl-msg-menu-anchor { anchor-scope: --tl-msg-menu; }` を 1 行注入すると、Chromium 状態 B で push 5,577 → 234ms、TL 内 1 箇所 3,533 → 33ms、TL 外 348 → 33ms、fold 開閉 5,398 → 52ms、状態 C で push 3,259 → 182ms に改善した。メニューも押下した ☰ の真下に右端揃えで開き、画面下端では上へ折り返す（両エンジンで確認）
- この修正は v0.267.0 に導入済み。注入なしの v0.268.0 で再計測したところ、Chromium 状態 B で push 235ms、TL 内 1 箇所 32ms、TL 外 33ms、fold 開閉 50ms、状態 C で push 178ms と注入計測と一致した。WebKit は v0.268.0 でも push 約 1.25〜1.3 秒のまま（WebKit の負荷は anchor と無関係）
- 修正後の Chromium push に残るコストは WebSocket `onmessage` 内の script（状態 B 約 185ms、C 約 145ms）であり、layout は 15〜30ms
- 同一原因で Chromium では閉じた `<details>`（fold）内要素の `getBoundingClientRect()` 1 回ごとに約 3.4 秒掛かっていた（状態 B、3 回とも 3,394〜3,495ms）。`anchor-scope` 導入後は 0〜26ms
- WebKit の負荷原因は anchor ではなく、column flex コンテナ `.tl-lines` の子である行 `.tl-item` 自体が flex コンテナであり、さらにその内部に絶対配置の子孫（行ごとの jsonl ボタン、コードコピーボタン等）が存在する構造。合成ページでは 3 条件のいずれか 1 つを外せば 1〜2ms に落ち、3 つ揃うと行数の 2 乗で増加する（500 → 4,000 行で 19 → 1,077ms）。TL 外側の flex 階層が多いほど乗算的に増える
- 実アプリでは行内の絶対配置ボタン（jsonl ボタン、コピーボタン）を非表示にしても 910ms から下がらない。`.tl-item` の `position: relative` を外すか、行内の relative ラッパー（コピー枠、☰ ラッパー、fold ガイド、`pre`）を `static` にしてボタンを隠すと約 180ms まで下がる。実アプリで寄与する positioned 子孫の正確な組み合わせは未特定（fold ガイドの `::before` 744 個、コピーボタンの `::after` 1,146 個も絶対配置）
- `.tl-lines { display: grid; }` を注入すると、WebKit 状態 B で TL 内変更 957 → 5ms、行追加 977 → 20ms、push 1,234 → 312ms、fold 開閉 1,020 → 93ms、状態 C で push 1,264 → 250ms に改善した。注入前後で TL 内矩形（WebKit 6,559 個、Chromium 6,303 個）の差は 0、スクリーンショット画素差も相対時刻・サイドバー経過時間以外は 0
- `anchor-scope` と `grid` の 2 行を併用すると、push は Chromium で B 223ms / C 162ms、WebKit で B 328ms / C 256ms になる。両エンジンとも残余の大半（Chromium 190ms、WebKit 約 240ms）は WebSocket 受信から初回タスクまでの script（DOM 追加は 2 ノードのみ）
- 行に `content-visibility: auto` を当てると処理時間は下がる（Chromium push 219ms、WebKit 450ms）が、push 後に TL の末尾追従が壊れる（末尾から約 16 万 px 離れる）。`contain: layout style` は両エンジンとも無効
- v0.256.0 と現行 main（v0.265.0）は状態 C でほぼ同値（Chromium push 3,335 / 3,259ms、WebKit 1,294 / 1,264ms）。この間の変更による退行はなく、関係する CSS 規則も v0.256.0 から同一

## 実用的な示唆 / ベストプラクティス

- 同一 `anchor-name` を多数の要素へ付けない。繰り返し部品の anchor は部品ラッパーに `anchor-scope` を指定して名前空間を閉じる。衝突すると Chromium での layout 劣化に加え、アンカー先が文書末尾要素になり位置も破綻する
- Chromium trace の `Layout` 内 `totalObjects` は「再計算した数」ではなく文書の layout object 総数であり、anchor 修正後も同じ約 8 万を示す。全体再計算の有無は時間で判定する
- 多数の行を並べる column flex の子に flex 行と絶対配置子孫を組み合わせると、WebKit で行数の 2 乗の layout コストになる。行を縦に並べるだけのコンテナは `display: grid` にする（`gap` や行幅はそのまま維持可能）
- 修正の優先順: (1) ☰ ラッパーへ `anchor-scope`（Chromium 3〜5 秒 → 0.2 秒台、メニュー位置バグも同時修正。v0.267.0 導入済み）、(2) `.tl-lines` を `grid` 化（WebKit 約 1 秒 → 0.3 秒前後）、(3) 残余 push script（状態 B 約 0.2 秒、WebSocket `onmessage` 内、内訳は本調査範囲外）
- `content-visibility: auto` は計算コストには効くが末尾追従が破綻するため、そのままでは採用できない

## 方法

- 隔離 daemon（作業コピーの `packages/daemon/src/index.ts --foreground`、`HOME` / `TMPDIR` / `CCMSG_STATE_DIR` / `CCMSG_CONFIG_DIR` / `CCMSG_DATA_DIR` を一時ディレクトリ、`CCMSG_CLAUDE_CONFIG_DIRS` に試験用 config home のみ指定）。試験用 config home に `sleep` pid の `sessions/<pid>.json` と自作 transcript を配置。push は試験 sid で hello して run 登録する簡易スクリプトが transcript に 2 行追記して `transcript_push` を送信（前回 findings と同方式）
- ブラウザは headless の playwright-cli。Chromium は Chrome 157（headless）、WebKit は playwright の WebKit（UA `Version/27.2`）、ウィンドウ 1280×900
- 状態:
  - A: 状態 B と同じ transcript を通常オープンした直後（過去分未読）
  - B: 通常セッションを模した自作 transcript（250 turn、tool 呼び出し 3,232 回、吹き出し約 1,035、fold 約 1,000、15.8MB）を開き、「過去分」を先頭まで読み切った状態（読み込み 3 回）
  - C: user・assistant 本文を交互に 1,700 行（約 970KB）。初回読み込みで全件描画され、すべて吹き出しのため fold なし
- 条件ごとに transcript を初期状態へ戻し、daemon と送信スクリプトを再起動して TL を開き直した
- 操作と計測指標:
  - push: 送信スクリプトで 2 行追加。`pair` は user・assistant 本文（吹き出し 2 つ）、`tool` は tool 呼び出しと結果（末尾 fold へ入る）。`t0` はページが WebSocket `ev:"transcript"` を受信した時刻
  - TL 外 DOM 変更: `body` に fixed div を置き、子追加とテキスト更新後に `offsetHeight` で強制 layout（アプリコード不実行）
  - TL 内 1 箇所変更: 中央の吹き出し本文のテキストノードを 1 箇所書き換え、親の `offsetHeight` で強制 layout（アプリコード不実行）
  - `settle`: `t0` からフレーム間隔 25ms 未満が 6 回連続した最初のフレームまで（rAF 時刻）。同期 layout は変更から `offsetHeight` 返却まで。Chromium のみ LoAF で描画（`renderStart` 以降）と script を分離
- 各操作 5 回。値は中央値（最小-最大）、単位 ms。各状態の計測前後に `just` と `bun test` プロセスが 0 件であることを確認した

## 検証の詳細

### 基準表（現行 main、v0.265.0）

要素数は `document.querySelectorAll("*")` の件数。

| 状態 | ブラウザ | 要素数 | 吹き出し / fold | push (pair) | push (tool) | TL 外変更 settle（同期 layout） | TL 内 1 箇所 settle（同期 layout） |
|---|---|---|---|---|---|---|---|
| A | Chromium | 3,364 | 68 / 50 | 35 (28-41) | 31 (29-44) | 34 (1) | 32 (7) |
| A | WebKit | 3,296 | 68 / 50 | 50 (49-54) | 41 (37-67) | 16 (2) | 17 (10) |
| B | Chromium | 47,514 | 1,035 / 741 | 5,577 (3,759-5,809) | 5,601 (3,678-9,252) | 348 (330) | 3,533 (3,488) |
| B | WebKit | 46,479 | 1,035 / 741 | 1,234 (1,225-1,253) | 1,183 (1,180-2,206) | 16 (2) | 981 (950) |
| C | Chromium | 29,911 | 1,700 / 0 | 3,259 (3,236-4,983) | 3,280 (3,221-4,866) | 301 (294) | 3,122 (3,066) |
| C | WebKit | 28,211 | 1,700 / 0 | 1,264 (1,252-1,969) | 1,238 (1,224-2,021) | 18 (2) | 1,061 (0) |

- Chromium の push は 3.5 秒前後と 5.5 秒前後の 2 群に分かれる（B の pair: 3,759 / 3,771 / 5,577 / 5,733 / 5,809）。LoAF 描画フェーズが 1 回分か 2 回分かの差と見られる（未確認）
- Chromium の LoAF: push の script は B 約 205ms、C 約 160ms。残りは描画フェーズ（B の pair で 5,352ms）
- B の fold 1 件開閉は Chromium 5,398（3,516-7,281）ms、WebKit 1,020（995-2,277）ms。スクロールは全状態で約 2 フレーム
- WebKit 状態 C の「TL 内 1 箇所」は強制同期 layout 0ms にもかかわらず `settle` が 1,061ms（B では同期 layout 950ms）。C で `offsetHeight` が時間を消費しない理由は未確認
- 「過去分」先頭読了までの所要時間: Chromium 14.3 秒、WebKit 6.9 秒（3 回読み込み）

### Chromium: `anchor-name` の裏付け

#### 実アプリへの CSS 注入（状態 B、TL 内 1 箇所変更＋強制 layout、5 回中央値）

| 注入 CSS | ms |
|---|---|
| なし | 3,351 |
| `.tl-msg-menu-toggle{anchor-name:none!important}` | 13.8 |
| `.tl-msg-menu-anchor{anchor-scope:--tl-msg-menu}` | 14.2 |
| `.tl-msg-menu-anchor{anchor-scope:all}` | 13.3 |
| `.tl-bubble{anchor-scope:all}` | 17.0 |
| `anchor-name` を外し `[aria-expanded=true]` の ☰ のみに付与 | 10.7 |
| `.tl-msg-toolbar{display:none!important}` | 11.7 |

#### trace（`devtools.timeline`、状態 B、各 1 回）

| 操作 | 注入 | 結果 |
|---|---|---|
| TL 内 1 箇所 | なし | Layout 1 回 3,378ms（dirty 19 / total 79,979、非 partial） |
| TL 外変更 | なし | Layout 1 回 913ms（dirty 5） |
| push (pair) 1 回 | なし | 9,185ms（trace 負荷込み）。Layout 3 回: 3,401ms（dirty 58）、3,437ms（dirty 29）、1,852ms（dirty 19） |
| TL 内 1 箇所 | `anchor-scope` | Layout 0.0ms |
| TL 外変更 | `anchor-scope` | Layout 1.2ms（dirty 3） |
| push (pair) 1 回 | `anchor-scope` | 255ms。Layout 1 回 15.6ms（dirty 58 / total 80,073） |

- push が 3.5 秒と 5.5 秒の 2 群に分かれるのは、1 回の push で走る全体 layout の回数（1〜3 回）の差と解釈できる（trace では 3 回）
- `totalObjects` は anchor 修正後も約 8 万のまま変わらない。前回 findings で「文書全体の 39,354 個をやり直していた」と書いたのはこの値を再計算件数と誤読したものであり、実コストは時間（3,378ms → 0〜16ms）で判断すべきである

#### 合成ページ（anchor 数に対する伸び方）

一時ディレクトリの HTML を localhost で配信。26 語段落を持つ吹き出し行を並べ、一定間隔で ☰ ラッパー（`position: relative; display: flex`）とボタンを配置し、`anchor-name` の付け方を切り替えた。値は中央行の文字変更＋`offsetHeight` 強制 layout（5 回中央値、ms、Chromium のみ）。

行と anchor を同時増加（2 行に 1 個、外側は TL と同じ 3 段 column flex）:

| 行 | anchor | 要素数 | anchor なし | 同一名 |
|---|---|---|---|---|
| 250 | 125 | 1,010 | 0.5 | 3.5 |
| 500 | 250 | 2,010 | 1.0 | 23.5 |
| 1,000 | 500 | 4,010 | 1.8 | 179.6 |
| 2,000 | 1,000 | 8,010 | 3.9 | 1,612.9 |
| 4,000 | 2,000 | 16,010 | 8.5 | 24,965.7 |

行数を 2,000 に固定して anchor 数のみ変化:

| anchor | 条件 | ms |
|---|---|---|
| 125 | 同一名 | 37.0 |
| 250 | 同一名 | 107.0 |
| 500 | 同一名 | 515.8 |
| 1,000 | 同一名 | 1,612.9 |
| 1,000 | 同一名、flex なし（全 block） | 1,831.2 |
| 1,000 | anchor ごとに別名（`--m1`, `--m3`, ...） | 7.0 |
| 1,000 | 同一名＋ラッパーに `anchor-scope: --m` | 5.0 |

- anchor なしは行数に対し線形。同一名 anchor があると行数固定でも anchor 数 2 倍ごとに 3〜5 倍へ増加する
- 別名であれば同数でも重くならず、原因は「anchor の存在」ではなく「同名 anchor の大量重複」である
- TL 外変更（fixed div）も同一名 anchor 1,000 個で 402〜457ms、別名・`anchor-scope` で 0.1ms

#### ☰ メニュー位置（実アプリ、注入 CSS 別）

メニューは `position: fixed` + `position-anchor: --tl-msg-menu` + `position-area: bottom span-left`。☰ クリック 5 フレーム後の矩形（viewport px）。

| ブラウザ / 状態 | 押下 ☰ | 注入 | ☰ (top-bottom, right) | メニュー (top-bottom, right) |
|---|---|---|---|---|
| Chromium / B（☰ 788 個） | 401 番目 | なし | 493-513, 812 | 88,294-88,431, 807（末尾 ☰ の下） |
| Chromium / B | 401 番目 | `anchor-scope` | 493-513, 812 | 518-655, 812 |
| Chromium / B | 401 番目 | 開いた ☰ のみ `anchor-name` | 493-513, 812 | 518-655, 812 |
| WebKit / A（☰ 55 個） | 11 番目 | なし | 542-561, 721 | 10,194-10,321, 724（末尾 ☰ の下） |
| WebKit / A | 11 番目 | `anchor-scope` | 542-561, 721 | 566-693, 721 |
| WebKit / A | 11 番目 | 開いた ☰ のみ `anchor-name` | 542-561, 721 | 566-693, 721 |
| Chromium / B、☰ を画面下端に配置 | 31 番目 | `anchor-scope` / 開いた ☰ のみ | 879-899, 812 | 737-874, 812（上へ折り返し） |
| WebKit / A、☰ を画面下端に配置 | 31 番目 | `anchor-scope` / 開いた ☰ のみ | 879-898, 721 | 747-874, 721（上へ折り返し） |

- スクリーンショットでも、`anchor-scope` ありで押下 ☰ の真下に出ること、なしで画面内にメニューが見えないことを確認した
- 両エンジンとも `CSS.supports("anchor-scope: all")` は `true`（Chrome 157 headless、playwright WebKit `Version/27.2`）

#### 実アプリで `anchor-scope` 適用時の基準表（Chromium、5 回中央値）

| 版 / 状態 | push (pair) | push (tool) | TL 外 settle（同期 layout） | TL 内 1 箇所 settle（同期 layout） | fold 開閉 |
|---|---|---|---|---|---|
| v0.265.0 + 注入 / B | 234 (225-249) | 239 (217-409) | 33 (0.4) | 33 (21) | 52 (41-325) |
| v0.265.0 + 注入 / C | 182 (171-184) | 178 (167-251) | 33 (0.7) | 38 (28) | (fold なし) |
| v0.268.0（注入なし） / B | 235 (230-431) | 234 (228-245) | 33 (0.3) | 32 (16) | 50 (48-322) |
| v0.268.0（注入なし） / C | 178 (171-214) | 171 (170-212) | 17 (0.3) | 33 (21) | (fold なし) |

- v0.265.0 + 注入の状態 B 計測開始時は別作業の `just` が並走していた（2 プロセス）。v0.268.0（v0.267.0 修正反映後 main）の注入なし計測は `just` / `bun test` 不在時に行い同値を確認した。push 後は末尾追従を維持
- 残余 push 時間の内訳（LoAF）: script が B で 186〜189ms、C で 144〜146ms、描画フェーズが 20〜30ms。script の invoker は `DOMWebSocket.onmessage` の 1 件のみで強制 layout は 0ms

### WebKit: 入れ子の column flex と行ごとの絶対配置子孫

#### 実アプリへの CSS 注入（状態 B、強制 layout、5 回中央値、ms）

変更操作は 3 種: `footer`（中央吹き出しの時刻文字列書き換え）、`append`（中央行の複製を `.tl-lines` 末尾へ追加/削除）、`text`（中央吹き出し本文の文字書き換え）。1 表目は `text` のみ計測。

| 注入 CSS | text | 全体高さ |
|---|---|---|
| なし | 928 | 177,899 |
| `.tl-msg-menu-anchor{anchor-scope:--tl-msg-menu}` | 927 | 同じ |
| `.timeline-view{display:block}` | 157 | 同じ |
| `.timeline-view{display:grid}` | 313 | 同じ |
| `.timeline-view{contain:layout}` | 930 | 同じ |
| `.tl-lines{display:block}` | 2 | 168,171（gap 消失） |
| `.tl-lines{display:grid}` | 5 | 同じ |
| `.tl-lines{flex:none}` | 929 | 同じ |
| `.tl-lines{min-height:0}` | 928 | 177,703 |
| `.tl-lines{contain:layout}` | 951 | 同じ |
| `.tl-lines > *{flex-shrink:0}` | 977 | 同じ |
| `.tl-item{display:block}` | 192 | 同じ（左右寄せ崩れ、下の見た目比較参照） |
| `.tl-item{display:grid}` | 935 | 同じ |
| `.tl-item{contain:layout}` | 963 | 同じ |
| `.tl-item{min-height:0}` / `.tl-item > *{flex-shrink:0}` | 966 / 954 | 同じ |
| `.tl-bubble{display:block}` / `.tl-bubble{contain:layout}` | 956 / 952 | 同じ |

| 注入 CSS | footer | append | text |
|---|---|---|---|
| なし | 933〜985 | 972〜981 | 957〜971 |
| `.tl-lines{display:grid}` | 6 | 20 | 5 |
| `.timeline-view{contain:strict}` | 0 | 336 | 0 |
| `.timeline-view{contain:size layout}` | 0 | 328 | 0 |
| `.timeline-view{contain:size}` | 947 | 962 | 937 |
| `.timeline-view{flex:1 1 0}` | 489 | 492 | 483 |
| `.session-pane{display:block}` | 327 | 342 | 325 |
| `.session-panes{display:block}` | 493 | 496 | 481 |
| `.session-tab-panel{display:block}` | 654 | 667 | 654 |
| `.session-view{display:block}` | 645 | 662 | 648 |
| `.session-panes{align-items:flex-start}` | 651 | 648 | 633 |
| `.tl-item{position:static}` | 187 | 194 | 197 |
| `.tl-item-raw-toggle{display:none}` | 919 | 912 | 936 |
| `.tl-item-raw-toggle{position:static}` | 903 | 954 | 933 |
| 本文中身を非表示（`pre` / `ul` / 表 / コピーボタン） | 939〜978 | 949〜974 | 941〜968 |

v0.268.0 で行内 positioned 要素を減らした比較（状態 B）:

| 注入 CSS | footer | append | text |
|---|---|---|---|
| なし | 953 | 962 | 956 |
| jsonl ボタンとコピーボタンを `display:none` | 910 | 920 | 912 |
| `.tl-item{position:static}` | 186 | 192 | 185 |
| `.tl-item{position:static}` + コピーボタン非表示 | 185 | 190 | 186 |
| `.tl-item{position:static}` + 両ボタン非表示 | 180 | 183 | 180 |
| 行内の relative ラッパー（コピー枠・☰ ラッパー・fold ガイド・`pre`）を `static` + 両ボタン非表示（`.tl-item` は `relative` 維持） | 180 | 184 | 180 |
| `.tl-lines{display:grid}` | 6 | 19 | 5 |

- 絶対配置ボタンを非表示にするだけでは改善しない。行または行内 relative ラッパーを `static` にすると約 180ms まで下がるがそれ以上は下がらず、疑似要素の絶対配置（fold ガイド `::before` 744 個、コピーボタン `::after` 1,146 個）も残存する。どの組み合わせでも `grid` の 5〜19ms には及ばない
- 吹き出し本文の `p` や `.md` を非表示にすると `text` が 0ms になるのは書き換え対象テキストノードが非表示になるためであり、`footer`・`append` は 939〜951ms のまま変わらず本文内容は無関係
- TL の祖先（`.session-*`、`#app`、`#layout`）も column / row flex であり、どの階層を `block` にしても 1.4〜3 倍改善し階層ごとに乗算的に効いている
- `app.css` の規則を CSSOM で削除する二分探索（`footer` 変更、3 回中央値）で単体削除により大きく改善した規則は `.tl-lines`（2ms）、`.tl-item` と `.tl-item-raw-toggle`（500ms 未満）、`#app` と `#layout`（750ms 未満）
- 状態 B の行内 positioned 要素数: `.tl-item`（relative）1,288、`.tl-item-raw-toggle`（absolute）1,288、`.code-copy-btn`（absolute）1,146、`.tl-msg-menu-anchor`（relative）785、`.code-copy-frame`（relative）1,146、`.tl-fold-guide`（relative）744

#### 合成ページ（WebKit）

Chromium 用合成ページに、行（`.item`、`position: relative`）ごとの絶対配置ボタン（`position: absolute; top: 0; right: 0`、jsonl ボタン相当）と、スクロールコンテナ外側を包む flex 階層（column / row 交互、`flex: 1 1 0; min-height: 0`）を追加。値は中央行テキスト変更＋強制 layout（5 回中央値、ms）。

| 行 | 外側 flex 階層 | コンテナ / 行並び / 行 | 絶対配置ボタン | ms |
|---|---|---|---|---|
| 2,000 | 0〜6 | flex / flex / flex | なし | 1〜2 |
| 2,000 | 0 | block / block / block | あり | 1 |
| 2,000 | 0 | block / flex / block | あり | 2 |
| 2,000 | 0 | flex / block / flex | あり | 1 |
| 2,000 | 0 | flex / flex / block | あり | 2 |
| 2,000 | 0 | block / flex / flex | あり | 142 |
| 500 | 0 | flex / flex / flex | あり | 19 |
| 1,000 | 0 | flex / flex / flex | あり | 67 |
| 2,000 | 0 | flex / flex / flex | あり | 262 |
| 4,000 | 0 | flex / flex / flex | あり | 1,077 |
| 2,000 | 1 / 2 / 3 / 4 / 6 | flex / flex / flex | あり | 295 / 472 / 509 / 549 / 628 |
| 2,000 | 0 / 6 | flex / **grid** / flex | あり | 3 / 3 |

- 重くなる条件は「column flex コンテナ（`.tl-lines`）の子（行）が flex コンテナであり、内部に絶対配置子孫を持つ」こと。いずれか 1 つを欠けば 1〜2ms になる。揃うと行数の 2 乗で増加し（500 → 4,000 行で 19 → 1,077ms、2 倍ごとに約 4 倍）、外側 flex 階層数に応じて乗算的に悪化する
- 行並びを `grid` にすると行数・外側階層数によらず 3ms
- 同名 `anchor-name` は WebKit の負荷に無影響（実アプリで `anchor-scope` 適用後も 927ms、合成ページでも 2ms）
- WebKit 内部で何が O(N²) になっているかはエンジン未調査のため未特定

#### 見た目の比較（WebKit、状態 B）

注入前後で TL の行・吹き出し・本文・フッター・summary・`pre`・表の矩形（TL コンテナ内座標、6,559 個）と、先頭・中央・末尾スクリーンショット（1280×900）の画素を比較。未注入の対照 2 回でも、相対時刻（「13d10h」等）の更新によるフッター幅とサイドバー経過時間画素が変化し得る。

| 注入 CSS | 矩形差 | 画素差（先頭 / 中央 / 末尾） |
|---|---|---|
| なし（対照） | 10（フッター幅 7px、相対時刻文字） | 0 / 0 / 0 |
| `.tl-lines{display:grid}` | 0 | 0 / 0 / 0 |
| `.tl-msg-menu-anchor{anchor-scope:--tl-msg-menu}` | 0 | 0 / 0 / 225（サイドバー経過時間位置） |
| `.timeline-view{contain:strict}` | 0 | 1,790 / 1,429 / 1,429（右端パネル取っ手と TL 上部が変化） |
| `.tl-item{display:block}` | 1,369（吹き出し左右寄せ崩れ） | 46,860 / 27,001 / 212 |

#### 見た目の比較（Chromium、状態 B）

閉じた `<details>` 内要素は矩形比較から除外した（次節のとおり 1 個読むごとに全体 layout が走り比較が終わらないため）。

| ベース | 注入 CSS | 矩形差 | 画素差（先頭 / 中央 / 末尾） |
|---|---|---|---|
| なし | `anchor-scope` | 0（幅 0 非表示要素 2 個の座標差のみ） | 0 / 0 / 0 |
| `anchor-scope` | なし（対照） | 0 | 0 / 0 / 0 |
| `anchor-scope` | `.tl-lines{display:grid}` | 0 | 0 / 45 / 45（サイドバー経過時間位置） |
| `anchor-scope` | `.timeline-view{contain:strict}` | 0 | 7,314 / 13,664 / 16,293（TL 描画変化） |

#### 閉じた `details` 内の geometry 読み取り（Chromium、状態 B）

閉じた fold 内の `pre` / 行に対する `getBoundingClientRect()` 各 1 回: 3,495 / 3,406 / 3,394ms。`anchor-scope` 適用後: 15 / 26 / 0ms。開いている領域の要素は変更直後の 1 回目以外 0ms。

### 候補ごとの実アプリ計測（5 回中央値、ms）

push 値の括弧内は最小-最大。「末尾差」は push 5 回後の `scrollHeight - scrollTop - clientHeight`（0 なら末尾追従）。

| 候補 | 状態 | ブラウザ | push (pair) | TL 内 1 箇所 | TL 外 | fold 開閉 | 末尾差 |
|---|---|---|---|---|---|---|---|
| なし | B | Chromium | 5,577 (3,759-5,809) | 3,533 | 348 | 5,398 | （未計測） |
| なし | B | WebKit | 1,234 (1,225-1,253) | 981 | 16 | 1,020 | （未計測） |
| `anchor-scope` | B | Chromium | 234 (225-249) | 33 | 33 | 52 | （未計測） |
| `grid` | B | WebKit | 312 (306-319) | 40 | 32 | 93 | 0 |
| `grid` | C | WebKit | 250 (248-261) | 33 | 24 | - | 0 |
| `anchor-scope` + `grid` | B | Chromium | 223 (221-227) | 33 | 33 | 32 | 0 |
| `anchor-scope` + `grid` | C | Chromium | 162 (161-166) | 33 | 33 | - | 0 |
| `anchor-scope` + `grid` | B | WebKit | 328 (324-340) | 39 | 17 | 97 | 0 |
| `anchor-scope` + `grid` | C | WebKit | 256 (251-329) | 23 | 19 | - | 0 |
| v0.268.0（`anchor-scope` 入り、注入なし） | B | WebKit | 1,270 (1,248-2,282) | 984 | 16 | 1,031 | 0 |
| v0.268.0 + `grid` | B | WebKit | 306 (305-551) | 34 | 18 | 85 | 0 |
| v0.268.0（注入なし） | C | WebKit | 1,301 (1,276-2,001) | 1,052 | 18 | - | 0 |
| v0.268.0 + `grid` | C | WebKit | 254 (236-319) | 20 | 19 | - | 0 |
| `.tl-lines > .tl-item{content-visibility:auto;contain-intrinsic-size:auto 120px}` | B | Chromium | 219 (215-406) | 33 | 33 | 17 | 160,908 |
| 同上 | B | WebKit | 450 (434-679) | 204 | 17 | 244 | 160,945 |
| `.tl-lines > .tl-item{contain:layout style}` | B | Chromium | 5,630 (3,721-7,310) | 5,304 | 319 | 3,533 | 0 |
| 同上 | B | WebKit | 1,232 (1,221-2,222) | 970 | 27 | 1,014 | 0 |

push 内訳（pair、ms）: WebSocket 受信から初回タスクまで（`sync`）/ 描画（rAF callback から次タスクまで、`render`）/ その間（`between`）。

| 候補 | 状態 | ブラウザ | sync | render | between | DOM 追加ノード数 |
|---|---|---|---|---|---|---|
| `anchor-scope` | B / C | Chromium | 185 / 143 | 29 / 33 | 18 / 4 | 2 |
| `grid` | B / C | WebKit | 229 / 186 | 61 / 33 | 22 / 33 | 2 |
| `anchor-scope` + `grid` | B / C | Chromium | 190 / 145 | 16 / 13 | 17 / 4 | 2 |
| `anchor-scope` + `grid` | B / C | WebKit | 239 / 190 | 68 / 34 | 23 / 35 | 2 |

- 確認済み範囲: 所要時間、末尾追従（push 5 回後）、fold 開閉時間、☰ メニュー位置、TL 矩形・画素一致
- 未確認: 候補適用時の画面内検索ハイライト、選択位置着地、過去分読込時のスクロール保持、🔔🔐 フィルタ。`grid` と `anchor-scope` は TL 矩形が変わらないため geometry 依存機能も同等動作の見込みだが実操作未検証。`content-visibility` は末尾追従が破綻したため以降は調査打ち切り

### v0.256.0 との比較（状態 C、5 回中央値、ms）

v0.256.0 の commit で別 workspace を作成し、同一 fixture と送信スクリプトで隔離 daemon を起動して計測した。

| 版 | ブラウザ | 要素数 | push (pair) | push (tool) | TL 外 settle（同期 layout） | TL 内 1 箇所 settle（同期 layout） |
|---|---|---|---|---|---|---|
| v0.256.0 | Chromium | 29,915 | 3,335 (3,296-5,050) | 3,400 (3,341-5,088) | 288 (283) | 3,133 (3,110) |
| v0.265.0 | Chromium | 29,911 | 3,259 (3,236-4,983) | 3,280 (3,221-4,866) | 301 (294) | 3,122 (3,066) |
| v0.256.0 | WebKit | 28,215 | 1,294 (1,286-2,024) | 1,301 (1,253-1,974) | 19 (2) | 1,094 (0) |
| v0.265.0 | WebKit | 28,211 | 1,264 (1,252-1,969) | 1,238 (1,224-2,021) | 18 (2) | 1,061 (0) |

v0.256.0 計測は main 計測の約 2 時間後に実施（Chromium はその間にブラウザ再起動）。

## 未検証

- WebKit 内部で O(N²) を生む具体処理（条件「column flex + flex 行 + 絶対配置子孫」までは特定済みだがエンジンプロファイラ未確認）
- Chromium で同名 anchor 多数時に layout が超線形化するエンジン内部理由（メニューが閉じて anchor 参照要素が 0 個の時にも重い）
- 両修正後に残る push script（状態 B で Chromium 約 190ms、WebKit 約 240ms）の内訳（WebSocket `onmessage` 1 回、DOM 変更は 2 ノードのみ）
- WebKit 状態 C で TL 内 1 箇所変更後の `offsetHeight` が 0ms なのに次フレームまで約 1 秒掛かる理由（状態 B では同読み取りに 950ms）
- 候補適用時の画面内検索・着地・スクロール保持・🔔🔐 フィルタ（上の「未確認」）
- 実 Safari と headed Chrome での計測値（headless Chrome 157 と playwright WebKit `Version/27.2` のみで計測）
- 自作 transcript（状態 B）と実運用セッションにおける吹き出し・fold・コード比率の一致度
