# webui のブラウザの履歴 (Navigation API) の棚卸し

- Date: 2026-12-03
- 対象: ccmsg v0.470.0 の webui (`packages/webui/src/client/navigation.ts` と、URL を変える全ての呼び出し元・リンク)、playwright 1.65.1 の Chromium (headless shell) と WebKit
- 動機: kawaz「ナビゲーション API で余計なことしすぎなんじゃねーの? 履歴追加すべきアクションとリプレースとが出鱈目なせいで戻るボタンとかが殆ど期待通りに動いたことがねぇんだけど。」
- 方法:
  - コード: `navigation.navigate` / `pushNavigation` / `replaceNavigation` / `pushSidebarState` / `history.*` / `location.*` / navigate・currententrychange の listener / `<a href>` を grep で全部拾い、1 つずつ読んだ
  - 実ブラウザ: [2026-12-03-navigation-history-audit.e2e.ts](./2026-12-03-navigation-history-audit.e2e.ts) (観測用、製品の試験ではない)。e2e の harness の隔離 daemon に、試験自身のセッション 2 つ (A はサブエージェント 1 つと TL の Read の行を持つ) を hello させ、各段で URL・`navigation.entries()`・今の entry の index・見えている画面・その段で起きた navigate イベント (種類と、app が `preventDefault` したか) を記録した。Claude Code のセッションには何も届かない
  - WebKit は画面が消えている間ポインタの click がページに届かない (`packages/webui/e2e/screen.ts`) ので、WebKit だけ要素の `click()` で押した (リンクの既定動作は同じ navigate)。戻る / 進むはヘッダの ← / → (`navigation.back()` / `forward()`、ブラウザの戻ると同じ traverse)
  - 「期待」の基準は委譲時の指示: 別の場所へ行ったと感じる操作 (別のセッション・ファイル・サブエージェントの TL、タブの移動) は push、その場の見た目の調整 (位置、ペインの開閉、フィルタ、入力途中、自動の正規化) は replace、自動の動き (daemon の push、初回の補完) は履歴を増やさない

## 判明した事実

- Chromium と WebKit の記録は全段で一致した (entry の数・index・URL・navigate の種類)。以下の観測は両エンジン共通
- 履歴の積み方を決めている所が 2 層ある。呼び出し元が `pushNavigation` / `replaceNavigation` を選ぶ層と、`navigation.ts` の navigate の listener が遷移を `preventDefault` して別の遷移に出し直す層。後者が URL の形だけを見て push を replace に落とすため、呼び出し元の意図 (どの操作か) が届かない
- navigate の listener は 4 種類の横取りをしている (下の「navigate の横取り」)。1 回のクリックで navigate イベントが最大 3 回起きる (パネルを開いたままサイドバーのセッションを押した時: sb の持ち越しで出し直し → `/s/<sid>` の復元で取り消し → 復元先へ push)
- 誤りの根は 4 つ:
  - **R1 コンテンツの中のリンクまでタブの切り替えと見なして replace にする**。同じセッションの Timeline ⇄ Files (⇄ Status / Terminal) の push は全て replace に落とされる (`isSameSessionTabChange`)。タブのバーだけでなく、TL の Read / Write / Edit の行のパス・添付のパス・本文のファイルパスのリンク・コメントの場所のリンク・Files のコメントから TL のコメント一覧へのリンク・Files にいる時の 🔔🔐 も同じ扱い。実測: セッション B → A の TL で Read の行のパスを押して Files を開き、戻るを押すと A の TL ではなく B へ戻った (A の TL の entry は Files に上書きされて消えた)
  - **R2 タブの replace が、直前に push したファイルの entry を上書きする**。実測: Files で README.md → docs/b.md を開き (各 push)、Status タブ → Timeline タブと移ると、b.md の entry は Status に、さらに Timeline に書き換わった。後で戻るを押すと b.md には二度と戻れず、Timeline (b.md があった場所) → README.md と進む
  - **R3 戻った先で自動の復元が entry を書き換え、同じ URL の entry が 2 つ並ぶ**。タブの replace で残った path なしの `/s/<sid>/files` の entry へ戻ると、`SessionView` の「最後に見たファイルの復元」が replace でその entry を `?path=README.md` に書き換える。直後の entry も `?path=README.md` なので、戻るを 1 回押しても画面が変わらない (実測: back 8 → back 9)
  - **R4 消えたセッションの entry への戻るを取り消す** (コード読みのみ、再現していない)。listener は traverse にも `missingTarget` を当て、該当すれば `preventDefault` する。traverse の navigate は両エンジンとも `cancelable: true` だったので、取り消されれば戻るは何も起こさず、本文に「見つからない」が出るだけになる。`sessionTrees` (そのタブで開いたセッションごとの状態、Files でも Timeline でも載る) は消されないので、そのタブで開いたことのあるセッションは該当しない。リロード後 (sessionTrees が空) に、peers・agents・ブックマークのどれにも無いセッションの entry へ戻る時に起きうる。試験では切断したセッションも peers に残ったため、条件を作れなかった
- 委譲時の基準と、kawaz の過去の裁定が食い違う所がある: タブの切り替えは基準では push だが、`docs/issue/archive/2026-07-26-webui-url-structure-redesign.md` の確定仕様 (kawaz 裁定 2026-07-26) は「タブ切替は replace、セッション/room の移動は push」。同じ確定仕様はヘッダの戻る / 進むの用途に「TL と Files を行ったり来たりする日常操作の利便性」を挙げており、タブの replace とはそれ自体が噛み合っていない (replace だと TL ⇄ Files を戻るで行き来できない)。表ではタブのバーの切り替えを「要裁定」にした
- 並行して調べている「sessions を隠してサブエージェントの TL から呼び出し元に戻るとエージェント一覧が開かなくなる」bug について: その経路の遷移は素の push 2 回 (サブエージェントの TL へ、見出しの戻るリンクで呼び出し元へ) で、listener は横取りしていない。エージェント一覧の開閉 (`paneTreesOpen`) は store だけの状態で URL にも履歴にも載らない。390px で sessions を (指でなくスクリプトの scrollLeft で) 隠し、左ペインを出してから同じ経路を通ると、戻った後もエージェント一覧は出ていた。navigation の push / replace が原因である兆候は無い (指のスワイプの経路は試していない)

## 実用的な示唆 / ベストプラクティス

- 「どの操作か」を知っているのは呼び出し元 (押されたボタン・リンク) だけで、listener が URL の形から後で推測すると R1 が必ず起きる。push / replace は操作の側で決め、listener は出し直しをしない方向に寄せる (下の「直す方針の案」)
- 自動の正規化 (canonical path、`/files` の復元) は「新しく来た時」だけに当て、traverse で戻った entry は書き換えない。戻った entry を書き換えると、戻る / 進むの列そのものが変わる (R3)
- traverse は取り消さない。戻った先が無いなら、その entry に着地したうえで本文に「見つからない」を出す方が、standalone で詰まない設計 (2026-07-26 の救済 4〜6) とも合う
- この観測用 script を、方針が決まった後に期待値付きの e2e (`packages/webui/e2e/`) に移すと、退行を止められる

## 全箇所の表

「今起きること」の出典: 観 = 実ブラウザの観測 (下の「観測の記録」)、コ = コードを読んだ結果。「push → replace」は呼び出し元は push だが listener が replace に落とすもの。

### 呼び出し元が履歴の積み方を選ぶ所

| # | きっかけ | 変わる URL の部分 | 今 | 戻るを押した時に今起きること | 期待 | 判定 |
|---|---|---|---|---|---|---|
| 1 | サイドバーのセッションの行・リンク (`SessionList`) | path (`/s/<sid>` → 復元先) | `/s/<sid>` を取り消し、復元先へ push (同じセッションなら replace) | 押す前の場所へ (観) | push | 正しい |
| 2 | Files のツリーのファイル (`FileTree` の `<a>`) | query `path` (`section`) | push | 前のファイルへ (観) | push | 正しい |
| 3 | Files で新しいファイルを作った後 (`FileTree`) | query `path` | push | 前のファイルへ (コ) | push | 正しい |
| 4 | ファイルのパスの正規化 (`FilesPanes`、絶対の綴りへ) | query `path` | replace | 正規化前と同じ場所の前へ (コ) | replace | 正しい |
| 5 | path なしの Files に来た時の最後のファイルの復元 (`SessionView`) | query `path` | replace | traverse で戻った時にも走り、戻った entry を書き換える (観、R3) | 新しく来た時だけ replace、traverse では書き換えない | 誤り |
| 6 | TL のメッセージを押して位置を選ぶ (`usePositionPin.selectPosition`) | path の position | replace | 位置を選ぶ前の場所へ (観) | replace | 正しい |
| 7 | TL の最下部に来た・窓に無い位置を head に戻す (`usePositionPin`) | path の position | replace | (自動、履歴は増えない) (コ) | replace | 正しい |
| 8 | フィルタの中の項目を押してその位置へ (`landOn`、フィルタを外す) | position、`filter` を外し `seek=true` | replace | フィルタを付ける前の場所へ (コ) | replace (DR-0050 / DR-0058) | 正しい |
| 9 | フィルタを外す (`leaveFilter`) | `filter` | replace | (同上) (コ) | replace | 正しい |
| 10 | サイドバーの 🔍 / + 新規のパネルを開く (`pushSidebarState`) | `sb.panel` | push | パネルが閉じる (観) | 要裁定 Q3 | 要裁定 |
| 11 | 同じパネルを閉じる (トグル・× 、`pushSidebarState(CLOSED)`) | `sb.*` を外す | push | パネルが開き直す (観) | 要裁定 Q3 | 要裁定 |
| 12 | Session Search の検索を実行 (`runSearch`) | `sb.search` | replace | (履歴は増えない) (コ) | replace (url-grammar) | 正しい |
| 13 | Session Search の結果を開く (`openResult`) | path (別セッションの TL、`sb.*` は持ち越し) | push | 前の場所へ (コ) | push | 正しい |
| 14 | Session Search の結果の resume (`resumeResult`) | `sb.panel=new` と起動の欄 | push | 検索のパネルに戻る (コ) | 要裁定 Q3 | 要裁定 |
| 15 | ヘッダの ⏳ (`/usage`) | path | push | 前の場所へ (コ) | push | 正しい |
| 16 | /usage のタブ (クオータ / 使用量 / カタログ) (`UsageView`) | path | push | 前のタブへ (コ) | 要裁定 Q1 (セッションのタブと揃えるか) | 要裁定 |
| 17 | 使用量の期間のボタン (`UsageStats`) | path の period | push | 前の期間へ (コ) | 要裁定 Q4 | 要裁定 |
| 18 | 使用量の日数の入力 (`UsageStats`) | query `days` | push | 前の日数へ (コ) | replace (見た目の調整) か要裁定 Q4 | 要裁定 |
| 19 | GLOBALS の繋ぎ先の切り替え (`SidebarGlobals`、`location.assign`) | origin | 文書の遷移 (push) | 元の origin へ (コ) | push | 正しい |
| 20 | ヘッダの ← / → (`App`) | — | `navigation.back()` / `forward()` | — | — | 正しい |
| 21 | `/s/<sid>` を直接開いた初回の復元 (`setupNavigation`) | path | replace | 開く前のページへ (コ) | replace | 正しい |
| 22 | サイドバーを隠す・出す (`#menu-toggle`、`sidebar/set`)、狭い幅での `#layout` の横スクロール | (URL に載らない) | 履歴なし | 影響なし (観) | 履歴なし | 正しい |
| 23 | 左ペイン (エージェント一覧・ファイルのツリー) の開閉・スワイプで隠す | (URL に載らない) | 履歴なし | 影響なし (観) | 履歴なし | 正しい |

### `<a href>` の既定の遷移 (listener が受ける)

| # | きっかけ | 変わる URL の部分 | 今 | 戻るを押した時に今起きること | 期待 | 判定 |
|---|---|---|---|---|---|---|
| 24 | セッションのタブのバー (Files / Timeline / Status / Terminal、`Tabs`) | path の tab | push → replace | タブの往復は戻れず、セッションに来る前の場所へ。直前に開いたファイルの entry も上書きされる (観、R2) | 要裁定 Q1 | 要裁定 (R2 は誤り) |
| 25 | TL の Read / Write / Edit の行のパス (`tl-file-tool-path`) | TL → `/files?path=` | push → replace | TL ではなく TL に来る前の場所へ (観、R1) | push | 誤り |
| 26 | TL の添付のファイルのパス (`tl-attachment-file-path`)、TL の本文のファイルパスのリンク (`filepath-linker` / `markdown-link`) | TL → `/files?path=` | push → replace | 25 と同じ (コ、R1) | push | 誤り |
| 27 | TL のコメントの場所のリンク (`tl-comment-place`) | TL → `/files?path=` | push → replace | 25 と同じ (コ、R1) | push | 誤り |
| 28 | Files のコメントから TL のコメント一覧へ (`FileComments`) | Files → TL `?filter=comment` | push → replace | Files ではなく Files に来る前の場所へ (コ、R1) | push | 誤り |
| 29 | 🔔🔐 等のバッジ (`NotificationBadges`) を同じセッションの TL で押す | `filter` | push → replace | フィルタを付ける前の場所へ (コ) | replace (DR-0050 §4 U10) | 正しい |
| 30 | 同じバッジを同じセッションの Files / Status にいる時に押す (TL の外のバッジ、Sessions の行の 🔔🔐) | tab と `filter` | push → replace | Files / Status に来る前の場所へ (コ、R1) | push | 誤り |
| 31 | 別のセッションの行の 🔔🔐、`MemberChip`、TL の送り手のセッションのリンク (`actions.tsx`)、`SessionCreator` / `RoomReadOnlyNote` のセッションのリンク | path (別のセッション) | push (`/s/<sid>` は 1 と同じ) | 前の場所へ (コ) | push | 正しい |
| 32 | エージェント一覧の項目・TL の 🤖 カードの名前 (`agent-tree-label` / `tl-agent-name-link`) | TL → `/timeline/agent/…` | push | 呼び出し元の TL へ (観) | push | 正しい |
| 33 | サブエージェントの TL の見出しの戻るリンク (`tl-agent-header-back`、Agy も同じ) | `/timeline/agent/…` → `/timeline/head` | push | サブエージェントの TL へ戻る (観) | 要裁定 Q2 | 要裁定 |
| 34 | エージェント一覧の main (`AgentTreePanel` の `timelineHref(sid)`) | `/timeline/head` | push | 前の TL へ (コ) | push | 正しい |
| 35 | Files のファイル内検索の結果・「もしかして」の候補・md のプレビューのファイルへのリンク (`FileSearchPanel` / `FileViewer`) | query `path` | push | 前のファイルへ (コ) | push | 正しい |
| 36 | md のプレビュー・カタログの目次の `#…`、Bash の command / result の `#…` (後者は `preventDefault` でスクロールだけ) | hash | 前者はブラウザの既定 (hash の push、listener は見ない)、後者は遷移なし | 前の hash の位置へ (コ) | push (ページの中の場所) | 正しい |
| 37 | room の一覧・メッセージのアンカー・前スレ / 次スレ (`RoomList` / `TimelineItem`) | `/r/<room>(/m<mid>)` | push | 前の room / メッセージへ (コ) | room は push。メッセージのアンカーは TL の位置 (6、replace) と揃えるか要裁定 Q5 | 要裁定 |
| 38 | `ErrorView` の復帰のボタン、`ServiceStatus` の `/usage#…` | path | push | 前の場所へ (コ) | push | 正しい |

### store が URL を読む所

- `store.ts` の `locator/changed` は listener の `intercept` の handler からだけ dispatch される (`setupNavigation` の `apply`)。URL を書き換えはしない。store の `sidebar` は URL の `sb.*` から導いた値で、他の経路から変わらない
- `useNavigationHistory.ts` は `currententrychange` を購読して `canGoBack` / `canGoForward` / hash を読むだけで、履歴を変えない
- `viewer-scroll-store.ts` は entry の key ごとにファイルビューアのスクロール位置を覚える。replace は key を保つので、タブの replace で同じ key に別の中身が入る。それを path の照合で弾いている (コメントにも「タブ切替で同一 entry を使い回す」とある)。R2 の上書きを前提にした作りになっている

## navigate の横取り (`navigation.ts` の `setupNavigation`)

listener は reload・hash だけの遷移・他の origin・intercept できない遷移には触らない。それ以外で次の 4 つをする。traverse (戻る / 進む) は 1 と 4 を受けず、2 は受ける。3 は traverse も受けるが、`/s/<sid>` の entry は履歴に残らない (取り消すか replace で復元先に置き換える) ので実際には当たらない。全遷移で `BEFORE_NAVIGATION_EVENT` を投げ、セッションを離れる時は `saveRecent` を書く。

| 横取り | 何をするか | 根拠 | 観測 | 評価 |
|---|---|---|---|---|
| 1. `sb.*` の持ち越し | パネルが開いている時、`info` の印 (`sidebar: "composed"`) の無い push / replace を取り消し、今の `sb.*` を足した URL で同じ種類の遷移を出し直す | url-grammar「path 遷移では `sb.*` が引き継がれる」、DR-0021 (検索の結果を選んでもパネルを開いたまま)、`navigation.ts` のコメント (sb の無いリンクは開いているパネルを保つ) | パネルを開いたままサイドバーのセッションを押すと navigate が 3 回 (12, 13 の段) | 結果は正しいが、リンクを押すたびに遷移が 2 段になる。「余計なこと」の候補 |
| 2. 存在しない対象の取り消し | 対象のセッション / room が無ければ取り消し、`navigation/missing` を出す。traverse にも当たる | 2026-07-26 の確定仕様の予防 2 (standalone で詰まない) | 再現できず (R4) | traverse に当てるのは誤り。戻るが効かなくなる |
| 3. `/s/<sid>` の復元 | 取り消して、そのセッションで最後に見ていた URL (localStorage、検査してから) へ非同期に push (同じセッションなら replace) | 2026-07-26 の確定仕様「既定タブとリダイレクト」「recent の保存」 | 1 回のクリックで navigate 2 回、entry は 1 つ (1 の段) | 正しい。サイドバーのリンクを最初から復元先に向ければ出し直しは要らないが、復元先の検査が非同期なので今の形になっている |
| 4. タブ・フィルタの push を replace に落とす | 同じセッションで tab が変わる push (`isSameSessionTabChange`)、同じ TL で `filter` だけが変わる push (`isTimelineFilterChange`) を取り消し、同じ URL を replace で出し直す | 2026-07-26 の確定仕様「タブ切替は replace」、DR-0050 §4 U10 | 3, 6, 7 の段、F1 の段 | **R1 の原因**。URL の形で判定するので、タブのバー以外のリンク (25〜28, 30) も巻き込む。フィルタの側は呼び出し元 (バッジ) が replace を選べば足り、listener で推測する必要は無い |

kawaz の「余計なことしすぎ」に当たるのは 4 (と、その結果の R1 / R2)、次いで 1 だと考える。2 は traverse への適用だけが過剰、3 は仕様どおり。

## 要裁定

### Q1 セッションのタブのバー (Files / Timeline / Status / Terminal) の切り替え

推奨: **案 a (push)**。理由: 委譲時の基準 (タブを移るのは「別の場所へ行った」) と、2026-07-26 の確定仕様が戻る / 進むのボタンに求めた用途 (TL と Files を行き来する) に合い、R2 (開いたファイルの entry の上書き) が構造上起きなくなる。

| 軸 | 案 a: push | 案 b: replace (今、2026-07-26 の裁定) |
|---|---|---|
| TL → Files → Status の後の戻る | Files → TL → セッションに来る前 | セッションに来る前へ一気に |
| Files で README → b.md → Status → 戻る | b.md → README → … | Timeline (b.md の entry が上書きされて消えている) → README (R2) |
| 履歴の長さ | タブの往復の分だけ伸びる | 伸びない |
| 別のセッションへ戻るまでの押す回数 | タブの往復の回数に比例 | 1 回 |

案 b を続けるなら、R2 を避けるために「今の entry がファイルを開いた push の entry なら、タブの移動は replace でなく push にする」等の条件が要り、listener の推測が増える。/usage のタブ (16) は、Q1 の結論に揃える。

### Q2 サブエージェントの TL の見出しの戻るリンク

推奨: **案 b**。理由: このリンクを押す人は「呼び出し元に戻る」つもりで、直後に戻るを押してサブエージェントの TL が出るのは期待と逆。

| 案 | 戻るリンクの動き | その後に戻るを押すと |
|---|---|---|
| a: push (今) | 呼び出し元の TL を push | サブエージェントの TL (観: back 6 / P4) |
| b: 直前の entry が同じセッションの呼び出し元の TL なら `navigation.back()`、そうでなければ push | 履歴を 1 つ戻る | 呼び出し元の TL に来る前の場所 |
| c: replace | サブエージェントの TL の entry を呼び出し元で置き換え | 同じ呼び出し元の TL がもう 1 つ (重複) |

### Q3 サイドバーのパネル (新規・検索) の開閉と、パネルの間の切り替え

推奨: **案 b**。理由: 今はパネルを閉じた後の戻るでパネルが開き直り (観: back 4)、url-grammar が言う「戻るで閉じられる」の対称が崩れている。

| 案 | 開く | 閉じる (トグル / ×) | 閉じた後の戻る |
|---|---|---|---|
| a: 両方 push (今) | push | push | パネルが開き直す |
| b: 開く push、閉じる時は直前の entry が開く前の同じ path なら `navigation.back()`、でなければ replace | push | back か replace | パネルを開く前のさらに前へ |
| c: 両方 replace | replace | replace | パネルの開閉は履歴に残らない (url-grammar の「戻るで閉じられる」をやめる) |

検索の結果の resume (14、検索のパネル → 起動のパネル) も同じ案で扱う。

### Q4 /usage の使用量の期間 (日 / 週 / 月) と日数

推奨: 期間は Q1 と同じ (タブ相当)、日数は replace。理由: 日数は同じ表の見え方の調整で、打ち直すたびに履歴が積まれる。

| 案 | 期間のボタン | 日数の入力 |
|---|---|---|
| a: 今 | push | push |
| b | Q1 に揃える | replace |
| c | replace | replace |

### Q5 room のメッセージのアンカー

room は読み取り専用で導線が少ない (DR-0036)。TL の位置の選択 (replace) と揃えて replace にするか、リンクで別の場所へ行く扱い (push、今) のままにするか。優先度は低い。

## 直す方針の案

推奨: **案 A**。理由: R1〜R3 の根は「操作の種類を知らない listener が URL の形で積み方を決め直す」ことで、案 A はその層を無くす。案 B は層を残したまま判定を足すので、新しいリンクを足すたびに巻き込みが起きうる。

- **案 A: 積み方は操作の側で決め、listener は出し直しをしない**
  - `navigation.ts` に、操作の種類から push / replace を決める入口を 1 つ置く (例: 場所の移動 = push、見え方の調整 = replace、自動の正規化 = replace かつ traverse では何もしない)。呼び出し元は種類を渡す
  - `<a href>` は既定どおり push (リンクは「別の場所へ」)。見え方の調整のリンク (バッジ、Q1 が b ならタブのバー) は、そのリンク自身が replace を指定する (`onClick` で `replaceNavigation`、または navigate の `info` に種類を載せ、listener はそれを読むだけ)
  - listener の 4 (タブ・フィルタの降格) を外す。2 は traverse に当てない。1 は残すか、リンクの href を描く時に `sb.*` を付けて出し直しを無くすかを選ぶ (後者は panel の開閉でリンクが描き直される)
  - `SessionView` の復元 (5) と `FilesPanes` の正規化 (4) は、`navigation.currentEntry` が traverse で来たものなら書き換えない (`currententrychange` の `navigationType`)
- **案 B: listener を残し、判定を細かくする**
  - `isSameSessionTabChange` の降格を、タブのバーから来た遷移 (`info` に印) だけに絞る。R1 は直るが、R2 (Q1 が b のまま) と「印の付け忘れ」は残る

どちらの案でも、方針が決まったら [観測用 script](./2026-12-03-navigation-history-audit.e2e.ts) を期待値付きの e2e (`packages/webui/e2e/`) に移し、下の操作の列の entry の列を固定する。

## DR・設計文書と実装の食い違い

| 文書 | 書いてあること | 実装 | 食い違い |
|---|---|---|---|
| `docs/issue/archive/2026-07-26-webui-url-structure-redesign.md` 確定仕様「history の積み方」 | タブ切替は replace、セッション / room の移動は push | タブのバーに加え、同じセッションの中の tab が変わる全てのリンクを replace に落とす | 「タブ切替」の範囲が実装では URL の形で決まり、コンテンツの中のリンク (25〜28, 30) まで含む |
| 同「グローバルヘッダの back / forward ボタン」 | 用途 2: TL と Files を行ったり来たりする日常操作の利便性 | タブの移動は replace なので、TL ⇄ Files は戻るで行き来できない | 同じ文書の中で「タブ切替は replace」と噛み合っていない |
| 同「standalone webapp で詰まない設計」予防 2 | 存在しないセッション / room への遷移は intercept して中止する | traverse も中止する | 戻るを中止すると、その戻るは何も起こさない (救済 6 の「戻れる場合のみ戻るボタン」とも噛み合わない) |
| `docs/design/webui-url-grammar.md`「`sb.*`」 | パネルの開閉自体が遷移 (push)。戻るで閉じられる | 開くも閉じるも push | 閉じた後の戻るでパネルが開き直す |
| 同「ページ固有 query」の `filter` | `filter` だけが変わる遷移は replace | 同じ TL の中では replace。Files 等からフィルタ付きの TL へ移る遷移はタブの降格で replace | フィルタではなくタブの規則で replace になっている (結果は同じ replace だが、R1 の一部) |
| DR-0050 §4 U10 | フィルタの切り替えは replace | listener が push を replace に落として実現 | 呼び出し元 (バッジ) は push のまま。種類を知っている側で決めていない |

## 観測の記録

`s/A` `s/B` は試験のセッション、`agent` はサブエージェントの TL (`/timeline/agent/sub/<id>`)。「index / 数」は `navigation.currentEntry.index` / `entries().length`。「navigate」はその段で起きた navigate イベントの種類で、(取消) は app が `preventDefault` したもの。Chromium と WebKit で同じ値だった。

### 主な操作の列 (1400×900)

| 段 | URL | index / 数 | 画面 | navigate |
|---|---|---|---|---|
| 0 `/` を開く | `/` | 0 / 1 | — | — |
| 1 サイドバーで A | `s/A/timeline/head` | 1 / 2 | Timeline | push(取消), push |
| 2 TL のメッセージを押す | `s/A/timeline/<uuid>` | 1 / 2 | Timeline | replace |
| 3 Files タブ | `s/A/files` | 1 / 2 | Files | push(取消), replace |
| 4 README.md を開く | `s/A/files?path=README.md` | 2 / 3 | Files README.md | push |
| 5 docs/b.md を開く | `s/A/files?path=docs%2Fb.md` | 3 / 4 | Files b.md | push |
| 6 Status タブ | `s/A/status` | 3 / 4 | Status | push(取消), replace |
| 7 Timeline タブ | `s/A/timeline/head` | 3 / 4 | Timeline | push(取消), replace |
| 8 エージェント一覧からサブエージェント | `s/A/…/agent` | 4 / 5 | agent の TL | push |
| 9 見出しの戻るリンク | `s/A/timeline/head` | 5 / 6 | Timeline | push |
| 10 sessions を隠す / 出す (☰) | (変わらず) | 5 / 6 | サイドバーの有無だけ | — |
| 11 🔍 で検索のパネルを開く | `…/head?sb.panel=search` | 6 / 7 | パネルあり | push |
| 11b 🔍 で閉じる | `s/A/timeline/head` | 7 / 8 | パネルなし | push |
| 11c 🔍 で開く | `…/head?sb.panel=search` | 8 / 9 | パネルあり | push |
| 12 サイドバーで B | `s/B/timeline/head?sb.panel=search` | 9 / 10 | B、パネルあり | push(取消), push(取消), push |
| 13 サイドバーで A | `s/A/timeline/head?sb.panel=search` | 10 / 11 | A、パネルあり | push(取消), push(取消), push |
| 戻る 1 | `s/B/…?sb.panel=search` | 9 / 11 | B | traverse |
| 戻る 2 | `s/A/…?sb.panel=search` | 8 / 11 | A、パネルあり | traverse |
| 戻る 3 | `s/A/timeline/head` | 7 / 11 | パネルなし | traverse |
| 戻る 4 | `s/A/…?sb.panel=search` | 6 / 11 | **パネルが開き直す** (Q3) | traverse |
| 戻る 5 | `s/A/timeline/head` | 5 / 11 | Timeline | traverse |
| 戻る 6 | `s/A/…/agent` | 4 / 11 | **agent の TL** (Q2) | traverse |
| 戻る 7 | `s/A/timeline/head` | 3 / 11 | **Timeline (段 5 の b.md の entry だった所、R2)** | traverse |
| 戻る 8 | `s/A/files?path=README.md` | 2 / 11 | Files README.md | traverse |
| 戻る 9 | `s/A/files?path=README.md` | 1 / 11 | **画面が変わらない (R3)**。段 1 の TL の entry だった所 | traverse, replace |
| 戻る 10 | `/` | 0 / 11 | — | traverse |

進む 1〜10 は戻るの逆順にそのまま進み、戻る 9 で書き換わった entry 1 も `?path=README.md` のまま出た。段 1 で開いた A の TL・段 2 の選択位置・段 5 の b.md には、戻る / 進むのどちらでも辿り着けない。

### TL のファイルのリンク (1400×900)

| 段 | URL | index / 数 | entries | navigate |
|---|---|---|---|---|
| F0 A の TL → サイドバーで B → サイドバーで A | `s/A/timeline/head` | 2 / 3 | `s/A/timeline/head`, `s/B/timeline/head`, `s/A/timeline/head` | (省略) |
| F1 TL の Read の行のパスを押す | `s/A/files?path=<cwd>/README.md` | 2 / 3 | `s/A/timeline/head`, `s/B/timeline/head`, `s/A/files?path=…` | push(取消), replace |
| F2 戻る | `s/B/timeline/head` | 1 / 3 | (同上) | traverse |

A の TL から開いたファイルで戻るを押すと、A の TL ではなく B に戻る (R1)。

### スマホの幅 (390×844)、sessions を隠してサブエージェントの TL から戻る

| 段 | URL | index / 数 | エージェント一覧 | navigate |
|---|---|---|---|---|
| P0 A の TL を開く | `s/A/timeline/head` | 0 / 1 | 隠れている (狭い幅の初期値) | — |
| P1 `#layout` を右端までスクロール (sessions を隠す) | (同じ) | 0 / 1 | 隠れている | — |
| P1b 左ペインのボタンで出す | (同じ) | 0 / 1 | 出ている | — |
| P2 サブエージェント | `s/A/…/agent` | 1 / 2 | 出ている | push |
| P3 見出しの戻るリンク | `s/A/timeline/head` | 2 / 3 | 出ている | push |
| P4 戻る | `s/A/…/agent` | 1 / 3 | 出ている | traverse |
| P5 戻る | `s/A/timeline/head` | 0 / 3 | 出ている | traverse |

この経路では listener は何も横取りせず、エージェント一覧は戻った後も出ていた。sessions は指のスワイプでなくスクリプトの `scrollLeft` で隠した。

### 切断したセッションの entry へリロード後に戻る

| 段 | URL | index / 数 | navigate |
|---|---|---|---|
| G0 試験のセッション C の TL | `s/C/timeline/head` | 0 / 1 | — |
| G1 サイドバーで A | `s/A/timeline/head` | 1 / 2 | push(取消), push |
| G2 C の接続を切る | (同じ) | 1 / 2 | — |
| G3 リロード | (同じ) | 1 / 2 | — |
| G4 戻る | `s/C/timeline/head` | 0 / 2 | traverse (取り消されず) |

切断したセッションも peers に残るため R4 の条件 (どこにも無いセッション) にならず、戻るは通った。R4 はコードを読んだ結果のままで、未検証。

## 観測用 script の走らせ方

リポ直下で:

```bash
env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CCMSG_SID \
  bun test --preload ./packages/webui/e2e/screen-check.ts ./docs/findings/2026-12-03-navigation-history-audit.e2e.ts | grep '^NAVLOG '
```

各段が `NAVLOG ` で始まる 1 行の JSON (URL、`entries()`、index、画面、navigate / currententrychange の記録) で出る。`just e2e` の対象 (`packages/webui/e2e/*.e2e.ts`) には入っていない。
