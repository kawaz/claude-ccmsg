# DR-0054: TL の日付帯・空き日数表示・末尾の最終ターン経過時間と移動ピル

- Status: Accepted (2026-11-17、kawaz 指示) — ✅ 実装済み (`timeline-day-marks.ts` の `calendarDayOf` / `itemSpanOf` / `dayMarksOf` / `tailBandOf` / `dayLabel`、`japan-holidays.ts`、`components/timeline/useDayMarks.ts` の `shownItems` / `mergeViewMarks` / `useDayMarks`、`last-conversation-time.ts` の `lastConversationTime` (protocol の `TranscriptRowActivitySchema`)、`components/timeline/DayMarks.tsx` の `DayBand` / `DayGapMark` / `TurnIdleMark`、`components/agent-tree-view.ts` の `answersNoTurn`、`elapsed-words.ts`、`components/timeline/useDayJump.ts` の `stepDayBand` / `useDayJump`、app.css の `--hue-day` / `--day-band*`、`.tl-day` / `.tl-day-step` / `.tl-elapsed` と `data-tl-views` / `data-tl-top` / `aria-current` の規則、§10 の `Timeline` の `.tl-latest-prompt`・`components/timeline/useItemInView.ts`、§12 の `process-start.ts` の `currentProcessStart` / `processStartSlots`・`components/timeline/ProcessStartMark.tsx`・app.css の `.tl-process-start`)
- Date: 2026-11-17

## Context

TL の各項目は足元に `HH:MM:SS` と相対時刻を持つが、流し読みでは日付の境目が分かりにくい。何日も空いたセッションではどこから別日の会話かを時刻で 1 つずつ確認する必要があり、終了セッションの末尾でも最終ターンからの経過時間がひと目で分からなかった。kawaz の指示 (2026-11-17) の要点:

> webuiのTL上に、日付の区切り部分に目立つ帯(widthwideな文字配置はセンターなボックス？)を挿入してください。2026年11月16日とかで良い。

> アイテム間の日付ズレが1日なら日付のみ

> アイテム間の日付ズレが2日以上なら した側アイテムの上に同じく日付のみのwideバーを置いて。それプラスその上側に前のアイテムからの間日数が分かることを表示するアイテムを挿入する。

> TLの一番下、最新のターンが終わっている場合、最終ターンからの経過時間を表示するアイテムを一つ表示しておく。

続けて曜日・祝日表記 (「（月）のような感じの曜日も。ついでに祝日なら。更に曜日の横に（月、XXの日）のように祝日の名前も」) と holidays-jp API の採用が指示され、実物確認後に以下の追加指示が出た:

> もう少し日付のピルを大きくして良いです。横のラインももう少し太くして良いし。青ではなくもう少し目立つ色にしても良い。

> ー（日付）ー の日付の左右に ー（↑ 日付 ↓）ー のような矢印を置いてください。前後の日付セパレーターに飛ぶ意味です。それ以上前の日付セパレータがロードしながらでも探す。一番スタートに到達してしまったら一番上にスクロール。↓も同様に次の日付セパレータがなければTLの最新に移動する。

> TLの最終ターンの後に表示するやつは日付セパレータのとこで使ってる表示と同じものを使ってください。

> 9日ぶり（9d3h 空き） このテキストはくどい。空きというのもデザインからわかります。9日（9d3h） とかで良い。`（9d3h）` 部分は色を薄めて良い。3時間（3h20m） のような感じで。

2026-11-19 の追加指示:

> TLの全アイテムより上に表示される場合は ↑ の表示不要。
> その日付が今日の場合は黄色ボーダーを付けるなど見た目変化を足す。
> TLの最終アイテムと今日の日付が違う場合は最終アイテムの下に今日の日付のtl-dayを置く。
> あと↓こういうやつの括弧外の側のフォントを200％とかデカくして。
> 5時間 (5h12m)

末尾経過時間の配置と agent TL への指示 (2026-11-17):

> : / 3分（3m20s） これはセンタリングせず左にあれば良い。FABの下に隠れてイラつく。また、サブエージェントのTLの一番下にも置く。

> あとそもそも、TLの下に空白を置くとしているが、その中に入ってないか？ 時間表示の下にその空白があるべきだろ。

> 応答中・・・とかも同じ。

## 目的

TL を流し読みする際、項目の時刻を個別に読まずに日付の境目・何日空いたか・最後のやり取りからの経過時間を即座に把握できるようにする。

増やしたくないのは「会話行として扱われる要素」である。帯・空き・経過時間は会話行の間の視覚的マーカーに徹し、既読・バッジ・検索・選択・位置・末尾追従・jsonl・fold のいずれも持たない。

## Decision

```mermaid
flowchart TD
  subgraph GAP["項目間の表示"]
    I1["上の項目"] --> G["空きの表示: 9日（9d3h） (暦日差 ≥ 2日のみ)"]
    G --> B["日付の帯: ー [↑ 2026年11月16日（月） ↓] ー"]
    B --> I2["下の項目"]
  end
  subgraph TAIL["TL 末尾 (.tl-lines 内) の並び順"]
    L["最後の項目"] --> E["末尾の経過時間 (+ ● N active agents / idle時のみ)"]
    E --> T["今日の帯 (最終項目が今日より前の場合のみ)"]
    T --> R["応答中の行 (TurnResponding / 応答中のみ)"]
    R --> W["Waiting... の行 (DR-0059 / Waiting時のみ)"]
    W --> LG["ログインのメッセージの行 (DR-0074 §15 / 別のログインの時のみ)"]
    LG --> PE["プロセスは停止済み の行 (DR-0080 §2 / 停止時のみ)"]
    PE --> LP["↑最新のプロンプトへ移動↑ (position: absolute / 条件一致時)"]
  end
```

### 1. 日付の帯

- 隣接する 2 項目の開始暦日が異なる時、下 (新しい側) の項目の真上に全幅の日付帯を 1 つ置く。太い (3px) 横罫の中央に、本文より大きく太い文字の日付札を配置する
- 色相は帯専用の `--hue-day` (teal: 190) から共通の段表で導出する (札: 段 11、文字: 段 1、罫: 段 8。dark で反転。コントラスト比 light 5.4 / dark 9.9、WCAG AA)。他要素色 (吹き出し・🔔🔐・エラー・警告・accent) と紛れない色を選んだ (magenta 345 は light で assistant の紫に近く、ink は dark でボタン状に見えたため不採用)
- 狭幅で祝日名が折り返す場合は `text-wrap: balance` で行長を揃える
- 暦日はブラウザのローカルタイムゾーン基準とし、24 時間換算しない (夏時間切替日の 23/25 時間も 1 日)
- 読込範囲の先頭項目の上にもその日付の帯を置く。過去分読込で先頭が変われば新先頭へ移り、旧先頭は上項目と日が異なる場合のみ帯を持つ
- 最終項目の開始暦日が今日より前であれば、最終項目の下に「今日の帯」を置く (時計ずれで今日より未来の場合は置かない)。見方ごと (§6) に判定し、0 件の見方には出さない
- 末尾の並び順は `最後の項目 → 末尾の経過時間 (§4) → 今日の帯 → 応答中の行 → Waiting... (DR-0059) → ログインのメッセージ (DR-0074 §15) → プロセスは停止済み (DR-0080 §2) → ↑最新のプロンプトへ移動↑ (§10)` とする
- 帯の key は日付ベース (`day-<年月日>`、同日 2 つ目以降は項目 key を付与) とし、今日の項目到着時や先頭読込時に DOM を再生成せず同一要素を移動させる
- 今日の帯は `aria-current="date"` を付与し、札内側に 2px の明るい同色相 inset 影縁 (地の明度 +0.2) を引いて大きさを変えずに識別する。「今日」の進行は TL の `useNow` (3 分周期) に追従する
- 表記は `2026年11月16日（月）`、日本の祝日なら `2026年11月23日（月、勤労感謝の日）` (全角括弧)。日付・曜日は `Intl.DateTimeFormat("ja-JP")` で生成し、祝日表もブラウザのローカル暦日で引く

### 2. 空きの表示

- 上項目の終了暦日から下項目の開始暦日までが 2 日以上の時、日付帯の直上に空き表示を挿入する (`上の項目 → 空き → 帯 → 下の項目`)。1 日差 (夜跨ぎ) は帯のみ
- 文言は `9日（9d3h）` とする。前半は実経過時間の最大単位切り捨て、括弧内は `formatDuration` を薄色で表示する (暦日差は表示有無の判定のみに使用。暦日差 2 でも実経過 1d2h なら `1日（1d2h）`)。「ぶり」「空き」は出さない。支援技術向けラベルは `前の項目から9日3時間`
- 見た目は点線縦継ぎ目で上下を挟んだ中央寄せ小文字とし、主の語 (`9日`) のみ 200% サイズにする。§4 の末尾経過時間と同一部品・CSS (`.tl-elapsed`) を共有し、配置寄せのみ異なる

### 3. 対象項目と時刻の扱い

- 対象は `.tl-lines` 直下に実際に描画される会話項目 (境界行バブル・fold group・時刻合流バブル)。何も描かない境界 (別箇所描画の ccmsg 等) は数えない
- fold group は開閉に関わらず 1 項目とし、内部行の間には帯を置かない。開始は最初の時刻付き行、終了は最後の時刻付き行とする (日を跨いだ fold の次項目には帯のみ出て空きは出ない)
- 時刻は各行の `timestamp` (`ts`) を使い、時刻なし項目 (壊れた行のみの fold 等) は飛ばして上下を比較する
- フィルタ適用中 (DR-0050 §4) はそのフィルタに残るバブル並びだけで判定する

### 4. 末尾の最終ターンからの経過時間

- 表示中の流れ (セッション本体または agent) が turn 非応答状態と hooks module が報告している間、TL 末尾に最終ターンからの経過時間を 1 つ表示する。本体 TL は `turn.state === "idle"` の間 (応答中は `TurnResponding` が出る)
- **agent TL への適用**: session status の走行中 loop 一覧 (`subagents`、DR-0039 §6) に基づき判定する:
  - subagent: `subagents` が存在し自身の agent id が含まれない間表示 (完了済み含む)
  - teammate: `agent_tree` のノードから agent id を引いて判定
  - workflow agent: run 記録 (`done` / `error`) かつ一覧不在の間表示 (一覧掲載の有無が未検証のため不在のみでは判定しない)
  - 一覧不在 (module 非搭載含む)・status 未着・該当ノード不在時は出さない (本体の `turn` を代用しない)
- **見た目と配置**: §2 の空き表示と同一部品 (`.tl-elapsed`) を使い、下側継ぎ目を省いて左端 (assistant 吹き出し左端) に寄せる (右下の `.session-input-fab` との重なり回避)。上側継ぎ目は CSS grid / subgrid で主語 (`1分`) の左右中央へ自動配置する (kawaz 2026-11-25「: の左右位置だけどその下の 1分 とか少し大きめフォントで出てるやつにたいして左右中央の位置あたりにある方が見やすい。今だと左の壁際に謎の線があるみたいに見えちゃう」)
- **末尾余白との関係**: 末尾マーカー群は `.tl-lines` の最後の子として並べ、TL 下端の逃げ余白は `.tl-lines` の `padding-bottom` が担う (最下部スクロール時にマーカーの下に余白が残り、TL 下ミニパネルがその余白内へ引き上げられる)
- **文言と起点**: `3時間（3h20m）` (1 分未満は括弧省略、支援技術ラベル `最後のターンから3時間20分`)。起点は読込済み transcript のうち会話の行の最後の `timestamp` とし、resume / `/clear` でリセットされる module の `idle.since` は使わない。`useSecondTick` で毎秒更新する。module 非搭載・status 未着時は推測表示しない
- **会話の行ではない行** (kawaz 2026-12-11「再起動からの時間なんて全く興味ないです」): 再起動 (人の再起動・resume、[DR-0079](./DR-0079-auto-restart-stale-sessions.md) の prompt 無しの resume) では、止まるプロセスと起動したプロセスが会話の中身でない行を書く。次の行は起点にせず、その前の最後の行を起点にする。§12 の起動の印はこの起点と関係なく `startedAt` で置く
  - queue の出し入れの記録 (`type: "queue-operation"`): 止まるプロセスが止めた task の通知を積んで取り出す。queue から会話に届いたものは別の行 (`type: "user"`) として書かれ、そちらが起点になる
  - transcript だけに記録された行 (`queueTranscriptOnly: true`): 起動したプロセスが、前のプロセスで止まった task の通知をこの形で書く。model に渡されず turn が走らないので、通常の稼働中に書かれたものも起点にしない
  - SessionStart の hook の記録 (`type: "attachment"` で `attachment.hookEvent` が `SessionStart` の行): プロセスの起動で書かれる
  - これらを見分ける欄が Claude Code の書く形で読めない行は会話の行として扱う (起点にする)。起動の時に書かれる行でも、会話の行と欄で見分けられないものは会話の行として扱う
- **本体待機中の稼働 agent 数** (kawaz 2026-11-24「メインが何かを待ってるのか単にとまってるのかの見分けとして、最後に出てる `⚫︎ 1 active agent[s]` `1分（1m23s）` みたいなのを出す」「時間が day 系の仲間のパーツだよ」「workflow の run を待ってるなら出すんじゃね？」):
  - 本体 TL で末尾経過時間が出ている間、稼働中の teammate・subagent・workflow run が 1 以上あれば、点線継ぎ目の上に `● 1 active agent` / `● 2 active agents` を左寄せ表示する (kawaz 2026-11-25「N active agents / : / 1分 () とかの位置の方が良い」)
  - 件数は Timeline のエージェント一覧 ([DR-0072](./DR-0072-agent-tree-one-tree.md)) と同じ `agent_tree` から数える: `agent_tree.agents` の最上位の agent のうち、自身または配下が `active` / `running` / `progress` / `spawned` のもの (kawaz 2026-11-24「live と spawned は初期プロンプトで動いてるか一度ターンが終わって 2 度目以降の指令で動いてるかの違いしかない」) + 終了していない workflow の run の数 (run 単位で 1、内部 agent は数えない)。エージェント一覧の行の inactive の判定 (DR-0072 §5) とは別の数え方で、DR-0072 §19 のとおり変えない
  - ドットは `.status-teammate-dot-active` (`--success` + 脈動)、サイズ・文字色・余白は応答中行 (`.tl-turn-responding`) に揃える (kawaz 2026-11-25「同じ位置に応答中… みたいなカウントアップが表示されるやつと同じサイズで良い」)。文字列は `data-label` の CSS 生成内容で描く
  - 行自体をボタンとし、押下でエージェント一覧の ☰ (`SessionPaneToggle`、DR-0025 §6) と同じ開閉を行う (kawaz 2026-11-25「開くボタンが遠くて面倒」)
  - 出入りによる 1 行高さ変化時、末尾付近の読み手は `useStickToBottom` の `endShape` で即時末尾維持する (遡り中は動かさない)
- フィルタ中は応答中行と同じく隠す

### 5. 会話の行ではないこと

帯・空き・末尾経過時間は会話行から完全に除外する:

- `data-timeline-uuid`・`data-notif`・`ItemRawToggle`・TL 内検索単位を持たない (帯の日付部分は非クリック、動くのは §9 の矢印のみ)
- 選択・コピー混入防止: 文言と矢印記号は DOM テキストではなく `data-label` / `data-detail` から CSS `content: attr(...)` で描画し `user-select: none` を併用する (WebKit 27.2 で `user-select: none` テキストがドラッグ選択へ混入した対策)
- `data-tl-marker` により過去分上読込のアンカー (`firstRowScrollAnchor`) およびフィルタ解除アンカー (`filterScrollAnchor`) から除外する
- 支援技術: `<time>` に `role="separator"` と `aria-label` を付け、矢印ボタンはその兄弟に置く (separator 内部だとボタンが presentational 化するため)。毎秒更新される末尾経過時間は `role="status"` にしない

### 6. フィルタ切替で再描画しない

- 帯と空きは TL 全体 (`all`)・🔔 (`say`)・🔐 (`permit`) (DR-0058 で `bookmark` / `prompt` 追加) の各見方分をあらかじめ計算して DOM に配置し、`data-tl-views` に対する CSS で現在見方の分だけ表示する。同一項目の帯や同長の空きは 1 要素に統合する
- これにより DR-0050 §5 の「フィルタ切替で DOM を再生成しない」原則を維持する (窓外バブル絡みの印のみフィルタ中に出入り)

### 7. パフォーマンス

- `.tl-lines` (1 列 grid) の通常行として配置し絶対配置・CSS anchor は使わない ([findings 2026-11-15-timeline-base-cost](../findings/2026-11-15-timeline-base-cost.md))
- 項目の開始/終了時刻と暦日はオブジェクト単位で `WeakMap` にキャッシュし、追記・過去分読込でも新規 group 分のみ計算する

### 8. 祝日の取得とキャッシュ

- データ源は `holidays-jp` (`https://holidays-jp.github.io/api/v1/<年>/date.json`、選定基準日: 2026-11-17)。ブラウザから直接 `fetch` (`credentials: "omit"`、`referrerPolicy: "no-referrer"`) し、TL に登場した年のみ取得する (ページ内重複取得なし)
- 年別データを `localStorage` (`ccmsg.japanHolidays.<年>`) に無期限保存する (kawaz 2026-11-17「この程度のデータならその年初めてのときに取得して localStorage に期限なしで保存しておいても良い」)。過去年は保存があれば再取得せず、今年以降は保存値を即表示しつつページ滞在中 1 回だけ最新を取得して差分があれば更新する
- 応答と `localStorage` 読込値はどちらも valibot スキーマ (`YYYY-MM-DD` → 文字列) で検証する。404 やスキーマ不適合は保存せず祝日なし扱いとし、帯の描画自体は fetch を待たない
- Design rationale: 自前計算式 (春分/秋分近似・特例年) は法改正追従コストが高く、npm パッケージ追加は依存・bundle が増えるため採らない (kawaz 2026-11-17)

### 9. 帯の ↑ / ↓ ジャンプ

- 札内の日付左右に ↑ (「前の日付へ」) と ↓ (「次の日付へ」) ボタン (2rem、タッチ環境 2.75rem / 44px) を置く
- 見方の先頭項目の上にある帯は、遡る帯も未読込過去分も無い時 (`data-tl-top` + `data-at-start`、フィルタ中は常に) に ↑ を `visibility: hidden` で隠す (日付中央揃えと幅を維持しつつフォーカス・支援技術から除外)
- ↑ / ↓ は現在見方の上/下の帯へツールバー直下着地 (`topBelowToolbar` + `useScrollHold`) で短い smooth 移動し (DR-0056)、連続操作できるよう飛び先帯の同方向矢印へフォーカスを移す
- ↑ で上に帯が無い場合は「過去分を上に読み込む」経路で 1 ページずつ読み込みながら探索し (読込中の位置保持は即時)、先頭まで無ければ TL 先頭 (⤒ 相当) へ移る (フィルタ中は読込せず即先頭へ)。↓ で下に帯が無ければ TL 末尾 (⤓ 相当) へ移る (末尾の今日の帯も飛び先に含む)
- 探索中に別押下・ユーザスクロール・フィルタ切替・セッション切替が起きた場合は探索を中断し、後から位置もフォーカスも動かさない。読込で押下元の帯が上へ移動した場合はその日付の帯を基準に数え直す

### 10. 末尾の「↑最新のプロンプトへ移動↑」

最新発言へ 1 手で戻れるよう末尾へ配置する (kawaz 2026-11-22)。

- **配置とフロー外浮かび** (kawaz 2026-11-24): `.tl-lines` (`position: relative`) の最後の子として `position: absolute` で右端・末尾余白 (`--tl-lines-end-space`) 上端から gap 分下に浮かせる。通常フローへ入れないことで、ボタン出現による `.tl-bottom-controls` 押し出しと IntersectionObserver の毎フレーム振動 (2026-11-24 確認) を根本解消し、末尾追従の再計算も起こさない
- **表示条件** (kawaz 2026-11-24): 窓内最新のユーザ発言 (`classifyBoundaryLine` の `user-prompt`、uuid あり。窓外は探さない) が表示領域 (toolbar 下) に 1px も入っておらず、かつ最下部状態行箱 (`.tl-bottom-controls`) が表示領域に入っている間のみ表示する (`IntersectionObserver` の `useItemInView`、スクロールイベント非使用)。発言なし・agent TL・フィルタ中は出さない (フィルタ中は `hidden`)
- **文言・操作**: 文言は `↑最新のプロンプトへ移動↑`、見た目は `.permit-read` 準拠の丸枠ボタン (`.tl-latest-prompt`、文字サイズは本文と同じ `--font-size-2xl`、§11)。押下で `seek=true` の「TL に移動」(DR-0058 §6) を短い smooth (DR-0056) で実行し、着地後は末尾追従を解除する

### 11. 表示領域下部中央の「↓先頭に移動↓」

ツールバー右端の ⤓ が遠いため画面下部中央へ最下部移動ピルを置く (kawaz 2026-11-23)。

- **文言と見た目**: `↓先頭に移動↓` (kawaz 原文、§10 と対称)。`.permit-read` + `.tl-bottom-pill` で配色をユーザ発言吹き出しに揃え、浮き影を付与。文字サイズは §10 とも TL 本文と同じ `--font-size-2xl` (kawaz 2026-11-25「妙に小さい、普通サイズのフォントで良い」)
- **動作**: ツールバー ⤓ と同一の `scrollToBottom` (`scrollHold.toBottom("user")`) を短い smooth (DR-0056) で実行する
- **表示条件**: scroller 末尾の高さ 0 番兵 (`.tl-tail`) が表示領域外 (下端 2px 余裕、`useTailInView`) かつ最下部状態行箱 (`.tl-bottom-controls`) も表示領域外 (kawaz 2026-11-24、§10 と同時出現しない) の間だけ表示する。セッション入力パネルやコメントフォーム展開中は FAB と同様に隠し、範囲選択の 💬 ボタン回避領域 (`floatingBoxes`) に登録する。⤓ が存在する全画面 (フィルタ・agent TL 含む) で機能する
- **配置**: scroller 末尾の `position: sticky; bottom: 0` 高さ 0 スロット (`.tl-bottom-pill-slot`) から `position: absolute` で中央・下端 `--space-9` 上に浮かせる。`#app` 縮小 (ソフトキーボード等) に自動追従し、右下の FAB と重ならない

### 12. 今のプロセスの起動の印

セッションの今の Claude Code のプロセスがいつ起動したかを Timeline の時刻の並びの中に 1 つ示す (kawaz 2026-12-11、[issue](../issue/archive/2026-12-11-tl-process-start-marker.md))。

- **時刻の源**: transcript の行ではなく、プロセスの記録 (`sessions/<pid>.json` の `startedAt`) を使う。webui は agents の行 (`AgentInfo.startedAt` / `version`) として既に受け取っているので、新しい配信の経路は足さない。同じ session id の行が複数ある時 (2 つのプロセスが動いている) は `startedAt` が最も新しい 1 つを今のプロセスとする。agents の行が無いセッション (生きたプロセスが無い) には出さない
- **置き方**: 窓外のバブルと同じく時刻だけで差し込む (`time-slots.ts` の `slotsByTime`)。新規の起動なら先頭、続いているセッションでは起動の前後の行の間、再起動や resume の直後は一番下になる。再起動で agents の行の `startedAt` が変われば前の位置から消えて新しい位置へ移る (key は 1 つで、同じ要素が動く)
- **窓より古い起動**: 起動の時刻が読み込んだ範囲の最初の行より古く、まだ過去分が残っている (`atStart` でない) 間は出さない。窓の先頭に置くと、過去分を読んだ時に先頭から途中へ跳ぶため。過去分を読み込んで範囲に入った時にその位置に出る。先頭まで読んでいれば (`atStart`) 先頭に出る
- **見方**: TL 全体 (`all`) だけに出し、フィルタ中は隠す (`data-notif` を持たないので app.css のフィルタの規則で隠れる)。§3 の対象項目には TL 全体の見方でだけ入り、その日の最初の項目なら §1 の帯がその上に付く。agent の TL には出さない (agent の transcript であり、セッションのプロセスではない)
- **見た目と文言**: fork の継ぎ目 (`.tl-fork-divider`) と同じ細い罫と淡色の札。文言は `プロセス起動 HH:MM:SS · claude v<版>` (日は §1 の帯が示す。版は記録に無ければ省く)。hover で日時の全体を出す
- **会話の行ではない**: §5 と同じく、位置・種類・jsonl の切り替えを持たず、文言は `data-label` から描き、`data-tl-marker="process-start"` で過去分の読み込みの位置合わせの対象から外す
- **読んでいる位置**: 読み手の上で印が出入りする時 (agents の行が遅れて届く、再起動で移る) の位置の維持は、他の差し込みと同じくブラウザの scroll anchoring に任せる (useScrollHold.ts の rationale)。Chromium で、読んでいる行の上にあった印が再起動で一番下へ移った時、その行の位置の動きが 1px 未満であることを確かめた (2026-12-11)。scroll anchoring を持たない Safari 26 以前では印の高さの分だけ動く見込み (未検証)

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| フィルタ中は帯を出さない (TL 全体の帯を隠すだけ) | フィルタ中に日付が分からず「表示されない行は数えない」方針に合わない |
| フィルタ切替ごとに帯を再描画する | DR-0050 §5 の DOM 不変原則と位置保持テストを破る |
| 末尾経過時間に module の `idle.since` を使う | resume・`/clear` 直後に「最終ターンから」にならなくなる (§4) |
| 「↑最新のプロンプトへ移動↑」を通常フローのまま `visibility: hidden` にする | 末尾に常時空きができ、最下部少し上で §10 が出ず §11 が出る違和感が生じる |
| 通常フローのまま IntersectionObserver の下端マージンで押し出し分を相殺する | 状態行が画面外へ押されているのに表示される矛盾や layout effect の複雑化を招く。絶対配置で浮かせれば押すこと自体が無くなる |
| CSS anchor positioning で手前行の下端に付ける | 1007 行 TL で全行 `anchor-name` 付与により Chromium layout が 100ms → 1770ms、`:has(+ …)` 等でも WebKit 再計算が 3ms → 40〜2200ms へ悪化した |
| 日付帯を `position: sticky` にする | TL 行に positioned 要素が増えると WebKit で O(N²) layout 劣化が起きる (findings 2026-11-15) |
| 起動の印を transcript の行から取る | 起動の時刻はプロセスの記録 (`startedAt`) が正本で、webui に agents の行として既に届いている。transcript の行から推すと、どの行が起動に当たるかを決める規則が要る (§12) |
| 窓より古い起動を窓の先頭に出す | 過去分を読んだ時に印が先頭から途中へ移り、位置が変わったように見える (§12) |
| fold group 内部の行間にも帯を置く | fold group は 1 項目としてメモ化されており、開始と次項目で境目は十分分かる |

## Consequences

- 帯に出現した未保存年・今年以降の年ごとに `holidays-jp` へ 1 リクエスト発生する (オフライン環境では祝日名が出ないのみ)
- `localStorage` に年別祝日データ (1 年 1KB 弱) が蓄積する
- 各見方分の帯・空きを DOM へ置くためフィルタ種別のバブル数に比例して要素が増える
- 末尾経過時間の毎秒更新は 822 行 TL で Chromium 約 2ms / WebKit 4〜5ms。fold 開閉・live 追記は帯導入前後で差無し (Chromium 18〜32ms / WebKit 27〜62ms)、帯判定計算は約 0.24ms (初回暦日計算込み約 1.5ms)
- ↑ / ↓ ジャンプは smooth 時間 (DR-0056: WebKit 約 0.2s、Chromium 最大 1.5s) と必要時の 1 ページ読込 (Chromium 約 150ms / WebKit 約 230ms) が加わる
- ブラウザのタイムゾーンはページオープン時の値が維持される
- SESSIONS の行の経過時間 ([DR-0053](./DR-0053-session-row-values-from-transcript.md) §3 の `last_activity_at`) は時刻付きの全行と活動の op から取り、§4 の会話の行ではない行も数える。再起動の直後は SESSIONS の行が再起動からの時間、TL の末尾が最後の会話からの時間を示し、両者が食い違う

## 関連

- [DR-0050](./DR-0050-timeline-notification-badges.md) §4・§5・§6 — フィルタ、隠すだけの描画、解除の位置合わせ
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — module の言う turn の状態
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §6 — module の言う走行中の subagent の一覧 (agent の TL の末尾の経過時間の根拠)
- [DR-0025](./DR-0025-workflow-drilldown.md) §4・§6 — agent の TL と、その live の追記
- [DR-0053](./DR-0053-session-row-values-from-transcript.md) — SESSIONS の行の経過時間の源
- [DR-0009](./DR-0009-session-transcript-access.md) — 過去分の読み込み
- [findings 2026-11-15-timeline-base-cost](../findings/2026-11-15-timeline-base-cost.md) — TL の行の列を grid にした理由
