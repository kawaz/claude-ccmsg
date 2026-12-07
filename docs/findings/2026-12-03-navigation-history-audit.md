# webui ブラウザ履歴 (Navigation API) の棚卸し

- Date: 2026-12-03
- 対象: ccmsg v0.470.0 の webui (`packages/webui/src/client/navigation.ts` および URL を変更する全呼び出し元・リンク)、Playwright 1.65.1 の Chromium (headless shell) および WebKit
- 動機: kawaz「ナビゲーション API で余計なことしすぎなんじゃねーの? 履歴追加すべきアクションとリプレースとが出鱈目なせいで戻るボタンとかが殆ど期待通りに動いたことがねぇんだけど。」
- 方法:
  - コード調査: `navigation.navigate` / `pushNavigation` / `replaceNavigation` / `pushSidebarState` / `history.*` / `location.*` / `navigate`・`currententrychange` リスナ / `<a href>` を全件 grep して精査した
  - 実ブラウザ計測: [2026-12-03-navigation-history-audit.e2e.ts](./2026-12-03-navigation-history-audit.e2e.ts) (観測専用スクリプト、製品テストではない)。E2E ハーネスの隔離 daemon へ試験用セッション 2 本 (A はサブエージェント 1 体と TL の Read 行を保持) を hello させ、各ステップの URL・`navigation.entries()`・現在 index・表示画面・発火した `navigate` イベント (種別およびアプリ側 `preventDefault` 有無) を記録した (実 Claude Code セッションへは未送信)
  - WebKit は画面消灯中にポインタクリックが届かないため (`packages/webui/e2e/screen.ts`)、WebKit のみ要素の `click()` で操作した (リンク既定遷移は同一 `navigate`)。戻る / 進むはヘッダの `←` / `→` (`navigation.back()` / `forward()`、ブラウザ標準と同じ traverse)
  - 「期待」基準は委譲時の指針に基づく: 別場所へ移動した感覚のある操作 (別セッション・別ファイル・サブエージェント TL・タブ移動) は `push`、その場の見え方調整 (位置・ペイン開閉・フィルタ・入力途中・自動正規化) は `replace`、自動動作 (daemon push・初回補完) は履歴を増やさない

## 判明した事実

- Chromium と WebKit の記録は全ステップで完全一致した (entry 数・index・URL・`navigate` 種別)。以下は両エンジン共通の事実
- 履歴の積み方を決定する箇所が 2 層に分かれている: 呼び出し元が `pushNavigation` / `replaceNavigation` を選ぶ層と、`navigation.ts` の `navigate` リスナが遷移を `preventDefault` して別遷移へ出し直す層。後者が URL 形状のみから `push` を `replace` へ降格させるため、呼び出し元の操作意図が失われる
- `navigate` リスナは 4 種類の横取りを行う (後述「`navigate` の横取り」)。1 クリックで最大 3 回の `navigate` イベントが発生する (パネルを開いたままサイドバーのセッションをクリックした場合: `sb.*` 持ち越し出し直し → `/s/<sid>` 復元キャンセル → 復元先へ `push`)
- 問題の根本原因は 4 点に集約される:
  - **R1: コンテンツ内リンクまでタブ切替とみなして `replace` に降格させる**。同一セッションの Timeline ⇄ Files (⇄ Status / Terminal) 遷移はすべて `replace` へ落とされる (`isSameSessionTabChange`)。タブバーだけでなく、TL の Read / Write / Edit パス・添付パス・本文ファイルパスリンク・コメント箇所リンク・Files コメントから TL コメント一覧へのリンク・Files 表示中の 🔔🔐 も巻き込まれる。実測では「セッション B → A の TL で Read パスから Files を開く → 戻る」で A の TL ではなく B へ戻った (A の TL の entry が Files に上書きされて消失)
  - **R2: タブの `replace` が直前に `push` したファイル entry を上書きする**。実測では Files で `README.md` → `docs/b.md` を開いた (各 `push`) 後に Status タブ → Timeline タブへ移ると、`b.md` の entry が Status → Timeline と上書きされた。以降「戻る」で `b.md` に二度と戻れず、`Timeline (元 b.md) → README.md` と飛ぶ
  - **R3: 戻った先で自動復元が entry を書き換え、同一 URL の entry が 2 つ連続する**。タブ `replace` で残った path なし `/s/<sid>/files` へ戻ると、`SessionView` の「最後に見たファイルの復元」が `replace` でその entry を `?path=README.md` へ書き換える。直後の entry も `?path=README.md` のため、「戻る」を 1 回押しても画面が変わらない (実測: 戻る 8 → 戻る 9)
  - **R4: 存在しないセッションの entry への「戻る」をキャンセルする** (コード確認のみ、未再現)。リスナは traverse にも `missingTarget` を適用して `preventDefault` する。traverse の `navigate` は両エンジンとも `cancelable: true` のため、キャンセルされると「戻る」が無反応になり本文に「見つからない」が出るだけになる (`sessionTrees` はクリアされないため同一タブで一度開いたセッションは該当しない。リロード後かつ `peers` / `agents` / ブックマークのいずれにも存在しないセッションへの traverse で発生しうる。検証では切断セッションも `peers` に残るため未再現)
- 委譲時基準と過去の kawaz 裁定に不整合がある: 委譲基準ではタブ切替は `push` だが、`docs/issue/archive/2026-07-26-webui-url-structure-redesign.md` 確定仕様 (kawaz 裁定 2026-07-26) は「タブ切替は `replace`、セッション / room 移動は `push`」としていた。一方で同仕様はヘッダ戻る / 進むの用途に「TL と Files を行き来する日常操作」を挙げており、`replace` 仕様と矛盾している。下表ではタブバー切替を「要裁定」とした
- 並行調査中の「sessions を隠してサブエージェント TL から呼び出し元へ戻るとエージェント一覧が開かなくなる」不具合について: 当該経路の遷移は素の `push` 2 回のみでリスナの横取りは一切なく、エージェント一覧の開閉 (`paneTreesOpen`) も URL・履歴に載らない store 専用状態だった。幅 390px で `scrollLeft` により sessions を隠して検証した範囲では復帰後も一覧が表示されており、Navigation API の `push` / `replace` 起因の兆候はない (実タッチスワイプ経路は未検証)

## 実用的な示唆 / ベストプラクティス

- 「どの操作か」を知っているのは呼び出し元 (クリックされたボタン・リンク) のみであり、リスナが URL 形状から後付け推測すると R1 が必然的に発生する。`push` / `replace` は操作側で明示し、リスナの出し直しを廃する構成へ寄せるべき (後述「修正方針案」)
- 自動正規化 (canonical path、`/files` 復元) は新規遷移時のみ実行し、traverse で戻った entry は書き換えない (書き換えると履歴列自体が破壊される: R3)
- traverse はキャンセルしない。遷移先が消滅していても entry に着地した上で本文へ「見つからない」を表示する方が、standalone webapp で詰まない設計 (2026-07-26 救済 4〜6) とも整合する
- 方針決定後に本観測スクリプトを期待値付き E2E (`packages/webui/e2e/`) へ昇格させれば回帰を防げる

## 全遷移箇所の棚卸し

「現行の挙動」出典: 観 = 実ブラウザ観測 (後述「観測記録」)、コ = コード確認。「`push → replace`」は呼び出し元が `push` だがリスナが `replace` へ降格させる遷移。

### 呼び出し元が履歴方式を選択している箇所

| # | 操作 | 変更される URL 部分 | 現行 | 現行で「戻る」時の挙動 | 期待 | 判定 |
|---|---|---|---|---|---|---|
| 1 | サイドバーのセッション行・リンク (`SessionList`) | path (`/s/<sid>` → 復元先) | `/s/<sid>` を取消し復元先へ `push` (同一セッションなら `replace`) | クリック前の場所へ (観) | `push` | 正しい |
| 2 | Files ツリーのファイル (`FileTree` の `<a>`) | query `path` (`section`) | `push` | 前のファイルへ (観) | `push` | 正しい |
| 3 | Files での新規ファイル作成後 (`FileTree`) | query `path` | `push` | 前のファイルへ (コ) | `push` | 正しい |
| 4 | ファイルパス正規化 (`FilesPanes`、絶対パス表記へ) | query `path` | `replace` | 正規化前と同じ場所の前へ (コ) | `replace` | 正しい |
| 5 | path なし Files 到達時の最終ファイル復元 (`SessionView`) | query `path` | `replace` | traverse 復帰時にも発火し戻った entry を書き換える (観、R3) | 新規到達時のみ `replace`、traverse 時は不変 | 誤り |
| 6 | TL メッセージクリックによる位置選択 (`usePositionPin.selectPosition`) | path の position | `replace` | 位置選択前の場所へ (観) | `replace` | 正しい |
| 7 | TL 最下部到達・ウィンドウ外位置の head 復帰 (`usePositionPin`) | path の position | `replace` | (自動、履歴増なし) (コ) | `replace` | 正しい |
| 8 | フィルタ内項目クリックで該当位置へ (`landOn`、フィルタ解除) | position、`filter` 解除・`seek=true` | `replace` | フィルタ適用前の場所へ (コ) | `replace` (DR-0050 / DR-0058) | 正しい |
| 9 | フィルタ解除 (`leaveFilter`) | `filter` | `replace` | 同上 (コ) | `replace` | 正しい |
| 10 | サイドバーの 🔍 / + 新規パネルを開く (`pushSidebarState`) | `sb.panel` | `push` | パネルが閉じる (観) | 要裁定 Q3 | 要裁定 |
| 11 | 同パネルを閉じる (トグル / ×、`pushSidebarState(CLOSED)`) | `sb.*` 削除 | `push` | パネルが開き直す (観) | 要裁定 Q3 | 要裁定 |
| 12 | Session Search 検索実行 (`runSearch`) | `sb.search` | `replace` | (履歴増なし) (コ) | `replace` (url-grammar) | 正しい |
| 13 | Session Search 結果を開く (`openResult`) | path (別セッション TL、`sb.*` 維持) | `push` | 前の場所へ (コ) | `push` | 正しい |
| 14 | Session Search 結果の resume (`resumeResult`) | `sb.panel=new` + 起動パラメータ | `push` | 検索パネルへ戻る (コ) | 要裁定 Q3 | 要裁定 |
| 15 | ヘッダの ⏳ (`/usage`) | path | `push` | 前の場所へ (コ) | `push` | 正しい |
| 16 | `/usage` のタブ (クオータ / 使用量 / カタログ、`UsageView`) | path | `push` | 前のタブへ (コ) | 要裁定 Q1 (セッションタブと統一するか) | 要裁定 |
| 17 | 使用量の期間ボタン (`UsageStats`) | path の period | `push` | 前の期間へ (コ) | 要裁定 Q4 | 要裁定 |
| 18 | 使用量の日数入力 (`UsageStats`) | query `days` | `push` | 前の日数へ (コ) | `replace` (見た目調整) または要裁定 Q4 | 要裁定 |
| 19 | GLOBALS の接続先切替 (`SidebarGlobals`、`location.assign`) | origin | 文書遷移 (`push`) | 元 origin へ (コ) | `push` | 正しい |
| 20 | ヘッダの `←` / `→` (`App`) | — | `navigation.back()` / `forward()` | — | — | 正しい |
| 21 | `/s/<sid>` 直接オープン時の初回復元 (`setupNavigation`) | path | `replace` | 開く前のページへ (コ) | `replace` | 正しい |
| 22 | サイドバー開閉 (`#menu-toggle`、`sidebar/set`)、狭幅 `#layout` 横スクロール | (URL 非搭載) | 履歴なし | 影響なし (観) | 履歴なし | 正しい |
| 23 | 左ペイン (エージェント一覧 / ファイルツリー) 開閉・スワイプ収納 | (URL 非搭載) | 履歴なし | 影響なし (観) | 履歴なし | 正しい |

### `<a href>` 既定遷移 (リスナが処理する箇所)

| # | 操作 | 変更される URL 部分 | 現行 | 現行で「戻る」時の挙動 | 期待 | 判定 |
|---|---|---|---|---|---|---|
| 24 | セッションタブバー (Files / Timeline / Status / Terminal、`Tabs`) | path の tab | `push → replace` | タブ往復に戻れずセッション前へ戻る。直前ファイル entry も上書き消失 (観、R2) | 要裁定 Q1 | 要裁定 (R2 は誤り) |
| 25 | TL の Read / Write / Edit 行パス (`tl-file-tool-path`) | TL → `/files?path=` | `push → replace` | TL でなく TL 前の場所へ戻る (観、R1) | `push` | 誤り |
| 26 | TL 添付ファイルパス (`tl-attachment-file-path`)・本文ファイルパスリンク (`filepath-linker` / `markdown-link`) | TL → `/files?path=` | `push → replace` | 25 と同じ (コ、R1) | `push` | 誤り |
| 27 | TL コメント箇所リンク (`tl-comment-place`) | TL → `/files?path=` | `push → replace` | 25 と同じ (コ、R1) | `push` | 誤り |
| 28 | Files コメントから TL コメント一覧へ (`FileComments`) | Files → TL `?filter=comment` | `push → replace` | Files でなく Files 前の場所へ戻る (コ、R1) | `push` | 誤り |
| 29 | 同一セッション TL 上で 🔔🔐 等バッジ押下 (`NotificationBadges`) | `filter` | `push → replace` | フィルタ適用前の場所へ (コ) | `replace` (DR-0050 §4 U10) | 正しい |
| 30 | 同一セッション Files / Status 上で同バッジ押下 (TL 外バッジ、Sessions 行の 🔔🔐) | tab と `filter` | `push → replace` | Files / Status 前の場所へ (コ、R1) | `push` | 誤り |
| 31 | 別セッション行の 🔔🔐、`MemberChip`、TL 送信元リンク (`actions.tsx`)、`SessionCreator` / `RoomReadOnlyNote` のリンク | path (別セッション) | `push` (`/s/<sid>` は #1 と同様) | 前の場所へ (コ) | `push` | 正しい |
| 32 | エージェント一覧項目・TL の 🤖 カード名 (`agent-tree-label` / `tl-agent-name-link`) | TL → `/timeline/agent/…` | `push` | 呼び出し元 TL へ (観) | `push` | 正しい |
| 33 | サブエージェント TL 見出しの戻るリンク (`tl-agent-header-back`、Agy 含む) | `/timeline/agent/…` → `/timeline/head` | `push` | サブエージェント TL へ戻る (観) | 要裁定 Q2 | 要裁定 |
| 34 | エージェント一覧の main (`AgentTreePanel` の `timelineHref(sid)`) | `/timeline/head` | `push` | 前の TL へ (コ) | `push` | 正しい |
| 35 | Files ファイル内検索結果・「もしかして」候補・MD プレビュー内ファイルリンク (`FileSearchPanel` / `FileViewer`) | query `path` | `push` | 前のファイルへ (コ) | `push` | 正しい |
| 36 | MD プレビュー・カタログ目次 `#…`、Bash command/result `#…` (後者は `preventDefault` でスクロールのみ) | hash | 前者はブラウザ既定 (hash `push`、リスナ対象外)、後者は遷移なし | 前の hash 位置へ (コ) | `push` (ページ内位置) | 正しい |
| 37 | room 一覧・メッセージアンカー・前スレ / 次スレ (`RoomList` / `TimelineItem`) | `/r/<room>(/m<mid>)` | `push` | 前の room / メッセージへ (コ) | room は `push`、メッセージアンカーは TL 位置 (#6、`replace`) と揃えるか要裁定 Q5 | 要裁定 |
| 38 | `ErrorView` 復帰ボタン、`ServiceStatus` の `/usage#…` | path | `push` | 前の場所へ (コ) | `push` | 正しい |

### store が URL を参照する箇所

- `store.ts` の `locator/changed` はリスナの `intercept` ハンドラからのみ dispatch される (`setupNavigation` の `apply`)。URL 書き換えは行わない。store の `sidebar` も URL の `sb.*` からの派生値であり他経路からの変更はない
- `useNavigationHistory.ts` は `currententrychange` を購読して `canGoBack` / `canGoForward` / hash を読むのみで履歴を変更しない
- `viewer-scroll-store.ts` は entry の key ごとにファイルビューアのスクロール位置を保持する。`replace` では key が維持されるためタブ切替で同一 key に別内容が入り、path 照合で弾く設計になっている (コメントにも「タブ切替で同一 entry を使い回す」とあり、R2 上書きを前提としている)

## `navigate` の横取り (`navigation.ts` の `setupNavigation`)

リスナは reload・hash のみ遷移・他 origin・intercept 不可遷移には介入しない。それ以外で以下 4 種の横取りを行う。traverse は 1・4 の対象外だが 2 の対象になる (3 は形式上対象だが `/s/<sid>` が履歴に残らないため実質非該当)。全遷移で `BEFORE_NAVIGATION_EVENT` を発火し、セッション離脱時に `saveRecent` を書き出す。

| 横取り処理 | 内容 | 根拠 | 観測 | 評価 |
|---|---|---|---|---|
| 1. `sb.*` 持ち越し | パネル開放中に `info` 印 (`sidebar: "composed"`) のない `push` / `replace` を取消し、現 `sb.*` を付与して同種遷移を出し直す | url-grammar「path 遷移では `sb.*` 継承」、DR-0021 (検索結果選択後もパネル維持) | パネル開放中にサイドバーのセッションを押すと `navigate` が 3 回発火 (段 12・13) | 結果は妥当だが毎クリック 2 段遷移となる。「余計なこと」候補 |
| 2. 存在しない対象の取消 | 対象セッション / room がなければ取消し `navigation/missing` を表示。traverse にも適用 | 2026-07-26 確定仕様 予防 2 (standalone 詰まり防止) | 未再現 (R4) | traverse 適用は誤り。「戻る」が無効化される |
| 3. `/s/<sid>` 復元 | 取消して、当該セッションの最終閲覧 URL (`localStorage`、非同期検証後) へ `push` (同一セッションなら `replace`) | 2026-07-26 確定仕様「既定タブとリダイレクト」「recent 保存」 | 1 クリックで `navigate` 2 回、entry 1 件 (段 1) | 妥当 (復元先検証が非同期のため現行構造) |
| 4. タブ・フィルタの `push` → `replace` 降格 | 同一セッションの tab 変更 `push` (`isSameSessionTabChange`)、同一 TL の `filter` のみ変更 `push` (`isTimelineFilterChange`) を取消し `replace` で出し直す | 2026-07-26 確定仕様「タブ切替は `replace`」、DR-0050 §4 U10 | 段 3・6・7・F1 | **R1 の直接原因**。URL 形状判定のためタブバー以外のリンク (#25〜28・30) も巻き込む。フィルタ側も呼び出し元 (バッジ) で `replace` を指定すればリスナ推測は不要 |

kawaz 指摘の「余計なことしすぎ」に該当するのは主として **4 (および派生する R1 / R2)**、次いで **1**。2 は traverse 適用のみが過剰、3 は仕様どおり。

## 要裁定事項

### Q1: セッションタブバー (Files / Timeline / Status / Terminal) の切替

推奨: **案 a (`push`)**。委譲基準 (タブ移動 = 別場所への移動) および 2026-07-26 確定仕様が戻る / 進むボタンに期待した用途 (TL ⇄ Files 往復) に合致し、R2 (開いたファイル entry の上書き) も構造的に解消する。

| 観点 | 案 a: `push` | 案 b: `replace` (現行、2026-07-26 裁定) |
|---|---|---|
| TL → Files → Status 後の「戻る」 | Files → TL → セッション前 | 一気にセッション前へ |
| Files で README → `b.md` → Status → 「戻る」 | `b.md` → README → … | Timeline (`b.md` 消失) → README (R2) |
| 履歴長 | タブ往復分だけ増加 | 増加しない |
| 別セッションへ戻る押下回数 | タブ往復回数に比例 | 1 回 |

案 b を維持する場合、R2 回避に「直前 entry がファイル `push` ならタブ切替も `push`」等の例外分岐が必要になりリスナの推測がさらに複雑化する。`/usage` タブ (#16) は Q1 の結論に揃える。

### Q2: サブエージェント TL 見出しの「戻る」リンク

推奨: **案 b**。「呼び出し元に戻る」意図のリンクであり、直後にブラウザ「戻る」を押してサブエージェント TL に逆戻りするのは期待と逆。

| 案 | 戻るリンクの動作 | 直後に「戻る」を押した遷移先 |
|---|---|---|
| a: `push` (現行) | 呼び出し元 TL を `push` | サブエージェント TL (観: 戻る 6 / P4) |
| b: 直前 entry が同一セッションの呼び出し元 TL なら `navigation.back()`、それ以外は `push` | 履歴を 1 つ戻る | 呼び出し元 TL のさらに前 |
| c: `replace` | サブエージェント TL entry を呼び出し元で置換 | 同一呼び出し元 TL が重複 |

### Q3: サイドバーパネル (新規・検索) の開閉とパネル間切替

推奨: **案 b**。現行は閉じた後に「戻る」を押すとパネルが開き直り (観: 戻る 4)、url-grammar の「戻るで閉じられる」と非対称になっている。

| 案 | 開く | 閉じる (トグル / ×) | 閉じた後の「戻る」 |
|---|---|---|---|
| a: 双方 `push` (現行) | `push` | `push` | パネルが開き直す |
| b: 開くは `push`、閉じるは直前 entry が開く前の同一 path なら `navigation.back()`、それ以外は `replace` | `push` | `back` または `replace` | パネルを開く前のさらに前へ |
| c: 双方 `replace` | `replace` | `replace` | 履歴に残らない (「戻るで閉じられる」を廃止) |

検索結果からの resume (#14、検索パネル → 起動パネル) も同方針に揃える。

### Q4: `/usage` 使用量の期間 (日 / 週 / 月) と日数

推奨: 期間は Q1 と統一 (タブ相当)、日数は `replace` (同一表の表示調整であり打ち直しのたびに履歴を積むべきでない)。

| 案 | 期間ボタン | 日数入力 |
|---|---|---|
| a: 現行 | `push` | `push` |
| b | Q1 と統一 | `replace` |
| c | `replace` | `replace` |

### Q5: room のメッセージアンカー

room は読み取り専用で導線が少ない (DR-0036)。TL の位置選択 (#6、`replace`) に合わせるか、リンク遷移 (`push`、現行) のままとするか。優先度低。

## 修正方針案

推奨: **案 A**。R1〜R3 の根本原因は「操作種別を知らないリスナが URL 形状だけで積み方を上書きする」点にあり、案 A はその層自体を廃止する。案 B は層を残して条件を足すため新規リンク追加時に再発しうる。

- **案 A: 積み方は操作側で決定し、リスナの出し直しを廃止する**
  - `navigation.ts` に操作種別から `push` / `replace` を決める単一エントリポイントを設ける (場所移動 = `push`、見え方調整 = `replace`、自動正規化 = `replace` かつ traverse 時 no-op)
  - `<a href>` は既定どおり `push` とし、見え方調整に該当するリンク (バッジ、Q1 が b ならタブバー) はリンク側が明示的に `replace` を指定する (`onClick` で `replaceNavigation`、または `info` に種別を載せリスナは参照のみ)
  - リスナの横取り 4 (タブ・フィルタ降格) を撤去し、横取り 2 から traverse を除外する。横取り 1 (`sb.*` 持ち越し) は維持するか、リンク `href` 生成時に `sb.*` を付与して出し直しを廃するかを選択する (後者はパネル開閉でリンク再描画が生じる)
  - `SessionView` 復元 (#5) と `FilesPanes` 正規化 (#4) は `currententrychange` の `navigationType === "traverse"` 時に書き換えを行わない
- **案 B: リスナを維持し判定を精緻化する**
  - `isSameSessionTabChange` の降格をタブバー由来 (`info` マーカー付き) に限定する。R1 は直るが R2 (Q1 = b の場合) とマーカー付け忘れリスクが残る

いずれの案でも方針確定後、[観測スクリプト](./2026-12-03-navigation-history-audit.e2e.ts) を期待値付き E2E (`packages/webui/e2e/`) へ移行して履歴列を固定する。

## DR・設計文書と実装の乖離

| 文書 | 記載内容 | 実装 | 乖離内容 |
|---|---|---|---|
| `docs/issue/archive/2026-07-26-webui-url-structure-redesign.md` 確定仕様「history の積み方」 | タブ切替は `replace`、セッション / room 移動は `push` | タブバーに加え同一セッション内で tab が変わる全リンクを `replace` へ降格 | URL 形状判定によりコンテンツ内リンク (#25〜28・30) まで巻き込み |
| 同「グローバルヘッダの back / forward ボタン」 | 用途 2: TL と Files を行き来する日常操作の利便性 | タブ移動が `replace` のため TL ⇄ Files を「戻る」で往復不能 | 同一文書内の「タブ切替は `replace`」と自己矛盾 |
| 同「standalone webapp で詰まない設計」予防 2 | 存在しないセッション / room への遷移は intercept して中止 | traverse まで中止 | 「戻る」が無反応化 (救済 6「戻れる場合のみ戻るボタン」とも不整合) |
| `docs/design/webui-url-grammar.md`「`sb.*`」 | パネル開閉自体が遷移 (`push`)、戻るで閉じられる | 開く・閉じる双方を `push` | 閉じた後の「戻る」でパネルが開き直す |
| 同「ページ固有 query」の `filter` | `filter` のみ変更は `replace` | 同一 TL 内は `replace`、Files 等からフィルタ付き TL へはタブ降格で `replace` | フィルタ規則ではなくタブ降格による `replace` (R1 の一部) |
| DR-0050 §4 U10 | フィルタ切替は `replace` | リスナが `push` を `replace` へ降格して実現 | 呼び出し元 (バッジ) は `push` のままで意図を伝えていない |

## 観測記録

`s/A`・`s/B` は試験セッション、`agent` はサブエージェント TL (`/timeline/agent/sub/<id>`)。「index / 数」は `navigation.currentEntry.index` / `entries().length`。「navigate」は当該ステップの `navigate` イベント種別で、`(取消)` はアプリ側 `preventDefault` あり。Chromium・WebKit で全値一致。

### 主要操作列 (1400×900)

| 段 | URL | index / 数 | 画面 | navigate |
|---|---|---|---|---|
| 0 `/` を開く | `/` | 0 / 1 | — | — |
| 1 サイドバーで A | `s/A/timeline/head` | 1 / 2 | Timeline | push(取消), push |
| 2 TL メッセージを押す | `s/A/timeline/<uuid>` | 1 / 2 | Timeline | replace |
| 3 Files タブ | `s/A/files` | 1 / 2 | Files | push(取消), replace |
| 4 `README.md` を開く | `s/A/files?path=README.md` | 2 / 3 | Files `README.md` | push |
| 5 `docs/b.md` を開く | `s/A/files?path=docs%2Fb.md` | 3 / 4 | Files `b.md` | push |
| 6 Status タブ | `s/A/status` | 3 / 4 | Status | push(取消), replace |
| 7 Timeline タブ | `s/A/timeline/head` | 3 / 4 | Timeline | push(取消), replace |
| 8 エージェント一覧からサブエージェント | `s/A/…/agent` | 4 / 5 | agent TL | push |
| 9 見出しの戻るリンク | `s/A/timeline/head` | 5 / 6 | Timeline | push |
| 10 sessions 隠す / 出す (☰) | (変化なし) | 5 / 6 | サイドバー有無のみ | — |
| 11 🔍 で検索パネルを開く | `…/head?sb.panel=search` | 6 / 7 | パネルあり | push |
| 11b 🔍 で閉じる | `s/A/timeline/head` | 7 / 8 | パネルなし | push |
| 11c 🔍 で開く | `…/head?sb.panel=search` | 8 / 9 | パネルあり | push |
| 12 サイドバーで B | `s/B/timeline/head?sb.panel=search` | 9 / 10 | B、パネルあり | push(取消), push(取消), push |
| 13 サイドバーで A | `s/A/timeline/head?sb.panel=search` | 10 / 11 | A、パネルあり | push(取消), push(取消), push |
| 戻る 1 | `s/B/…?sb.panel=search` | 9 / 11 | B | traverse |
| 戻る 2 | `s/A/…?sb.panel=search` | 8 / 11 | A、パネルあり | traverse |
| 戻る 3 | `s/A/timeline/head` | 7 / 11 | パネルなし | traverse |
| 戻る 4 | `s/A/…?sb.panel=search` | 6 / 11 | **パネルが開き直す** (Q3) | traverse |
| 戻る 5 | `s/A/timeline/head` | 5 / 11 | Timeline | traverse |
| 戻る 6 | `s/A/…/agent` | 4 / 11 | **agent TL** (Q2) | traverse |
| 戻る 7 | `s/A/timeline/head` | 3 / 11 | **Timeline (段 5 の `b.md` 跡地、R2)** | traverse |
| 戻る 8 | `s/A/files?path=README.md` | 2 / 11 | Files `README.md` | traverse |
| 戻る 9 | `s/A/files?path=README.md` | 1 / 11 | **画面不変 (R3)**、段 1 の TL 跡地 | traverse, replace |
| 戻る 10 | `/` | 0 / 11 | — | traverse |

進む 1〜10 は戻るの逆順をそのまま辿り、戻る 9 で書き換わった entry 1 も `?path=README.md` のままになった。段 1 の A TL・段 2 の選択位置・段 5 の `b.md` へは戻る / 進むいずれでも到達不能となる。

### TL ファイルリンク (1400×900)

| 段 | URL | index / 数 | entries | navigate |
|---|---|---|---|---|
| F0 A の TL → サイドバーで B → サイドバーで A | `s/A/timeline/head` | 2 / 3 | `s/A/timeline/head`, `s/B/timeline/head`, `s/A/timeline/head` | (省略) |
| F1 TL の Read 行パスを押す | `s/A/files?path=<cwd>/README.md` | 2 / 3 | `s/A/timeline/head`, `s/B/timeline/head`, `s/A/files?path=…` | push(取消), replace |
| F2 戻る | `s/B/timeline/head` | 1 / 3 | (同上) | traverse |

A の TL からファイルを開いて「戻る」を押すと、A の TL ではなく B へ戻ってしまう (R1)。

### モバイル幅 (390×844): sessions 収納状態でサブエージェント TL から戻る

| 段 | URL | index / 数 | エージェント一覧 | navigate |
|---|---|---|---|---|
| P0 A の TL を開く | `s/A/timeline/head` | 0 / 1 | 非表示 (狭幅初期値) | — |
| P1 `#layout` を右端までスクロール (sessions 収納) | (同一) | 0 / 1 | 非表示 | — |
| P1b 左ペインボタンで表示 | (同一) | 0 / 1 | 表示 | — |
| P2 サブエージェント | `s/A/…/agent` | 1 / 2 | 表示 | push |
| P3 見出しの戻るリンク | `s/A/timeline/head` | 2 / 3 | 表示 | push |
| P4 戻る | `s/A/…/agent` | 1 / 3 | 表示 | traverse |
| P5 戻る | `s/A/timeline/head` | 0 / 3 | 表示 | traverse |

この経路でリスナの横取りはなく、エージェント一覧も復帰後に表示を維持した (sessions 収納はタッチスワイプではなくスクリプトの `scrollLeft` で実施)。

### 切断済みセッション entry へのリロード後「戻る」

| 段 | URL | index / 数 | navigate |
|---|---|---|---|
| G0 試験セッション C の TL | `s/C/timeline/head` | 0 / 1 | — |
| G1 サイドバーで A | `s/A/timeline/head` | 1 / 2 | push(取消), push |
| G2 C の接続切断 | (同一) | 1 / 2 | — |
| G3 リロード | (同一) | 1 / 2 | — |
| G4 戻る | `s/C/timeline/head` | 0 / 2 | traverse (取消なし) |

切断済みセッションも `peers` に残るため R4 の条件 (どこにも存在しないセッション) にならず、traverse は通過した (R4 はコード確認のみ、未再現)。

## 観測スクリプトの実行方法

リポジトリルートで以下を実行する:

```bash
env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CCMSG_SID \
  bun test --preload ./packages/webui/e2e/screen-check.ts ./docs/findings/2026-12-03-navigation-history-audit.e2e.ts | grep '^NAVLOG '
```

各ステップが `NAVLOG ` プレフィックス付きの 1 行 JSON (URL、`entries()`、index、画面、`navigate` / `currententrychange` 記録) で出力される。`just e2e` (`packages/webui/e2e/*.e2e.ts`) の対象外。
