# DR-0073: エージェントの Timeline に main と同じメッセージごとのリンク・開いた時の末尾・一番下へのボタンを持たせ、agy の子孫も同じ URL で開く

- Status: Accepted (2026-12-07、kawaz) — ⬜ 未実装
- Date: 2026-12-08

Decision は kawaz 2026-12-07 の決定をそのまま書いたもの。「エージェントの TL」は claude の subagent / teammate / workflow の agent の TL ([DR-0025](./DR-0025-workflow-drilldown.md) §6) と、agy の会話の TL ([DR-0066](./DR-0066-agy-conversation-tool.md) §12) を指す。

## Context

### main の TL の今の作り (実装を読んで確かめたこと)

この DR が「main と同じ」と言う相手:

| 機能 | 規則 | 実装 |
|---|---|---|
| メッセージごとのリンク | TL の位置は `/s/<sid>/timeline/<position>` で、`<position>` は `head` か行の uuid ([webui-url-grammar](../design/webui-url-grammar.md) の path の表、[DR-0058](./DR-0058-timeline-bookmarks.md) §2)。フィルタの無い間に吹き出し (fold の中の行も) を押すと、その位置の選択と解除で URL を replace で書き換える。位置の付いた URL を外から開くと、その行へ着地する (閉じた fold の中なら開いてから) | `packages/webui/src/client/components/timeline/usePositionPin.ts` (`usePositionPin` の `selectPosition`、`usePositionLanding`、`landOn`)、`packages/webui/src/client/components/timeline-position.ts`、`packages/webui/src/client/locator.ts` |
| 開いた時の位置 | 開いた時・初回の読み込み・タブの再表示・「更新」の後は末尾へ、一瞬で動かす (機械的な動き、[DR-0056](./DR-0056-scroll-motion-by-cause.md))。位置の付いた URL ならその位置へ着地する | `packages/webui/src/client/components/timeline/useStickToBottom.ts` |
| 一番下へのボタン | ツールバーの右端の ⤓ (DR-0056) と、表示領域の下の中央の `↓先頭に移動↓` (`.tl-bottom-pill`、[DR-0054](./DR-0054-timeline-day-bands.md) §11)。どちらも `scrollToBottom` (`scrollHold.toBottom("user")`) を呼ぶ | `packages/webui/src/client/components/timeline/Timeline.tsx` |
| fold の中の既定の開閉 | 項目の種類 (category) ごとに既定で開くかを持つ。thinking (T)、ccmsg (C)、agent との通信 (A: SendMessage、Agent の spawn、agy の依頼と応答)、ファイルの書き換え (E: Edit / Write) と、fold の群そのもの (items)。main の既定は T・C・E が開き、A と items が閉じる。agent の TL の既定は A・E・items が開き、T と C が閉じる。Read のカードは種類に入らず、いつも閉じて始まる。ツールバーの横のパネルのチェックボックスで変えられ、localStorage (`ccmsg.tl.autoOpen.<sid>` / `ccmsg.tl.autoOpen.<sid>/<agent>`) に TL ごとに覚える。この規則を定めた DR は無い | `packages/webui/src/client/timeline-auto-open.ts` (`defaultTimelineAutoOpen`、`segmentAutoOpenCategory`、`foldGroupShouldAutoOpen`)、`packages/webui/src/client/components/timeline/useAutoOpenSettings.ts`、`tools.tsx` (`FileReadFold`、`FileChangeFold`) |

### エージェントの TL の今の作り

- claude の subagent / teammate / workflow の agent の TL は、main と同じ `Timeline.tsx` で描く。開いた時の末尾 (DR-0056 の「agent の TL へのリンク … その TL の初期表示 (末尾) は機械的」)、ツールバーの ⤓、`↓先頭に移動↓` (DR-0054 §11「agent の TL でも、同じ条件で出す」) は既に持つ。位置は持たない: URL の位置は常に `head` で (DR-0025 §7)、`usePositionPin` は agent の TL では位置を書かない (agent と位置を同時に表す URL の形が無いため)。ブックマークの ☆ も押せない (DR-0058 §2)
- agy の会話の TL は別の部品 `packages/webui/src/client/components/timeline/AgyTimeline.tsx` で描く。ツールバー・⤓・`↓先頭に移動↓`・末尾への追従・位置のどれも持たない。fold の既定は agent の TL の既定 (`defaultTimelineAutoOpen(true)`) に固定で、変えるチェックボックスも無い
- agy の会話の TL の URL は `/s/<sid>/timeline/agent/agy/<agyid>` (`agentTimelineHref(sid, { agyid })` が作り、`parseUrl` が読む)。[webui-url-grammar](../design/webui-url-grammar.md) の path の表にはこの行が無い
- daemon は agy の transcript を `agy_transcript_subscribe { agyid }` で返す。op はセッションを名指さず、daemon が会話の記録 (`<state dir>/agy/<agyid>/conversation.json`) を持つ agyid なら、どのセッションの会話かを見ずに返す。記録の無い agyid は `not_found` で、agy の子 (記録を持たない、DR-0072 の「確かめたこと」) は開けない (`packages/daemon/src/agy-view.ts` の `brainDirOf`)

### 確かめたこと (2026-12-08)

**agy の step の番号**: `transcript_full.jsonl` の各行は `step_index` を持つ。`~/.gemini/antigravity-cli/brain/` の新しい 40 の会話 (行数 4〜342、run で始めた会話とその子の両方) で、どの行にも `step_index` があり、ファイルの中で重ならず、0 から始まって 1 ずつ増え、行の順と一致した。`8c659b8f…` では `transcript.jsonl` (切り詰めた方) の `step_index` の列も同じだった。

- 1 つの step が 2 行になることは無かった。背景の処理を待つ step は `status: "RUNNING"` の行が 1 行あるだけで、後から `DONE` の行に書き直されていない (`8c659b8f…` の 3 行)
- agy は同じ transcript を 100 KiB ずつの `logs/chunks/transcript_full/<番号>.jsonl` にも書き、`8c659b8f…` では chunk を順につなぐと `transcript_full.jsonl` と byte 単位で同じだった (前の chunk の時刻は古いまま)。追記だけで書かれていると読める
- 道具の出力を逃がす `steps/<n>/` の `n` は、その道具の結果の行 (`GENERIC`) の `step_index` と同じ (`8c659b8f…` の `steps/6`・`8`・`10` 等)。webui の `agy-transcript.ts` は既に行を `step_index` で読み (`StepTextSchema`)、この対応で `steps/<n>/output.txt` を引いている
- 時間をおいて同じファイルを 2 度読み比べてはいない。step の番号が後から変わらないことは、上の観測からの推定

## Decision

### 1. agy の会話の TL の URL

agy の会話の TL の URL は `/s/<sid>/timeline/agent/agy/<conversationId>`。子も孫も同じ形で、親を URL に入れない (kawaz 2026-12-07)。

- daemon は、その id がそのセッションの始めた会話かその子孫かを、親の記録から辿って確かめてから中身を返す。子孫は親の会話の `brain/<親の id>/.system_generated/subagents/<子の id>.json` で辿る ([DR-0072](./DR-0072-agent-tree-one-tree.md) §8)
- 今の URL との違い: 形は今の `agentTimelineHref(sid, { agyid })` が作るものと同じで、変わらない。変わるのは次の 2 つ
  - 子と孫もこの形で開ける (今は daemon の会話の記録のある会話だけ)
  - daemon が返す範囲が「そのセッションの始めた会話かその子孫」になる (今は daemon の記録のある会話なら、どのセッションの URL からでも返す)。確かめるには、daemon がどのセッションの TL かを知る必要がある (今の `agy_transcript_subscribe` は agyid だけを持つ)

### 2. メッセージごとのリンク

エージェントの TL (claude の subagent と agy) でも、main と同じくメッセージごとのリンクを持つ。吹き出しをクリックすると URL がその位置に置き換わり、位置の付いた URL を開くとそこへスクロールする (kawaz 2026-12-07)。

- claude の subagent は main と同じ位置の文法 (行の uuid)
- agy は step の番号で指す。番号は `transcript_full.jsonl` の各行の `step_index` (「確かめたこと」)

### 3. 開いた時の位置

エージェントの TL を開いた時は、一番下へスクロールした状態にする。URL に位置がある時はそちらを優先する (kawaz 2026-12-07)。

### 4. 一番下へのボタン

エージェントの TL にも、一番下へ移動するボタンを置く。main の TL と同じ部品 (kawaz 2026-12-07)。

### 5. fold の中の既定の開閉

エージェントの TL では、fold の中の file・ccmsg・SendMessage の項目を既定で開かない。main の TL の既定は変えない (kawaz 2026-12-07)。

理由は、エージェントの TL は 1 つの fold に項目が多数たまりやすく、開いた項目の描画で重くなるため。重さの原因がどこかは未計測。

## 影響を受ける既存の記述

- [DR-0025](./DR-0025-workflow-drilldown.md) §6 の「TL の位置の選択と、位置を使う吹き出しの dump のメニューは出さない。§7 のとおり agent の TL の URL は位置を持てない」と §7 の「agent の TL の位置は常に `head` で、URL に位置は載らない」: §2 と食い違う
- [DR-0025](./DR-0025-workflow-drilldown.md) §7 の URL の表と [webui-url-grammar](../design/webui-url-grammar.md) の path の表: agy の会話の TL の行 (§1) と、エージェントの TL の位置 (§2) が無い
- [DR-0058](./DR-0058-timeline-bookmarks.md) §2 の「agent の TL では全部 (agent の TL は位置を URL で表せず …)」: ☆ を押せない理由が §2 で無くなる
- [DR-0066](./DR-0066-agy-conversation-tool.md) §12 の「daemon が読むのは、自分の会話の記録がある agyid の、そのファイルだけ」: §1 の「そのセッションの始めた会話かその子孫」と範囲が違う
- `packages/webui/src/client/timeline-auto-open.ts` の `defaultTimelineAutoOpen(true)` (agent の TL の既定で A と E が開く): §5 と食い違う

## Consequences

- claude の agent の TL は、開いた時の末尾と一番下へのボタンを既に持つので、足すのはメッセージごとのリンク (§2) と fold の既定 (§5)。agy の会話の TL は §2〜§5 の全部を足す
- エージェントの TL の URL が位置を持つようになる
- agy の子孫の TL を返すために、daemon が親の会話の `subagents/` を読んで、その id が子孫かを確かめる

## 関連

- [DR-0025](./DR-0025-workflow-drilldown.md) §6・§7 — agent の TL とその URL
- [DR-0054](./DR-0054-timeline-day-bands.md) §11 — `↓先頭に移動↓`
- [DR-0056](./DR-0056-scroll-motion-by-cause.md) — ⤓、開いた時の末尾、スクロールの動かし方
- [DR-0058](./DR-0058-timeline-bookmarks.md) §2・§6 — TL の位置、fold の中の行への着地、位置へ移る
- [DR-0066](./DR-0066-agy-conversation-tool.md) §12 — agy の会話の TL、`agy_transcript_subscribe`
- [DR-0072](./DR-0072-agent-tree-one-tree.md) §8 — agy の子孫を木に出すこと
- [webui-url-grammar](../design/webui-url-grammar.md) — URL の文法
- `packages/webui/src/client/locator.ts` (`agentTimelineHref`、`parseUrl`)、`packages/webui/src/client/components/timeline/AgyTimeline.tsx`、`packages/webui/src/client/agy-transcript.ts`、`packages/daemon/src/agy-view.ts`
