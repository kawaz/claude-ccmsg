# DR-0072: エージェントツリーを main を根とした 1 本の木にし、行を `{statusdot} [{model}/{effort}] {dur} {name}` の 1 つの形にする

- Status: Accepted (2026-12-07、kawaz) — ⬜ 未実装
- Date: 2026-12-08

「Decision」は kawaz 2026-12-07 の決定をそのまま書いたもの。「Decision の細部 (統括 2026-12-08)」は、kawaz の決定で決まっていなかった点を統括が決めたもの。[DR-0020](./DR-0020-session-status-tab.md) の「Addendum 2026-11-06: agent tree パネルの行」を置き換える。「確かめたこと」は起草の時に記録と実装を読んで確かめた事実で、決定ではない。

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

行はどれも `{statusdot} [{model}/{effort}] {dur} {name}` の 1 つの形にする。最上段と配下で形を変えない。agy の会話も同じ形で、同じ木に入れる (別の節にしない) (kawaz 2026-12-07)。

- `{model}` は系統の名前だけ (`opus`・`fable`・`carbon`・`sol` など) にする。提供元の接頭辞・版の番号・`[1m]` は出さない。agy 経由の claude (`claude-opus-5-5-high` 等) も `opus` (kawaz 2026-12-07「フルモデル名が出てるのがまず間違い、各社フルモデルではなく簡略表示に」)
- model が分からない間は `[?]`
- 名前の省略や折り返しには手を入れない (今の行の扱いのまま)
- Timeline の 🤖 の吹き出しの `(model/effort)` の綴り (`agentEngineLabel`) は今回変えない

### 3. main を根とした木

全体を main を根とした木にする。根の main の行も他の行と同じ形にする (kawaz 2026-12-07)。

### 4. 並び

各層の並びは、次の順で比べる (kawaz 2026-12-07)。

1. model の tier (下の表の順)
2. effort の高い順
3. inactive (§5) でないものが先
4. 最後に動いた時刻 (`last_activity_ms`) の新しい順 (今と同じ、daemon の並び)

model の順は、tier ごとに claude → gemini → codex:

| 順 | 系統 |
|---|---|
| 1 | mythos |
| 2 | fable |
| 3 | carbon |
| 4 | astra |
| 5 | opus |
| 6 | neon |
| 7 | sol |
| 8 | sonnet |
| 9 | hydrogen |
| 10 | luna |
| 11 | haiku |
| 12 | 系統を読み取れない id (id をそのまま出し、名前の順) |
| 13 | `[?]` |

新しい model が出るたびにこの表を更新する。

status は「inactive かどうか」の 2 値だけを並びに使う。失敗・停止などの違いは点の色で示す (今の色のまま) (kawaz 2026-12-07「inactiveかどうかの2値にまとめて良いです。雰囲気の違いはdotの色で分かるので十分」)。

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
- 数えるのは main 以外の木の全部の行 (agent、fork、agy の会話、agy の子孫)。N は inactive (§5) でない行の数、M は全部の行の数

### 10. 根の main の行

- 点はセッションの state
- model と effort は、状態行の ctx 行 (DR-0020 Addendum 2026-10-25) と同じ出どころ
- dur はセッションの最後の活動からの経過
- `{name}` は `main`
- main は inactive でも常に出す

### 11. effort が分からない時

- 行は `[opus]` のように model だけを出す
- 並びでは、同じ model の中で effort の分かるものの後に置く

### 12. 系統の読み取り方

- model の id を `-` で分けた語の中に、§4 の表の 11 系統の名前と同じ語があれば、その系統とする (`gemini-4-hydrogen-tiered-high` は `hydrogen`)
- 無ければ「系統を読み取れない id」で、id のまま出す (`gemini-3.8-flash` は `gemini-3.8-flash`)
- meta.json の `model` の `inherit` は model として扱わない

### 13. model の読み元

- 読み元の順は今のまま: ノードの `running_model`、無ければ meta.json の `model`
- fork の行で、自分の transcript に assistant 行がまだ無い間は、親の行の model と effort を出す。fork の model と effort は、親と全件で一致していた (「確かめたこと」)。親も分からなければ `[?]`

### 14. agy の会話の点と inactive

- 結果の無い依頼がある会話は、動いているもの
- プロセスだけが居る会話は idle として、§5 の 30 分の規則に掛ける。時刻は会話の記録の `last_at`
- プロセスの無い会話は inactive
- dur は `last_at` からの経過

### 15. agy の子

- `state` が `SUBAGENT_STATE_KILLED` の子は inactive
- `SUBAGENT_STATE_ALIVE` は生死を表さない (「確かめたこと」) ので、その子は idle として §5 の 30 分の規則に掛ける。時刻は子の transcript の最後の行の時刻
- 子が今動いているかの見分け方は未確認。実装の時に、動いている子の transcript を観測して決める
- 子の model と effort は、子の transcript の最後の `PLANNER_RESPONSE` の行の `model` から読む

### 16. agy の会話の木の位置

- subagent が始めた agy の会話は、始めた subagent の行の下に置く。どの subagent かは、依頼の記録の届け先の agent id で決める
- main が始めた会話は main の直下に置く

### 17. agy の名前の引数

- 引数の名前は `description` (Agent ツールと同じ名前)
- 新しい会話の run で必須。空は不可。長さの上限は設けない
- 続きの run では書けない (`model` 等と同じ扱い。DR-0066 §3 の「表に無い field を書いた呼び出しは断る」)
- status の返事に含める

§7 の DR-0066 で変える点に、次を足す:

- §3: 引数の名前は `description`。field の表の「run (続き)」には足さない (書けば断る)
- §8 の status の返事の表: `description` を返す

### 18. チェックボックスの状態

`[ ] inactive を表示` の状態は覚えない。開くたびに off から始まる。

### 19. 本体が待っている agent の数

[DR-0054](./DR-0054-timeline-day-bands.md) §4 の「本体が待っている agent の数」の数え方は変えない。

## 影響を受ける既存の記述

- [DR-0020](./DR-0020-session-status-tab.md) の「Addendum 2026-11-06: agent tree パネルの行」: この DR への参照に置き換えた
- [DR-0025](./DR-0025-workflow-drilldown.md) §6 の「Agents の行と state ごとの区画は DR-0020 Addendum 2026-11-06」: 置き換えた Addendum を指している
- [DR-0054](./DR-0054-timeline-day-bands.md) §4 の「本体が待っている agent の数」: 数え方を、置き換えた Addendum の `active` の区画で説明している (数え方の条件そのものは同じ箇条に書いてあり、§19 のとおり変えない)
- [DR-0066](./DR-0066-agy-conversation-tool.md) §3・§4・§8・§12・§13: §7 と §17 のとおり

## Consequences

- 行の形が 1 つになり、最上段の行と配下の行の作り分け (`underModelHeading`) と、区画の開閉の状態が無くなる
- agy の会話が Agents と同じ木に入り、agy の節は無くなる
- agy の子孫を木に出すために、daemon が `brain/<親の id>/.system_generated/subagents/` と子の transcript を読むことになる。子は daemon の会話の記録を持たない
- 系統の表 (§4) は model が出るたびに手で更新する

## 未決

- Workflows の節 (run → phase → member) を main を根とした木に入れるか、別の節のまま残すか (kawaz の裁定待ち)

## 関連

- [DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-06「agent tree のノードの名前・実際の model・effort」 — ノードの `name` / `running_model` / `effort` と 🤖 の吹き出しの `(model/effort)`
- [DR-0025](./DR-0025-workflow-drilldown.md) §2・§6 — `agent_tree` の作り、agent tree の入口と行の見出し
- [DR-0060](./DR-0060-btw-mode.md) — btw の fork を木に出さないこと
- [DR-0066](./DR-0066-agy-conversation-tool.md) §3・§4・§12・§13 — agy の tool の入力、会話の記録、webui での見え方、tool の説明
- [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) — エージェントの Timeline (agy の子孫の TL の URL)
- `packages/webui/src/client/components/AgentTreePanel.tsx`、`packages/webui/src/client/components/agent-tree-view.ts`、`packages/webui/src/client/session-status-view.ts` (`shortModel`)、`packages/protocol/src/agy.ts` (`agyModelView`)、`packages/daemon/src/session-status.ts` (`isBtwFork`)
