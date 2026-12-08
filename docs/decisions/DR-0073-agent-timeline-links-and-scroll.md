# DR-0073: エージェントの Timeline に main と同じメッセージごとのリンク・開いた時の末尾・一番下へのボタンを持たせ、agy の子孫も同じ URL で開く

- Status: Accepted (2026-12-07、kawaz) — ✅ 実装済み (URL は `locator.ts` の `parseUrl` / `agentTimelineHref` / `positionHref`、位置は `usePositionPin.ts`、agy の会話の TL は `AgyTimeline.tsx` が `useTranscriptLoader` / `useLiveTailSubscription` / `usePositionPin` / `usePositionLanding` / `useStickToBottom` / `useTimelineFolds` と `LoadOlder.tsx` の `useLoadOlder` / `LoadOlderButtons`、`ScrollButtons.tsx` の `ToolbarEdgeButtons` / `ToBottomPill` を使う、行の位置は `agy-transcript.ts` の `stepPosition`、fold の既定は `timeline-auto-open.ts` の `defaultTimelineAutoOpen` / `foldGroupShouldAutoOpen` と `context.ts` の `useAgentRequestOpen`、daemon の範囲の確認は `agy-tree.ts` の `AgyTrees.scope`、agy の transcript の範囲読み込みは `agy-view.ts` の `readAgyTranscript`、子孫の transcript の監視は `agy-transcript-follow.ts` の `watchTranscript`)
- Date: 2026-12-08

「Decision」は kawaz 2026-12-07 の決定をそのまま書いたもの。「Decision の細部 (統括 2026-12-08)」は、kawaz の決定で決まっていなかった点を統括が決めたもの。「追加の決定 (2026-12-08)」は、実装の後に kawaz と統括が決めたもの (§11・§13 は kawaz、§12 は統括)。「エージェントの TL」は claude の subagent / teammate / workflow の agent の TL ([DR-0025](./DR-0025-workflow-drilldown.md) §6) と、agy の会話の TL ([DR-0066](./DR-0066-agy-conversation-tool.md) §12) を指す。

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

**子の transcript の追記の通知** ([findings](../findings/2026-12-08-agy-child-transcript-watch.md)): macOS の Bun で、動いている子の `transcript_full.jsonl` の 9 回の追記の全部に、ファイルとディレクトリの `fs.watch` の通知が来た (サイズの変化と同じ時刻か、それより前)。agy は transcript を、書き込みの間に開いたままにしていない。DR-0066 §5 の「閉じるまで通知が来ない」は、agy の出力のファイル (開いたまま書かれる) の話で、子の transcript には当たらない。1 回の通知の間に 2 回伸びたことがあり、通知の回数は追記の回数と限らない

## Decision

### 1. agy の会話の TL の URL

agy の会話の TL の URL は `/s/<sid>/timeline/agent/agy/<conversationId>`。子も孫も同じ形で、親を URL に入れない (kawaz 2026-12-07)。

- daemon は、その id がそのセッションの始めた会話かその子孫かを、親の記録から辿って確かめてから中身を返す。子孫は親の会話の `brain/<親の id>/.system_generated/subagents/<子の id>.json` で辿る ([DR-0072](./DR-0072-agent-tree-one-tree.md) §8)
- 今の URL との違い: 形は今の `agentTimelineHref(sid, { agyid })` が作るものと同じで、変わらない。変わるのは次の 2 つ
  - 子と孫もこの形で開ける (今は daemon の会話の記録のある会話だけ)
  - daemon が返す範囲が「そのセッションの始めた会話かその子孫」になる (今は daemon の記録のある会話なら、どのセッションの URL からでも返す)。確かめるには、daemon がどのセッションの TL かを知る必要がある (今の `agy_transcript_subscribe` は agyid だけを持つ)

実装で決めた点 (2026-12-08):

- 子を辿る時、子の id が daemon の会話の記録 (`<state dir>/agy/<id>/conversation.json`) を持ち、その `created_by` がリクエストの `sid` でない会話は、子として辿らない (別のセッションの会話を、自分の会話の子として読ませない)
- 残る経路: daemon の記録を持たない brain の会話は、自分の会話の `subagents/` に偽の記録を配置すれば、子として読める。親子関係は brain の内容だけでは裏付けられない
- 読み取りは symlink を辿る ([DR-0008](./DR-0008-workspace-file-access.md)、§13): 会話のディレクトリ・`.system_generated`・`logs`・`subagents`・`steps`・transcript・`subagents/` の中の記録のファイル・`steps/<n>/output.txt` が symlink でも、要求のパスの字面で範囲内かを判定して読む
- 範囲の確認は、daemon がセッションの状態として保持している子孫の木を参照し、リクエストのたびに記録を走査しない。木に無い agyid へのリクエストでは、読み直し中の木の読み込みのみ待つ ([DR-0072](./DR-0072-agent-tree-one-tree.md) の追加の決定 2)。探索の件数・深さの上限は設けない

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

## Decision の細部 (統括 2026-12-08)

kawaz の決定 (上の Decision) で決まっていなかった点を、統括が決めた。

### 6. 対象

この DR の「エージェントの TL」は全部のエージェントの TL: subagent、teammate、workflow の agent、agy の会話とその子孫。

### 7. URL の位置の書き方

位置は path の末尾に足す。位置が無ければ今の形のまま。

| エージェント | 位置付きの path |
|---|---|
| subagent | `/s/<sid>/timeline/agent/sub/<agentId>/<position>` |
| teammate | `/s/<sid>/timeline/agent/tm/<name>/<position>` |
| workflow の agent | `/s/<sid>/timeline/agent/wf/<runId>/<agentId>/<position>` |
| agy の会話とその子孫 | `/s/<sid>/timeline/agent/agy/<conversationId>/<position>` |

`<position>` は、claude の agent では行の uuid、agy では `step_index` の数字。

- agy の道具の結果の step (`GENERIC`) は、直前の `PLANNER_RESPONSE` の道具のカードに統合して表示する (DR-0066 §12)。結果の step の位置を開いた場合は、その結果を表示しているカード (呼び出し側の step) に着地し、選択として表示する。クリックで URL に書き込む位置は、カードの呼び出し側の step
- URL に位置が無い時は末尾を表示する。位置の行が読み込んだ範囲に無い時は、位置の無い URL に置き換えて末尾へ移動する (機械的な移動なので即時、DR-0056)。セッション自身の TL も同じ

### 8. エージェントの TL に足さないもの

位置を持った後も、ブックマークの ☆、位置を使う dump のメニュー、`seek=true` は、エージェントの TL には足さない (今回の範囲外)。

### 9. fold の既定の範囲 (§5)

- エージェントの TL の既定で閉じるのは、agent との通信 (A: SendMessage、Agent の spawn、agy の依頼と応答) と、ファイルの書き換え (E: Edit / Write)。ただしその TL への依頼文は、A に含まれるが既定で開く (§12)
- ccmsg (C)、thinking (T)、Read のカードは、今もエージェントの TL の既定で閉じている
- fold の群 (items) の既定は変えない
- 結果として、エージェントの TL で既定で開く fold の群は、依頼文を含む群のみ。fold の群は、T・C・A・E のうち開く種類の項目か依頼文を含む場合のみ既定で開く (`timeline-auto-open.ts` の `foldGroupShouldAutoOpen`) ため
- 既に localStorage に覚えている設定は、そのまま使う (人が選んだ値なので消さない)
- agy の TL に、fold の既定のチェックボックスは足さない

### 10. agy の子の TL

- 開いている間は、子の transcript のファイルの変更を監視して、伸びた分を届ける (時間で見に行かない)
  - 監視するのは transcript のあるディレクトリ (`logs/`)。購読時に `logs/` が未作成なら、存在する最も近い親ディレクトリを監視し、`logs/` が作成された時点で監視を移して差分を配信する。監視を設定できない場合は購読を拒否する
  - macOS の Bun の `fs.watch` は、監視を作成した直後の変更を通知しないことがある ([findings](../findings/2026-12-08-agy-child-transcript-watch.md))。その間の追記は、次の追記の通知で配信する (読み込みは前回の位置から末尾まで)
- `agy_step_output_read` も、会話の transcript の読み込みと購読 (`agyid` を付けた `transcript_read` / `transcript_subscribe`、§11) と同じ範囲 (そのセッションが開始した会話とその子孫) で許可する
- 会話の transcript の読み込みと購読 (`transcript_read` / `transcript_subscribe` の `sid`) と `agy_step_output_read` は、どのセッションの TL かを指定する引数 (`sid`) を受け取る

## 追加の決定 (2026-12-08)

### 11. エージェントの TL は全量を読み込まず、過去分を読み込むボタンを配置する (kawaz 2026-12-08)

kawaz 2026-12-08: 「現状の main と同じ挙動と ui 方が当然良い」「全部読まず過去文を読むボタンを置くとこだよ」。

エージェントの TL は、本体の TL と同じく transcript の末尾の範囲のみ読み込み、それより前は TL の最上部のボタンで追加で読み込む。範囲の大きさ・ボタンの文言と配置・読み込み後のスクロール位置の保持は本体の TL と同じ ([DR-0009](./DR-0009-session-transcript-access.md) §3)。

- **claude の agent の TL (確認した結果)**: 本体と同じ `Timeline.tsx` で表示し、同じ `useTranscriptLoader.ts` が `transcript_read` に `agent_id` / `run_id` / `teammate` を付けて読み込む。初回は末尾の 1 MB (`TRANSCRIPT_READ_MAX_BYTES`)、過去分は `before` 付きで 5 MB (`TRANSCRIPT_READ_OLDER_MAX_BYTES`)。「↑過去分を上に読み込む↑」「↓過去分を下に読み込む↓」も本体と同じ条件で表示する。変更は無い
- **agy の会話の TL (子孫を含む)**: claude の agent の TL と同じ仕組みで読み込む
  - `transcript_read` / `transcript_subscribe` / `transcript_unsubscribe` と `ev:"transcript"` に `agyid` を追加する (`agent_id` / `run_id` / `teammate` とは併用できない)。daemon は §1 の範囲を確認した後、本体と同じ byte offset のページング (`transcript.ts` の `transcriptReadFile`) で agy の `transcript_full.jsonl` を読む。agy がまだ transcript を作成していない会話は空として応答する
  - 購読の応答は、その時点の transcript の完成した行の次の byte offset (`size`、`transcriptReadFile` と同じ行の境界) を返し、以降に追記された行を `agyid` を付けた `ev:"transcript"` で配信する。書きかけの行は、完成した時点で行全体を配信する。webui は本体と同じく、配信の `start` が読み込み済みの末尾と一致しない場合は `after` で読み直す。追記を検知する契機 (agy の出力の行、子孫は §10 のファイルの変更の通知) は変更しない。購読の開始中 (サイズの取得の後、追従の開始の前) に届いた契機は破棄されるため、根の会話でも子孫でも、追従の開始後に 1 回読み込む
  - 初回の読み込みと購読の開始の間に追記された行は、どの配信にも含まれない。webui は購読の応答の `size` が読み込み済みの末尾より大きい場合に、末尾から `after` で読み直す (`useLiveTailSubscription.ts`、`store.ts` の `timeline/subscribed`)。本体の TL と claude の agent の TL も同じ処理を使用する
  - webui は `AgyTimeline.tsx` で、本体の TL と同じ `useTranscriptLoader` / `useLiveTailSubscription` を `agyid` で使い、セッションの TL のキャッシュ (store の `sessionTrees` の `timeline`) に読み込む。過去分のボタンと読み込み後のスクロール位置の保持は、本体の TL から `LoadOlder.tsx` に切り出して共有する
  - 項目の key は、本体の TL と同じく行の byte offset から作る (`agy-transcript.ts` の `agyTimelineLines`)。過去分を前に追加しても、読み込み済みの項目の key と fold の開閉は変わらない。そのために次の 2 つを行う (統括 2026-12-08)
    - 過去分の末尾が fold の行で、窓の先頭の fold の群と結合する場合: 結合後の群は、描画済みの群の key (その群の先頭の行の byte offset) を引き継ぐ (`fold-tree.ts` の `anchorFoldGroups`)。群の開閉と、過去分を上に読み込む時のスクロール位置の保持の対象 (先頭の行の要素) が維持される
    - 範囲の先頭が tool の結果 (`GENERIC`) の行の場合: 結果は呼び出しのカードに描画されるため、呼び出しが前のページにあると、過去分の追加で独立した項目が消える。daemon は、末尾の範囲と過去分 (`before`) の範囲が tool の結果の行で始まる場合に、結果でない行 (呼び出しの行) まで範囲を前方に拡張して応答する (`agy-view.ts` の `withCallsOfResults`)。このため応答の行は `max_bytes` を超えることがある
  - 更新前から開いている webui のタブは、削除した op (`agy_transcript_subscribe` / `agy_transcript_unsubscribe`) を送信し、daemon は形に合わないリクエストとして拒否する (daemon.log に記録する)。そのタブの agy の会話の TL は、リロードするまで追記を受け取らない。daemon の更新後の再接続で、hello の応答の版と bundle の版が異なるため、topbar のリロードボタンが「新しい版」の色と title になる (`version-guard.ts` の `manual`。protocol の major は変わらないため、赤の表示にはならない)。自動ではリロードしない。拒否された後に古いタブの TL がどう表示されるかは確認していない
  - 削除する op: `agy_transcript_subscribe` / `agy_transcript_unsubscribe` と `ev:"agy_transcript"`。hooks の bundle は変わらないため、`PROTOCOL_VERSION` は更新しない ([DR-0002](./DR-0002-daemon-supervision.md) §4、`just check-protocol-bumped` で確認)
- **位置付きの URL**: 位置の step が読み込み済みの範囲に無い場合は、本体の TL で `seek=true` の無い位置と同じく、位置の無い URL に置き換えて末尾へ移動する (§7)。エージェントの TL は `seek=true` を持たないため (§8)、過去分を読み込んで探すことはしない

### 12. 依頼文は既定で開く (統括 2026-12-08)

kawaz 2026-12-08 は判断を統括に委任した。

エージェントの TL の fold の既定で、agent との通信 (A) は閉じるが、その TL への依頼文は既定で開く。TL を開いた時に何を依頼されたかを読める状態にするため。

- 依頼文: subagent / teammate / workflow の agent の TL の親からの依頼 (spawn prompt)、agy の会話の TL の `USER_INPUT`。どちらも spawn prompt として表示する (`userMessageKind: "spawn-prompt"`)
- 依頼文を含む fold の群も既定で開く (`timeline-auto-open.ts` の `foldGroupShouldAutoOpen`)。依頼文の項目の開閉は A の設定と別に、既定で開く (`context.ts` の `useAgentRequestOpen`)。自動展開の設定を変更すると、A の項目と同じく既定 (開く) に戻る
- 依頼文以外の A (SendMessage、Agent の起動、agy への依頼と応答) と E は閉じたまま (§9)

### 13. agy の記録の読み取りは symlink を辿る (kawaz 2026-12-08)

kawaz 2026-12-08: 読み取りは symlink を辿る ([DR-0008](./DR-0008-workspace-file-access.md) §3)。symlink を理由に読み取りを拒否する検査は設けない。

- 範囲内かは、要求されたパスの字面で判定する (DR-0008 §3 の読み出しと同じ方式)。`agy_step_output_read` は `steps/<step>/output.txt` を、`step` が整数のため字面で会話の `steps/` の中のパスとして組み立て、実体のパスとは比較しない
- 子の記録 `subagents/<id>.json` は、symlink でも辿って読む
- 別のセッションが開始した会話を子として辿らない検査 (§1 の `created_by` の照合) は維持する
- パスの字面での範囲外への脱出 (`..` を含む id など) は、引き続き拒否する (`agy-tree.ts` の `conversationDir`)

## 影響を受ける既存の記述

- [DR-0025](./DR-0025-workflow-drilldown.md) §6 の「TL の位置の選択と、位置を使う吹き出しの dump のメニューは出さない。§7 のとおり agent の TL の URL は位置を持てない」と §7 の「agent の TL の位置は常に `head` で、URL に位置は載らない」: §2 と §7 で位置を持つ。dump のメニューを出さないことは §8 のとおり変わらないが、その理由 (位置を持てない) の記述が古くなる
- [DR-0025](./DR-0025-workflow-drilldown.md) §7 の URL の表と [webui-url-grammar](../design/webui-url-grammar.md) の path の表: agy の会話の TL の行 (§1) と、位置付きの path (§7) が無い
- [DR-0058](./DR-0058-timeline-bookmarks.md) §2 の「agent の TL では全部 (agent の TL は位置を URL で表せず …)」: ☆ を出さないことは §8 のとおり変わらないが、その理由の記述が古くなる
- [DR-0066](./DR-0066-agy-conversation-tool.md) §5 は、macOS の Bun で、別のプロセスが開いたまま書く追記に fs.watch の通知が来ず、ファイルが閉じられた時だけ来たと記録している (agy の出力のファイルで確かめたもの)。§10 の子の transcript は同じ条件に当たらない (「確かめたこと」の子の transcript の追記の通知)
- [DR-0066](./DR-0066-agy-conversation-tool.md) §12 の「daemon が読むのは、自分の会話の記録がある agyid の、そのファイルだけ」: §1 の「そのセッションの始めた会話かその子孫」と範囲が違う
- `packages/webui/src/client/timeline-auto-open.ts` の `defaultTimelineAutoOpen(true)` (agent の TL の既定で A と E が開く): §5 と食い違う
- [DR-0025](./DR-0025-workflow-drilldown.md) §3・§4 の `transcript_read` / `transcript_subscribe` の agent の引数 (`agent_id` / `run_id` / `teammate`): §11 で `agyid` を追加した。agy の会話の transcript の範囲の確認は §1 の方式で、DR-0025 §5 の検査は使わない

## Consequences

- claude の agent の TL は、開いた時の末尾と一番下へのボタンを既に持つので、足すのはメッセージごとのリンク (§2) と fold の既定 (§5)。agy の会話の TL は §2〜§5 の全部を足す
- エージェントの TL の URL が位置を持つようになる
- agy の子孫の TL を返すために、daemon が親の会話の `subagents/` を読んで構築し保持している子孫の木で、その id が子孫かを確認する (DR-0072 の追加の決定 2)
- agy の会話の TL は、長い会話でも末尾の範囲のみ読み込む (§11)。読み込み済みの範囲に無い step の位置付きの URL は、過去分を読み込んでも自動では着地しない (末尾へ移動する)

## 関連

- [DR-0025](./DR-0025-workflow-drilldown.md) §6・§7 — agent の TL とその URL
- [DR-0054](./DR-0054-timeline-day-bands.md) §11 — `↓先頭に移動↓`
- [DR-0056](./DR-0056-scroll-motion-by-cause.md) — ⤓、開いた時の末尾、スクロールの動かし方
- [DR-0058](./DR-0058-timeline-bookmarks.md) §2・§6 — TL の位置、fold の中の行への着地、位置へ移る
- [DR-0009](./DR-0009-session-transcript-access.md) §3 — transcript の範囲読み込みと過去分を読み込むボタン
- [DR-0008](./DR-0008-workspace-file-access.md) §3 — 読み出しはパスの字面で判定し、symlink を辿る
- [DR-0066](./DR-0066-agy-conversation-tool.md) §12 — agy の会話の TL
- [DR-0072](./DR-0072-agent-tree-one-tree.md) §8 — agy の子孫を木に出すこと
- [webui-url-grammar](../design/webui-url-grammar.md) — URL の文法
- `packages/webui/src/client/locator.ts` (`agentTimelineHref`、`parseUrl`)、`packages/webui/src/client/components/timeline/AgyTimeline.tsx`、`packages/webui/src/client/components/timeline/LoadOlder.tsx`、`packages/webui/src/client/agy-transcript.ts`、`packages/daemon/src/agy-view.ts`、`packages/daemon/src/agy-tree.ts`、`packages/daemon/src/agy-transcript-follow.ts`
