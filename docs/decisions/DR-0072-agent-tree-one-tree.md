# DR-0072: エージェントツリーを main を根とした 1 本の木にし、行を `{ラベル} {dur} {fork の印} {name}` の 1 つの形にする

- Status: Accepted (2026-12-07、kawaz。行の形と並びは 2026-12-08、kawaz) — ✅ 実装済み (木の構築・並び・inactive・ラベルの部品 (提供元・tier・effort の目盛り・カウンター・ラベルの幅) は webui の `agent-tree-rows.ts`、描画は `AgentTreePanel.tsx`、寸法と色は `app.css` の `.agent-tree-*`。agy の子孫の木と範囲の確認は daemon の `agy-tree.ts` の `AgyTrees`、workflow の run を開始した agent は `session-status.ts` の `readAgentTree`、agy の `description` は protocol の `agy.ts` と daemon の `agy.ts`)
- Date: 2026-12-08

「Decision」は kawaz 2026-12-07 の決定をそのまま書いたもの (§2 の行の形と §4 の並びは kawaz 2026-12-08 の決定)。「Decision の細部 (統括 2026-12-08)」は、kawaz の決定で決まっていなかった点を統括が決めたもの。「追加の決定」は、実装の時に統括が決めたもの。[DR-0020](./DR-0020-session-status-tab.md) の「Addendum 2026-11-06: agent tree パネルの行」を置き換える。「確かめたこと」は起草の時に記録と実装を読んで確かめた事実で、決定ではない。

## Context

### 今の agent tree (実装を読んで確かめたこと)

Timeline の左ペインの agent tree (`packages/webui/src/client/components/AgentTreePanel.tsx`、純関数は `agent-tree-view.ts`) は、上から次を並べる。

- `main` の行: セッション自身の TL へのリンクだけを持つ 1 行 (点・model・時間は無い)
- Agents の節 (`Agents (N live / M)`): 最上段の行を state の区画 (`agentListSection`: `active` / `idle` / `completed` / `unknown`、開閉あり) に分け、区画の中を model の見出し (`groupByModel`) で分ける。最上段の行は `● [effort] 経過時間 名前`、配下の行は `● 経過時間 名前 (model/effort)`
- Workflows の節 (`Workflows (N live / M)`): run → phase → member
- agy の節 (`agy (N live / M)`): DR-0066 の会話を model の見出し (`groupAgyByModel`) で分け、行は `● [effort] 経過時間 名前`

行の部品の今の出どころ:

| 部品 | 出どころ |
|---|---|
| 点 (statusdot) | `dotProps(state)`。働いている state は `--success` で脈打ち、`error` / `failed` は `--danger`。agy の会話は `agySection` (結果の無い依頼があれば `active`、プロセスが居れば `idle`、どちらも無ければ `completed`) の色 |
| model | agent はノードの `running_model`、無ければ meta.json の `model` (DR-0020 Addendum 2026-11-06「agent tree のノードの名前・実際の model・effort」)。綴りは `shortModel` (`claude-` を落とすだけで、版と `[1m]` は残る。`opus-5-5`、`fable-5-1[1m]`)、gpt 系は `listModelName` (`gpt-6-sol` → `sol`)。agy は会話の記録のモデル名を `agyModelView` (DR-0066 §3 の系列名の作り方) で読んだ系列名 |
| effort | agent は `running_model` と同じ行の `effort`。agy はモデル名の末尾の強さ (無ければ記録の `effort`) |
| 経過時間 | `last_activity_ms` (agy は記録の `last_at`) からの経過を `formatCoarseDuration` (`28m` / `3h` / `2d`、60 秒未満は `45s`) |
| 名前 | agent は `teammate_name`、無ければ `description`、無ければ `agent_type`、無ければ `agent_id` (DR-0025 §6、`displayLabel`)。agy は `agyid:<agyid の先頭 8 字>` (`agyName`) |

並びは daemon が層ごとに `last_activity_ms` の新しい順に並べたもの (DR-0025 §2) を、区画と model の見出しで分け直し、見出しの中を effort の高い順にしている。

### 確かめたこと (2026-12-08)

**fork で起こした agent の見分け方** (`<sidDir>/subagents/agent-*.meta.json`): 個人面の config dir の、最近 30 日の meta.json 1,122 件 (ccmsg を含む 5 つのプロジェクトの 9 セッションに fork がある) を読んだ。

- fork の 52 件はどれも `agentType` が `"fork"`、`isFork` が `true`、`model` が `"inherit"` の 3 つを同時に持つ。fork でない 1,070 件には 3 つのどれも無い
- daemon は `agentType` をノードの `agent_type` として webui に運んでいる (`AgentMetaSchema`)。`isFork` は `AgentMetaSchema` に無い
- btw の fork (DR-0060) も同じ 3 つを持ち、さらに `pluginSteered: true` と `description: "ccmsg btw"` を持つ。daemon はこれを木に入れない (`session-status.ts` の `isBtwFork`)

**fork の行の model**: fork の transcript (`agent-<agentId>.jsonl`) の assistant 行は、`message.model` と `effort` に親と同じ値を持つ。assistant 行のある fork 49 件のうち、親が main の 29 件は main の transcript の値と、親が subagent の 20 件は親の transcript の値と、全件で一致した (`claude-fable-5-2/low`、`claude-opus-5-5/high`、`claude-sonnet-5-5/medium`、`claude-haiku-5-5/medium` 等)。

- なので fork の行は、自分の transcript に assistant 行が 1 つでもあれば、今のノードの `running_model` / `effort` で親と同じ model を出せる
- 自分の transcript に assistant 行がまだ無い間 (3 件) は、meta.json の `model` が `inherit` しか無い。その間も親の model は、木の親の行 (`running_model`) か、meta.json の `parentAgentId` (subagent が起こした fork にある) で引ける

**agy の子と孫** (`~/.gemini/antigravity-cli/brain/` の 24 の親の会話と、その子 75 件):

- 子の記録 `subagents/<子の conversationId>.json` が持つ欄は `conversationId`・`subagentDescriptor` (`typeName`・`role`)・`state`・`spawnStepIndex`・`workspaceUris` の 5 つだけで、model も effort も持たない
- 子の model と effort は、子の `brain/<子の id>/.system_generated/logs/transcript_full.jsonl` の `PLANNER_RESPONSE` の行の `model` (`gemini-4-neon-high`、`claude-opus-5-5-high` 等) から読める。effort はその名前の末尾の強さで、別の欄は無い。子の model は親と違うことがある (親 `gemini-4-neon-high` の子に `gemini-4-hydrogen-tiered-high` が 1 件。親の `invoke_subagent` の引数は `Prompt`・`Role`・`TypeName` で、この 1 件だけ `Model` が付いていた)
- `state` の値は `SUBAGENT_STATE_ALIVE` (60 件) と `SUBAGENT_STATE_KILLED` (15 件)。親の会話が終わった後も `ALIVE` のまま残る (`8c659b8f…` の子 18 件は全部 `ALIVE` で、どの子の transcript も止まっていた)
- 子が自分の `subagents/` を持つ例 (孫) は 75 件の中に無かった。子の道具の呼び出し (`read_file`・`edit_file`・`run_command`・`write_file`・`send_message`・`search_web`) にも `invoke_subagent` は無い。孫が同じ形で辿れるかは未確認
- 子は daemon の会話の記録 (`<state dir>/agy/<agyid>/`) を持たない (75 件全部)。daemon が記録を持つのは run で始めた会話だけ

## Decision

### 1. 区分けをやめる

model ごとの見出しによる区分けをやめる。state ごとの区画 (`active` / `idle` / `completed` / `unknown`) と、その開閉もやめる (kawaz 2026-12-07)。

### 2. 行の形

agent の形の行 (agent・fork・workflow の member・agy の会話・agy の子孫・根の main) はどれも `{ラベル} {dur} {fork の印} {name}` の 1 つの形にする。最上段と配下で形を変えない。agy の会話も同じ形で、同じ木に入れる (別の節にしない) (kawaz 2026-12-07)。ラベルの部品・色・開閉・カウンターは kawaz 2026-12-08 の決定 (確定したモックと [issue](../issue/archive/2026-12-08-agent-tree-row-redesign.md)) による。

- ラベルは model と effort をまとめた 1 つの部品で、先頭に提供元 (claude・gemini・codex) のアイコン、続けて model の名前を置く。開閉の三角と状態の点は置かない
- model の名前は系統の名前だけ (`opus`・`fable`・`carbon`・`sol` など) にする。提供元の接頭辞・版の番号・`[1m]` は出さない。agy 経由の claude (`claude-opus-5-5-high` 等) も `opus` (kawaz 2026-12-07「フルモデル名が出てるのがまず間違い、各社フルモデルではなく簡略表示に」)。`hydrogen` はラベルに `hydro` と表示する
- model が分からない間は、ラベルに `?` を中央寄せで表示し、色は中立にする。提供元のアイコンは表示する
- ラベルの色相は model の tier (金 > 紫 > 青 > 緑灰)。tier は §4 の表の 1〜4
- effort は、ラベルの上辺の枠線に重ねた 5 つの目盛りの点灯数で表す (low 1・medium 2・high 3・xhigh 4・max 5)。点灯した目盛りは枠線の 3 倍の太さで、枠線に上下対称に重なる。点灯していない目盛りは枠線のままにする。effort が分からない行は目盛りを表示しない
- 提供元のアイコンの色は提供元ごとの固定の色で、tier・effort・状態によって変えない
- 動作中と待機中は区別しない (kawaz「謎のドットがうざい」「明滅がうざい」)
- 終了した行 (§5 の終わったもの、プロセスの無い agy の会話、kill された agy の子) のラベルは、tier と effort によらず灰色にする
- 終了した行は inactive の一種として扱う (`[ ] inactive を表示` が off の間は表示しない、§5)。そのうえで、ラベルの model の名前と行の名前に打ち消し線を付け、終了していない inactive の行 (30 分以上の idle など) と見分けられるようにする。線の色は文字色 (error / failed の行は赤)。fork の印と経過時間には付けない。根の main の行がセッションの終了で終了した行になる場合も同じ (kawaz 2026-12-08、[issue](../issue/archive/2026-12-08-agent-tree-row-redesign.md) の「実装の後に決定した事項」)
- error / failed の行は、ラベルの model の名前と行の名前の文字色を赤にする。ラベルの枠線は終了した行と同じ灰色。提供元のアイコンは差し替えない (kawaz 2026-12-08)
- inactive (§5) の行は名前を薄くし、ラベルの枠線を tier の色を薄めたものにする。inactive でない行の枠線は tier の色そのもの
- 子を持つ行は、ラベルを押すと子を開閉する (button として操作でき、`aria-expanded` を持つ)。子を閉じたラベルの後ろには重なりの影を付ける
- 子を持つ行は、ラベルの右の辺にカウンターを重ねる。子孫 (子・孫…) を inactive でないもの (active) と inactive (§5) のものの 2 つの数で数え、表示はこの 2 つの数と `[ ] inactive を表示` の状態のみで決める (kawaz 2026-12-09)。数は `[ ] inactive を表示` の状態によらない (表示しない行も数える)。カウンターの見た目は 2 種類で、active のカウンターは地が文字色・数が背景色の反転、inactive のカウンターは地がラベルの地の色・数が弱い文字色。輪はどちらも tier の色

| active | inactive | `[ ] inactive を表示` | 表示 |
|---|---|---|---|
| 0 | 0 | on / off | カウンターなし (余白もなし) |
| 0 | 1 以上 | on / off | inactive のカウンターに inactive の数 |
| 1 以上 | 0 | on / off | active のカウンターに active の数 |
| 1 以上 | 1 以上 | off | active のカウンターに active の数 |
| 1 以上 | 1 以上 | on | active のカウンターに `{active}+{inactive}` (長さは制限しない)。`+{inactive}` は灰色 (kawaz 2026-12-09) |

- ラベルの幅は、表示中の行 (開いている行の子のうち表示する行) のラベルに表示する model の名前のうち、最長の文字数に合わせる (model ごとに幅を変えない)
- `{dur}` (経過時間) はラベルの横に置く
- 寸法は名前の文字の大きさを基準にした単位で指定する。1px の線 (枠線・目盛り・カウンターの輪) とカウンターの輪の太さと位置は px で指定する
- 名前の省略や折り返しには手を入れない (今の行の扱いのまま)
- Timeline の 🤖 の吹き出しの `(model/effort)` の綴り (`agentEngineLabel`) は今回変えない

### 3. main を根とした木

全体を main を根とした木にする。根の main の行も他の行と同じ形にする (kawaz 2026-12-07)。

### 4. 並び

各層の並びは、強さの順として次の順で比べる (kawaz 2026-12-08、[issue](../issue/archive/2026-12-08-agent-tree-row-redesign.md))。

1. 動いている行 (inactive (§5) でないもの) → inactive で終了していない行 → 終了した行 (§2) の 3 段階 (kawaz 2026-12-08、[issue](../issue/archive/2026-12-08-agent-tree-row-redesign.md) の「実装の後に決定した事項」)
2. model の tier (下の表)
3. effort の高い順。effort が分からないものは同じ tier の最後
4. model の系統の順 (下の表の順)
5. 最後に動いた時刻 (`last_activity_ms`) の新しい順 (daemon の並び)

同じ tier の中では、effort を系統より先に比べる。

model の系統の順と tier は次のとおり (tier ごとに claude → gemini → codex):

| 順 | 系統 | tier | 提供元 |
|---|---|---|---|
| 1 | mythos | 1 | claude |
| 2 | fable | 1 | claude |
| 3 | carbon | 1 | gemini |
| 4 | astra | 1 | codex |
| 5 | opus | 2 | claude |
| 6 | neon | 2 | gemini |
| 7 | sol | 2 | codex |
| 8 | sonnet | 3 | claude |
| 9 | hydrogen | 3 | gemini |
| 10 | luna | 3 | codex |
| 11 | haiku | 4 | claude |
| 12 | 系統を読み取れない id (id をそのまま出し、名前の順) | tier の後ろ | |
| 13 | model が分からないもの (`?`) | tier の後ろ | |

新しい model が出るたびにこの表を更新する。

status は 1 の 3 段階だけを並びに使う。終了した行は §2 の終了した行 (§5 の終わったもの、プロセスの無い agy の会話、kill された agy の子) で、error / failed の行を含む。終了と失敗の違いは並びに使わず、error / failed の行の文字色 (§2) で示す。

### 5. inactive を表示するかのチェックボックス

木の上に `[ ] inactive を表示` のチェックボックスを置く。既定は off (kawaz 2026-12-07)。

- inactive は次のもの:
  - 終わったもの (`completed`・`done`・`stopped`・`killed`・`failed`・`error`)
  - 分からない state
  - 最後に動いてから 30 分以上たった idle
  - `last_activity_ms` の無い idle
- 30 分未満の idle と、動いているものは表示する側
- 動いている子孫を持つ行は、自分が inactive でも表示する
- 見出しの `(N live / M)` の数は残す
- (統括 2026-12-08) 表示する行を、inactive でない子孫を持つ行と、選択中の TL の行とその祖先に広げた (「実装で決めた点」)

### 6. fork の印

fork で起こした agent の行には、時間の次・名前の前に、目立たない印を付ける。薄い色の 1 字で、案は `⑂` (kawaz 2026-12-07)。fork は meta.json で見分けられる (「確かめたこと」: `agentType: "fork"`・`isFork: true`・`model: "inherit"`)。

### 7. agy の会話の名前

agy の tool に、Agent ツールの `description` と同じ役割の短い名前の引数を足し、新しい会話では必須にする。木の行の `{name}` にそれを出す。名前の無い既存の会話は `agyid:<先頭 8 字>` のまま (kawaz 2026-12-07)。

[DR-0066](./DR-0066-agy-conversation-tool.md) で変える点 (本文の書き換えは実装の時に行う):

- §3 の input schema (`op` から `verbose` までの一覧): 名前の引数を足す
- §3 の「呼び出し」と field の表: 「run (新しい会話)」の「書く field」に名前の引数を足す
- §3 の field の箇条: 名前の引数が何か (Agent ツールの `description` と同じ役割の短い名前で、木の行に出る) を足す
- §4 の会話の記録の表: 会話の記録に名前を足す。木の agy の行の元は §12 のとおり会話の記録 (`agy_conversations`) なので、行に名前を出すには記録が持つ必要がある
- §12 の webui での見え方: エージェントの一覧の agy の会話の行が名前を出すこと。名前を持たない記録の行は `agyid:<先頭 8 字>` を出すこと
- §13 の tool の description の骨子の「定型」: 新しい会話の run に名前を書くこと
- protocol の `AgyRunNewSchema` (`packages/protocol/src/agy.ts`)、hooks の tool の input schema (`hooks/tool-input-schemas.ts`) と description (`hooks/tool-descriptions.ts`)、session_status の `AgyConversationSummarySchema` (`packages/protocol/src/agy-view.ts`) が、この変更の及ぶ実装

### 8. agy の子孫

agy の子孫も木に出す (kawaz 2026-12-07)。

- agy は子を起こすと、親の会話の `~/.gemini/antigravity-cli/brain/<親の id>/.system_generated/subagents/<子の conversationId>.json` に `subagentDescriptor` (`typeName`、`role`)・`state`・`spawnStepIndex` を書く。子は自分の conversationId で独立した記録 (`brain/<子の id>/.system_generated/logs/transcript_full.jsonl`) を持つ
- 子の行の `{name}` は `role`
- 子の model と effort は、子の transcript の行の `model` から読める (「確かめたこと」)。descriptor は model を持たない

## Decision の細部 (統括 2026-12-08)

kawaz の決定 (上の Decision) で決まっていなかった点を、統括が決めた。

### 9. 見出しの数

- `(N live / M)` は木の上の、`[ ] inactive を表示` のチェックボックスと同じ行に置く
- 数えるのは main 以外の、agent の形の行 (agent・fork・workflow の member・agy の会話・agy の子孫)。workflow の run と phase の行 (追加の決定 1) は数えない。N は inactive (§5) でない行の数、M は全部の行の数

### 10. 根の main の行

- model と effort は、状態行の ctx 行 (DR-0020 Addendum 2026-10-25) と同じ出どころ
- dur はセッションの最後の活動からの経過
- `{name}` は `main`
- main は inactive でも常に出す

### 11. effort が分からない時

- ラベルに effort の目盛りを表示しない
- 並びでは、同じ tier の中で effort の分かるものの後に置く (§4)

### 12. 系統の読み取り方

- model の id を `-` で分けた語の中に、§4 の表の 11 系統の名前と同じ語があれば、その系統とする (`gemini-4-hydrogen-tiered-high` は `hydrogen`)
- 無ければ「系統を読み取れない id」で、id のまま出す (`gemini-3.8-flash` は `gemini-3.8-flash`)
- meta.json の `model` の `inherit` は model として扱わない

### 13. model の読み元

- 読み元の順は今のまま: ノードの `running_model`、無ければ meta.json の `model`
- fork の行で、自分の transcript に assistant 行がまだ無い間は、親の行の model と effort を出す。fork の model と effort は、親と全件で一致していた (「確かめたこと」)。親も分からなければ model が分からない行 (`?`)

### 14. agy の会話の動作と inactive

- 結果の無い依頼がある会話は、動いているもの
- プロセスだけが居る会話は idle として、§5 の 30 分の規則に掛ける。時刻は会話の記録の `last_at`
- プロセスの無い会話は inactive
- dur は `last_at` からの経過

### 15. agy の子

- `state` が `SUBAGENT_STATE_KILLED` の子は inactive
- `SUBAGENT_STATE_ALIVE` は生死を表さない (「確かめたこと」) ので、その子は、動いている場合 (下記) を除き idle として §5 の 30 分の規則に掛ける。時刻は子の transcript の最後の行の時刻 (`created_at`)
- 子が今動いているかは、次の 3 つが揃うことで判定する (追加の決定 3):
  - 根の会話 (daemon が開始した会話) にプロセスが居る。子は根の会話の `agy` のプロセスの中で動き、自分の出力もプロセスも持たない ([findings](../findings/2026-12-08-agy-child-transcript-watch.md)、DR-0073 §10)
  - `state` が `SUBAGENT_STATE_KILLED` でない
  - 子の transcript の最後の行が turn の途中: turn の終わりの行 (tool を呼ばない `PLANNER_RESPONSE`、または `ERROR_MESSAGE`) でない。行がまだ無い子は、最初の turn の途中とする
- 判定の根拠 (`~/.gemini/antigravity-cli/brain/` の既存の記録の読み取り、2026-12-08): 26 の親の会話の子の transcript 90 件の最後の行は、tool を呼ばない `PLANNER_RESPONSE` が 72 件 (`ALIVE` 65・`KILLED` 7)、`GENERIC` (tool の結果) が 16 件 (`ALIVE` 9・`KILLED` 7)、tool を呼ぶ `PLANNER_RESPONSE` が 1 件 (`ALIVE`)、`ERROR_MESSAGE` が 1 件 (`KILLED`)。どの子の transcript でも、tool を呼ばない `PLANNER_RESPONSE` の次の行は、次の turn の入力 (`SYSTEM_MESSAGE`、1 件) か `ERROR_MESSAGE` (3 件) だけだった。findings の観測で動いていた子 (`ddedb4e6…`) の transcript は、tool を呼ぶ `PLANNER_RESPONSE` と `GENERIC` が交互に伸び、tool を呼ばない `PLANNER_RESPONSE` で終わり、その時刻に親の会話に `SYSTEM_MESSAGE` が届いていた
- 限界: 動いている最中の子を観測したのはこの 1 件のみ (動いている会話は用意できないため、既存の記録から判定した)。最後の行が turn の途中の子 (記録の 17 件、うち `KILLED` 7) は、turn の途中で止まったもの (根のプロセスの終了や kill) と読めるが、それぞれの根のプロセスがその時に居たかは確認していない。根のプロセスが居ない場合は、動いていないと判定する。根のプロセスが居る間に子の turn が途中で止まった場合 (kill されずに中断された場合) は、動いていると誤って判定しうる。孫は記録に無く、同じ形で判定できるかは未確認
- 親の会話に結果待ちの依頼があるかは判定に使わない: 親は `invoke_subagent` の結果 (子を起動したこと) を受け取った後、tool を呼ばない `PLANNER_RESPONSE` で turn を終え、子が終わると `SYSTEM_MESSAGE` で起こされる (findings の観測の親 `f2396c1f…`)。子が動いている間、親に結果を待つ依頼は残らない
- 子の model と effort は、子の transcript の最後の `PLANNER_RESPONSE` の行の `model` から読む

### 16. agy の会話の木の位置

- subagent が始めた agy の会話は、始めた subagent の行の下に置く。どの subagent かは、依頼の記録の届け先の agent id で決める
- main が始めた会話は main の直下に置く

### 17. agy の名前の引数

- 引数の名前は `description` (Agent ツールと同じ名前)
- 新しい会話の run で必須。空は不可。長さの上限は設けない
- 必須とするのは model に示す tool の input schema と、module が呼び出しを読む schema (`AgyRunNewSchema`)。daemon が受け付ける wire の `agy_run` (`AgyRunNewRequestSchema`) では省略可能とし、省略された新しい会話は名前の無い会話 (`agyid:<先頭 8 字>`) として受け付ける。`description` を追加する前の bundle を読み込んだまま動いている module は `description` を送らないため、wire でも必須にすると、その module からの新しい会話がすべて拒否される
- 続きの run では書けない (`model` 等と同じ扱い。DR-0066 §3 の「表に無い field を書いた呼び出しは断る」)
- status の返事に含める

§7 の DR-0066 で変える点に、次を足す:

- §3: 引数の名前は `description`。field の表の「run (続き)」には足さない (書けば断る)
- §8 の status の返事の表: `description` を返す

### 18. チェックボックスの状態

`[ ] inactive を表示` の状態は覚えない。開くたびに off から始まる。

### 19. 本体が待っている agent の数

[DR-0054](./DR-0054-timeline-day-bands.md) §4 の「本体が待っている agent の数」の数え方は変えない。

## 追加の決定 (統括 2026-12-08)

### 追加の決定 1. Workflows を木に含める

kawaz 2026-12-08 は判断を統括に委任した。

- Workflows の節は廃止し、workflow の run を main の直下、または run を開始した agent の行の下のノードとする。その下に phase、その下に member (agent) を配置する
- run を開始した agent は、その run の `Workflow` の結果 (`toolUseResult.runId`) を transcript に持つ subagent / teammate とする。daemon が `agent_tree` の run に `parent_agent_id` として付ける ([DR-0025](./DR-0025-workflow-drilldown.md) §2)。main の transcript にある run と、どの transcript にも無い run は main の直下
- member の行は他の agent と同じ形 (§2)。run と phase の行は agent ではないためラベルを持たず、run は開閉の三角・点・run 名・進行状況、phase は開閉の三角・index・title・進行状況を表示する (Workflows の節が表示していた情報を維持する)。run と phase は既定で閉じる。run と phase の行は §2 の行の形に合わせない (kawaz 2026-12-08「workflow 自体、ユーザの指示がない限り使われない。対応不要」)
- 並び: run と phase は、同じ層の agent の行の後に配置し、その中では最後に動作した時刻の新しい順とする (phase の時刻は配下の member の最も新しい時刻)
- `[ ] inactive を表示` が off の場合、終了した run (`done < total` でも `total === 0` でもない run) は表示しない。動作中の member を持つ run は表示する

### 追加の決定 2. agy の子孫の情報は daemon がセッションの状態として保持する

- daemon は、セッションが開始した agy の会話ごとに、子孫の木 (親子関係、`role`、`typeName`、`state`、model、最後の行の時刻、最後の行が turn の途中か) を構築し、session status の `agy_conversations` の各会話の `descendants` として webui に配信する。会話の名前 (`description`) と、会話を開始した agent (最初の依頼の届け先の agent id、`agent_id`、§16) も同じく配信する
- 木は初めて必要になった時 (session status の応答、範囲の確認) に 1 回読み込み、以後はイベントでのみ読み直す (時間による確認はしない): 根の会話の `agy` の出力の行と、根の会話にプロセスが居る間に通知される `subagents/` ディレクトリ (根と各子孫) と子孫の `logs/` の変更、根の会話のプロセスの起動と終了。プロセスが起動しても、まだ読み込んでいない木は読み込まない。子孫は根の会話のプロセスの中で動くため、プロセスが居ない間は変わらない。読み直しのたびに木の全体を `agy` の記録から読み込むので、`fs.watch` が監視の作成直後の変更を通知しなかった場合 ([findings](../findings/2026-12-08-agy-child-transcript-watch.md)) も、次の変更の通知でその差分を取り込む。子孫の transcript は前回の読み込みの位置から続きを読む
- 監視するディレクトリがまだ作成されていない場合 (`brain/<id>` が未作成の会話を含む) は、`agy` の brain のルートまでの存在する最も近いディレクトリを監視し、作成された時点で下の階層へ監視を移す
- 子の記録 (`subagents/<子>.json`) が、存在するが読み込めない場合 (`agy` が書き込み途中の空のファイルや不完全な JSON) は、前回読み込んだ内容を保持し、その子と子孫を木から削除しない。前回の内容の無い子 (初めて現れた子) は、読み込めるまで木に入れない
- 木が変わった時と、会話の記録 (プロセスの有無、依頼の数) を保存した時に、開始したセッションの session status を配信する
- `agyid` 付きの `transcript_read` / `transcript_subscribe` と `agy_step_output_read` の範囲の確認 (その会話がセッションの開始した会話か、その子孫か) は、この保持している木を参照する。リクエストのたびに会話の記録と `subagents/` を走査しない。木に無い agyid へのリクエストは、そのセッションの木のうち、前回の読み込みの後にイベントがあり読み直し中のもののみ、その読み込みを待ってから確認する。webui が子孫の行を表示するのは、その子を取り込んだ木の読み込みの後であるため、行から開いた TL のリクエストは木に含まれる。daemon は起動時に会話の記録を読み込んで根の会話を把握し (`agy.ts` の `load`)、記録の通知が無い場合 (テストの daemon など) は最初の範囲の確認で 1 回のみ記録を読み込む
- 読み取りは symlink を辿る ([DR-0008](./DR-0008-workspace-file-access.md)、DR-0073 §13)。別のセッションが開始した会話を子として辿らない検査は維持する

### 追加の決定 3. agy の子が動いているかの判定

§15 の「実装の時に決める」を、既存の記録から決めた。判定・根拠・限界は §15 に記載した。

## 実装で決めた点 (統括 2026-12-08 承認)

DR に記載の無い点で、実装の時に次のとおりにした。

- workflow の member の `pending` (まだ始まっていない) は idle として §5 の 30 分の規則に掛ける (時刻の無い member は inactive)
- phase の行は、run が終了している場合に inactive とする。動作中の run の phase は、未開始でも表示する (淡色の表示は維持する)
- §5 の「動いている子孫を持つ行は表示する」を、「inactive でない子孫を持つ行は表示する」とする。完了した subagent が開始し、プロセスの残る agy の会話 (30 分未満の idle) のように、inactive でない行の親が inactive の場合に、行が数 (`N live`) に入るのに表示されないことを避けるため。表示しない行の子孫も表示しない
- 選択中の TL の行とその祖先は、inactive でも常に表示する
- `[ ] inactive を表示` と `(N live / M)` の行は、main 以外の行が 1 つも無い間は配置しない
- 根の main の行の dur は、セッションの一覧の行と同じ `last_activity_at` からの経過
- workflow の member の行には、Workflows の節が表示していた tokens と state の注記を表示しない (§2 の行の形にそろえる)
- `role` を持たない agy の子の名前は `agyid:<先頭 8 字>`
- 同じ親の agy の子は、daemon が id の順に並べて配信する (webui は §4 の規則で並べ直す)

## §2・§4 の実装で決めた点 (統括 2026-12-08 承認)

§2・§4 の実装の時に、モックと issue で決まっていなかった点を次のとおりにした。

- 提供元は model の id の先頭の語 (`claude`・`gemini`、`gpt` は codex) で決め、無ければ §4 の表の系統の提供元で決める。それでも決まらない行は、Claude Code の agent と main は claude、fork は親の行、agy の子は親の会話、agy の会話は gemini とする。根拠: `agy models` の一覧と、agy の会話・子の記録の model の id は、どれも `gemini-` か `claude-` で始まり、記録の 90 件の子は、どれも親と同じ提供元だった (2026-12-08 の確認)
- 系統を読み取れない id (§12) は、ラベルに id を表示し、色は中立にする。ラベルに表示する文字数の上限は、系統の表の表示名の最長の文字数 (6) とし、超える id は末尾を `…` で切る。ラベルの幅の計算もこの上限を使う
- ラベルの title と名前のリンクの title に、完全な model の名前と effort (`hydrogen / high`) を出す。リンクの title は `{name} ({model} / {effort})`。子の無い行のラベルの上は名前のリンクの当たりが覆う (行のどこを押しても遷移する) ため、ラベルの title はリンクの title で補う
- 名前の文字の大きさは、確定したモックの値 0.875rem とする (エージェントツリーの中のみ)
- inactive で終了していない行 (30 分以上の idle・時刻の無い idle) のラベルは tier の色のままで、枠線のみを薄くする
- 根の main の行も他の行と同じ規則にする: セッションが終了していれば (webui が peers と Claude Code の agents の行の両方を受け取り、どちらにもセッションが居ない場合。どちらかが未着の間は終了としない。Status タブの終了の判定と同じ) 終了した行 (灰色)、応答中なら動いている行、それ以外は idle として §5 の 30 分の規則に掛け、inactive の見た目にする。main は inactive でも常に表示する (§10)
- カウンターが数える子孫は agent の形の行 (§9 の数と同じ単位) で、workflow の run と phase の行は数えない。active と inactive がどちらも 0 の行 (子が run の行のみで member の無い行など) はカウンターを表示せず、ラベルの右にカウンターの分の余白も取らない (子の無い行のラベルと同じ間隔にする)。カウンターを表示する行の右の余白は、表示する文字列 (`+` を含む) の文字数で決める。ラベルが開閉の button であることと、閉じた時の重なりの影はカウンターの表示によらない。表示の規則は `agent-tree-rows.ts` の `counterView` の 1 か所に置く
- 分からない state の行は、終了した行 (灰色・打ち消し線) にしない (§5 の inactive には入る)。並びでは inactive で終了していない行の段に置く (§4)
- 終了した行で model が分からない場合は、ラベルの `?` にも打ち消し線を付ける。行の名前の打ち消し線は、hover と選択中の行のリンクの下線と重ねて表示する
- 系統を読み取れない id と `?` は、tier の後ろで同じ順位として effort を比べ、その後に §4 の表の 12・13 の順で比べる

## 影響を受ける既存の記述

次の記述を、この DR の決定に合わせて修正した。

- [DR-0020](./DR-0020-session-status-tab.md) の「Addendum 2026-11-06: agent tree パネルの行」: この DR への参照に置き換えた
- [DR-0025](./DR-0025-workflow-drilldown.md) §2・§3・§6: run の `parent_agent_id` と、エージェントと workflow の表示 (追加の決定 1)
- [DR-0054](./DR-0054-timeline-day-bands.md) §4 の「本体が待っている agent の数」: 区画を使わない説明にした (数え方の条件は §19 のとおり変えない)
- [DR-0066](./DR-0066-agy-conversation-tool.md) §3・§4・§8・§12・§13: §7 と §17 のとおり。§12 の範囲の確認は追加の決定 2
- [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §1・§13 と Consequences: 範囲の確認は保持している木を参照する (追加の決定 2)

## Consequences

- 行の形が 1 つになり、最上段の行と配下の行の作り分け (`underModelHeading`) と、区画の開閉の状態が無くなる
- agy の会話と workflow の run が agent と同じ木に入り、agy の節と Workflows の節は無くなる
- agy の子孫を木に出すために、daemon が `brain/<親の id>/.system_generated/subagents/` と子の transcript を読み、子孫の木を保持する。子は daemon の会話の記録を持たない。根の会話にプロセスが居る間は、根と子孫のディレクトリを監視する
- 系統の表 (§4) は model が出るたびに手で更新する
- agy の tool の `description` の追加で protocol の版 (`PROTOCOL_VERSION`) の minor を更新した (hooks の bundle が変わるため、DR-0002 §4)

## 関連

- [DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-06「agent tree のノードの名前・実際の model・effort」 — ノードの `name` / `running_model` / `effort` と 🤖 の吹き出しの `(model/effort)`
- [DR-0025](./DR-0025-workflow-drilldown.md) §2・§6 — `agent_tree` の作り、agent tree の入口と行の見出し
- [DR-0060](./DR-0060-btw-mode.md) — btw の fork を木に出さないこと
- [DR-0066](./DR-0066-agy-conversation-tool.md) §3・§4・§12・§13 — agy の tool の入力、会話の記録、webui での見え方、tool の説明
- [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) — エージェントの Timeline (agy の子孫の TL の URL)
- `packages/webui/src/client/components/AgentTreePanel.tsx`、`packages/webui/src/client/components/agent-tree-view.ts`、`packages/webui/src/client/session-status-view.ts` (`shortModel`)、`packages/protocol/src/agy.ts` (`agyModelView`)、`packages/daemon/src/session-status.ts` (`isBtwFork`)
