# hooks module に届く subagent の開始と終了のイベント (`classic.SubagentStart` / `classic.SubagentStop` / `agent.*` / `turn.*`)

- Date: 2026-12-09
- 対象: Claude Code 2.1.337 の実装 (静的読解)、2.1.334〜2.1.339 のイベントの見本 (実データ)。2.1.339 以降の実行ファイルは JS が bytecode 化されており読めないため、静的読解は 2.1.337 のみ
- 動機: [issue 2026-12-08-nested-subagent-stopped-by-mtime](../issue/archive/2026-12-08-nested-subagent-stopped-by-mtime.md) の「方針の変更」(kawaz「実装に着手する前にイベントの確認からやれ」)。深さ 1 以上の agent の終了を、transcript / meta.json の記録ではなく hooks module に届くイベントで取れるかを、ケースごとに確かめる
- 方法:
  - 静的: `~/.local/share/claude/versions/2.1.337` (Mach-O) の埋め込み JS (オフセット約 323M〜400M) を切り出し、`SubagentStart` / `SubagentStop` の hook input を組み立てる関数、その呼び出し元、`agent.report` / `turn.complete` の発火箇所を辿った。minified の識別子は chunk ごとに再利用されるため、`import{...}from"/$bunfs/root/chunk-*.js"` で同じ chunk の名前かを確認した
  - 実データ (読み取りのみ): daemon の state dir の `sessions/<sid>.event-samples/` (35 セッション分) から agent に関わる種別 (`classic.SubagentStart`・`classic.SubagentStop`・`agent.spawn`・`agent.report`・`turn.start`・`turn.complete` (`agentId` 付き)・`classic.*ToolUse_TaskStop`) の 1071 行を集め、`agent_id` ごとに `received_at` で並べた。各 agent を、セッションの `subagents/agent-<id>.meta.json` (深さ = `parentAgentId` の有無、fork、teammate) と、親の transcript の `Agent` の `tool_result` (`toolUseResult.status`)、セッション自身の transcript の `queue-operation` (`enqueue`) の `<task-notification>` と突き合わせた
  - 見本は種別ごとに最新 10 件 (1 時間ごとに書き出し) のため、見本に無いことは「発火しない」の根拠にならない。発火しないと判断したものは、同じ種別の見本が前後の時刻に 10 件未満で残っていて、押し出されたとは考えられない場合に限った
  - 先行の findings ([2026-11-23-btw-via-agent-fork](./2026-11-23-btw-via-agent-fork.md)、[2026-11-26-idle-notification-events](./2026-11-26-idle-notification-events.md)、[2026-10-18-subagents-teammate-vs-subagent](./2026-10-18-subagents-teammate-vs-subagent.md)) の実測も根拠に含めた
  - 実際にセッションを起こす実験は行っていない (末尾に計画)

## 判明した事実

### イベントの発火点 (静的、2.1.337)

- agent を走らせる関数 (以下 runAgent、chunk-jaz2an95 の `sj`) は 1 つで、Agent tool の同期・background、fork、Skill の fork、workflow の member、in-process teammate がこれを通る (呼び出し元は下記の表。resume も見本から通ると判断)。`SubagentStart` はこの関数の冒頭で 1 回だけ発火する (`hook_event_name:"SubagentStart",agent_id:o,agent_type:s`)。呼び出し側で発火を止める条件は agentContext が `delegatedObservation: true` の場合 (artifact のコメントの分析など engine 内部の観測用) のみ
- `SubagentStop` は Stop hook の subagent 版で、runAgent の中の query loop の **turn の終わり** に発火する (`z=h?"SubagentStop":"Stop"`)。model が tool を呼ばずに turn を終えた時、tool の結果で turn が終わった時 (`SubagentHandback` など)、Stop hook が block して再開した後の turn の終わり (`stop_hook_active: true`) のそれぞれで発火するため、1 回の run で複数回発火しうる
- runAgent の `finally` には、その run で `SubagentStop` が一度も起きなかった場合 (中断・エラー) に `SubagentStop` を発火する後始末がある (`[runAgent] SubagentStop on interrupted query failed` のログ文言。2.1.332〜2.1.340 のすべての実行ファイルに存在)。ただし module の function hook への dispatch は `signal` が無い時に agent の `abortController.signal` を使う (`h=e.signal??e.toolUseContext?.abortController.signal`) ため、kill された agent ではこの時点で abort 済みの signal で dispatch される
- `turn.start` / `turn.complete` (`agentId` 付き) は runAgent の 1 回の run につき 1 組で、`turn.complete` は同じ `finally` で必ず発火する (`isAborted` = signal が abort 済み、または `SubagentStop` が起きずエラーも無い場合)。dispatch に agent の signal を使わない
- `agent.report` は background の実行管理 (`rLe`) が run の結果を親へ渡す直前に発火する (`status` は `completed` / `failed` / `stopped`。kill は `stopped` に読み替え)。`SubagentHandback` tool の呼び出しの中でも `completed` で発火する。teammate の runner と workflow の `agent()` は `rLe` を通らないため発火しない。`rLe` を通っても observer の agent (`isObserver`) は除外される
- `SubagentStart` の input は `agent_id`・`agent_type` (と共通の `session_id`・`transcript_path`・`cwd`・`prompt_id`) のみで、**`agent_transcript_path` は持たない** (schema と見本 175 件の両方。issue の「方針の変更」節の「どちらも `agent_transcript_path` を持つ」は誤り)。`SubagentStop` は `agent_transcript_path`・`stop_hook_active`・`last_assistant_message?`・`background_tasks`・`effort` を持つ。**どちらも終了の状態 (完了・kill・失敗) と親の agent id を持たない**
- `SubagentStop` の `background_tasks` の自分自身の行は、見本の全件で `status: "running"` (終了の処理の前に発火するため)
- Claude Code 2.1.337 の built-in の `web-fetch` agent は `managedHooksOnly` で hook が走る (`SubagentStart` / `SubagentStop` とも)。plugin の module に届くかは未確認

### ケースごとの発火 (表)

根拠の列: 静 = 静的読解 (2.1.337)、実 = 本調査の見本、先 = 先行の findings の実測。

| ケース | `SubagentStart` | `SubagentStop` | `turn.complete` (`agentId`) | `agent.report` | 根拠 |
|---|---|---|---|---|---|
| Agent tool、background、深さ 0 | 発火 (140/142) | 発火 (134/142) | 発火 (43 件で観測) | 発火 `completed` (138/142) | 静・実 |
| Agent tool、background、深さ 1 以上 | 発火 (2/2) | 発火 (2/2) | 未観測 (見本の押し出し) | 発火 `completed`、`parentAgentId` 付き (2/2) | 静・実 |
| Agent tool、同期 (深さ 0・1 以上) | 発火 | 発火 | 発火 | 発火 | 静のみ (見本の全 agent が `async_launched` または Skill で、同期の Agent tool は 0 件) |
| Skill の fork (Skill が subagent で走る形)、深さ 1 | 発火 (3/3) | 発火 (3/3) | 発火 (1/3 で観測) | 発火 `completed`、`parentAgentId` 付き (3/3) | 静・実 |
| fork (Agent tool の `subagent_type: "fork"`) | 発火 (`agent_type: "fork"`) | 発火 | 発火 | 発火 | 静・先 (plugin の `$.agent.spawn` の fork で実測。Agent tool の fork は見本に 0 件) |
| plugin の `$.agent.spawn` の fork (btw) | 発火 (1/1) | 発火 (1/1) | 発火 | 発火 (module の fork-ask が `next` を呼ばずに consume するため、見本の hook には届かない) | 実・先 |
| kill (TaskStop) された background agent | 発火 | **届かず** (4/4、2.1.334) | 発火 `reason: "aborted"` (先、2.1.330 の fork 1 件) | 発火 `stopped` (4/4) | 実・先。静的には後始末の `SubagentStop` があるが、abort 済みの signal で module へ dispatch される |
| ユーザの中断 (Esc) で止まった同期 agent | 発火 | 未確認 | 未確認 (静的には `isAborted: true` で発火) | 未確認 | 静のみ |
| エラー終了 (API エラー、stall の watchdog) | 発火 | 未確認 (静的には後始末で発火、signal は abort されない場合がある) | 未確認 (静的には発火) | 静的には `failed` | 静のみ |
| workflow の member | 発火 | 発火 | 発火 | 発火しない | 静 (見本のあるセッションに workflow は 0 件)。reference の `claude-mods/events` も「workflow の `agent()` では発火しない」 |
| in-process teammate | prompt ごとに発火 (runner が prompt ごとに runAgent を呼ぶ) | turn ごとに発火 (`TeammateIdle` と同時) | turn ごとに発火 | 発火しない | 静・先 (2.1.332 の 18/18)。見本の teammate 4 件は見本の期間外 |
| split pane の teammate (別プロセス) | leader には届かない | 届かない | 届かない (先 0/4) | 届かない | 先 |
| 完了後に SendMessage で再開した agent | 再度発火 (同じ `agent_id`)。直前に `agent.spawn` が `resume: { agentId }` 付きで発火 | 再開の回の終わりに再度発火 | 再開の回ごとに発火 | 再開の回ごとに発火 | 実 (`agent.spawn` の resume 36 件、うち 35 件で 3〜15 ms 後に `SubagentStart`) |
| engine 内部の agent (compaction の要約と見られるもの) | 見本に無い | **発火する** (`agent_type: ""`、transcript と meta.json が無い) | 未確認 | 発火しない | 実 (1 件)・先 (2026-10-18 に 1 件) |

### 順序 (実データ、2.1.334〜2.1.339)

- background の agent が `SubagentHandback` で報告した場合 (148 件): `agent.report` (`completed`) → `SubagentStop` (中央値 42 ms 後、最大 220 ms) → `turn.complete` (中央値 3 ms 後) → セッション自身の transcript の `<task-notification>` の `enqueue` (`SubagentStop` から中央値 7 ms、最大 17 ms。104 件)
- handback を使わない agent (Skill の fork、handback を呼ばずに終わった agent。8 件): `SubagentStop` → `turn.complete` → `agent.report` → `<task-notification>`。`agent.report` から通知までは、auto mode の hand-off の review を挟むと最大 5.9 秒かかる
- `SubagentStop` が `<task-notification>` より後だった例は 1 件 (1.3 秒差)
- Stop hook が turn の終わりを block した例 (1 件): `SubagentStop` (`stop_hook_active: false`) → 16 秒後に `agent.report` → `SubagentStop` (`stop_hook_active: true`) → `turn.complete`
- kill (TaskStop、4 件): `SubagentStart` → 6〜12 秒後に `agent.report` (`stopped`) → 1〜5 ms 後に `<task-notification>` (`<status>killed</status>`)。`SubagentStop` は届いていない (同じセッションの `SubagentStop` の見本は 7 件で、kill の前日の 1 件と kill の 3 分後以降の 6 件が残っており、kill の時刻の 4 件が押し出されたとは考えられない)

## 実用的な示唆 / ベストプラクティス

- **終了の判定に `SubagentStop` を単独で使えない**: 1 回の run で複数回発火する (Stop hook の block)、kill では module に届かない、終了の状態を持たない、teammate では turn ごと (idle) に発火する、engine 内部の agent の分も来る。「`SubagentStop` = 終了」と置くと、kill された agent は動作中のまま残る
- **run の終わりの合図として一番広いのは `turn.complete` (`agentId` 付き)**: runAgent の `finally` で必ず発火し、dispatch に agent の signal を使わないため kill でも届く (2.1.330 の fork で `reason: "aborted"` を実測)。`isAborted` と `reason` で中断を区別できる。ただし teammate では turn ごと、再開した agent では再開の回ごとに発火するので、「run が終わった」であって「agent が二度と動かない」ではない (再開すれば `turn.start` / `SubagentStart` が再び来る)
- **終了の状態 (`completed` / `failed` / `stopped`) は `agent.report` が持つ**: Agent tool (同期・background・深さを問わず)、fork、Skill の fork で発火し、`parentAgentId` も持つ。workflow の member と teammate では発火しない。handback する agent では agent がまだ走っている間 (turn の終わりの前) に発火するので、`agent.report` を受けた時点で「終了」とはせず、続く `turn.complete` を待つ
- **組み立ての候補 (イベントを主にする場合)**: 開始 = `SubagentStart` (または `turn.start`)、run の終わり = `turn.complete` (`isAborted` を見る)、終了の状態 = 直近の `agent.report` の `status` (無い種類は `completed` / `aborted` を `turn.complete` から)、再開 = 次の `SubagentStart`。teammate は run の終わりを「idle」と扱い、終了は別の手段が要る (下記の穴)
- 既に module は `agentId` 付きの `turn.start` / `turn.complete` から走行中の subagent の一覧 (`facts.subagents`) を作って daemon へ送っている (`hooks/subagents.ts`、DR-0039)。エージェントツリーの state にこれを使う経路は既にある (btw の fork を除いている点は要確認)
- **イベントで取れない状況 (記録またはその他の手段が要る)**:
  - daemon が動いていない間、module の pipe が繋がっていない間のイベント (module は送れなかった要求を再送しない。DR-0071 Q6)
  - module が無いセッション、composer の無いセッション (pipe を開かない。DR-0071 §7)、Claude Code 2.1.336 より前 (`$.process.open` が無い)
  - module の読み込み (hot reload を含む) より前に始まった agent の `SubagentStart` / `turn.start` (`$.agent.list()` で走行中の一覧は取り直せるが、workflow の agent は含まれず、終わった agent は数秒〜数十秒で消える)
  - Claude Code のプロセスが agent の動作中に終了した場合 (`finally` が走らず、どのイベントも来ない。issue の「記録なし」5 件に相当)
  - daemon の起動前に終わった過去の agent (イベントは残らないため、木に表示する state は記録から読むしかない)
  - split pane の teammate (leader のプロセスには来ない)、in-process teammate の終了 (shutdown) の合図 (未確認)
  - `delegatedObservation` の agent (hook が走らない)、built-in の `web-fetch` agent (managed の hook のみ。module に届くか未確認)
- 以上から、イベントを主にしても、daemon の起動前・接続断・module 無しの分を埋める記録による判定 (issue の選択肢 1) は残る。イベントは「動作中か」「run がいつ終わったか」の即時性を上げる層として重ねる形になる

## 検証の詳細

### 静的読解の抜粋 (2.1.337)

| 箇所 | 抜粋 (要約を含む) |
|---|---|
| `SubagentStart` の組み立て | `async function*ysi(e,o,s,...){let U={...c_(e.session,eb()),hook_event_name:"SubagentStart",agent_id:o,agent_type:s};yield*ZF({...})}` |
| `SubagentStart` の呼び出し (runAgent の冒頭、1 箇所のみ) | `Z=Oa(E)?[]:ysi(y,N,e.agentType,lt.signal,void 0,y.sessionHooksRegistry,E,{managedHooksOnly:Yv(e)})`。`Oa` は `agentType==="subagent"&&delegatedObservation===!0`、`Yv` は built-in の `web-fetch` |
| Stop / `SubagentStop` の組み立て (`VZe`) | `let z=h?"SubagentStop":"Stop";if(Oa(y.agentContext)\|\|y.options.settingsHooksOff===!0)return;if(querySource==="resume_cache_warm"\|\|querySource==="comparison_fork")return;` の後、`{hook_event_name:"SubagentStop",stop_hook_active:g,agent_id:h,agent_transcript_path:...,agent_type:...,last_assistant_message:le,background_tasks,session_crons}` |
| `VZe` の呼び出し元 | query loop の turn の終わり (`"blockable_turn_end"`)、tool の結果・MCP・loop tick で終わった turn (`"loop_tick"`、block は破棄)、turn の終わりの反応 (`"turn_end_reactions"`、session の function hook のみ)、runAgent の `finally` の後始末 |
| runAgent の後始末 | `{name:"SubagentStop",run:async()=>{if(No)return;try{for await(let L of VZe(void 0,void 0,5000,!1,N,Ce,void 0,e.agentType));}catch(L){t(\`[runAgent] SubagentStop on interrupted query failed: ${L}\`)}}}`。`No` は stream に `SubagentStop` の attachment / progress が出たら true |
| module への classic の dispatch | `async function*I4i(e,o){...h=e.signal??e.toolUseContext?.abortController.signal ... Pdr({event:o.hook_event_name, ..., signal:h, ...})` |
| `turn.complete` (agent) | runAgent の `finally` の `je.ended({isAborted:lt.signal.aborted\|\|!No&&En===void 0,hasFailed:En!==void 0,...})` と、`Symbol.dispose` の `ie({isAborted:s.aborted,hasFailed:!s.aborted})`。発火は `cse().turn.complete({...,isAborted:y,turnId:s,agentId:o})` で signal を渡さない |
| `agent.report` | `rLe` の `Ke.asked(status)` → `ds({agentId,parentAgentId,copiedTo?,subagentType,status})`。kill は `Ke.asked(X.status==="killed"?"stopped":X.status)`。`In(be)&&be.isObserver?void 0:...` で observer は除外 |
| runAgent の呼び出し元 | `rLe` 経由: background の Agent tool、同期の Agent tool (background へ移れる形)、`kind==="observer-activity"` の分岐を持つ起動、Skill の fork (同期・非同期)、`forkOfMainConversation` の起動 (別 chunk)、用途を特定していない別 chunk の起動 1 箇所。直接: workflow の `agent()` (`workflowRunId` 付き)、in-process teammate の runner (`while(!L.signal.aborted&&!Ae){... for await(let o of sj({...}))}`)、`spawnedByForkedSkill` の別経路、`skill_invoke` の経路。resume がどの経路を通るかは特定していない (見本では再開でも `SubagentStart` が来るので runAgent を通る) |
| `agent.spawn` の種類 | `Ao(e)`: `resume` があれば `resume`、`workflow` があれば `workflow`、`isTeammate` なら `teammate`、`fork && tool_use_id===""` なら `fork`。pinned key に `parentAgentId` がある |

### 見本の集計

| 分類 (meta.json と親の `tool_result` から) | agent 数 | `SubagentStart` | `SubagentStop` | `agent.report` | `turn.complete` |
|---|---|---|---|---|---|
| 深さ 0、Agent tool、background (`async_launched`) | 142 | 140 | 134 | 138 | 43 |
| 深さ 1 以上、Agent tool、background | 2 | 2 | 2 | 2 | 0 |
| 深さ 1 以上、Skill の fork (`toolUseId` なし、`name` が skill 名) | 3 | 3 | 3 | 3 | 1 |
| 深さ 0、plugin の fork (btw、`pluginSteered`) | 1 | 1 | 1 | 0 (consume) | 0 |
| meta.json も transcript も無い (`agent_type: ""`、`last_assistant_message` が `<analysis>` で始まり、compaction の要約と見られる) | 1 | 0 | 1 | 0 | 0 |

- 列の値は「見本に 1 件以上ある agent の数」。見本の押し出しがあるため、欠けている分は発火しなかったことを示さない (kill の 4 件だけは上記の理由で届かなかったと判断した)
- イベントのバージョン別の行数: 2.1.334 149、2.1.335 53、2.1.336 101、2.1.337 253、2.1.339 107
- 見本のあるセッションには、同期の Agent tool の agent、Agent tool の fork、workflow の member、見本の期間内に動いた teammate は無かった (いずれも静的読解と先行の findings のみ)

## 実験計画 (未実施)

1 と 2 で決着しないケースを確かめる。実験は統括が kawaz に許可を取ってから行う。

### 環境

- 先行の findings (2026-11-26) と同じ形: 隔離 config dir、空の git repo、`env -i` で `ANTHROPIC_BASE_URL` をローカルのモック Messages API に向ける (モデルの応答をシナリオで決めるので認証付きセッションが不要で、kill のタイミングを再現できる)。モックで足りない形 (実 model の handback の挙動など) だけ、`.claude/skills/verify/SKILL.md` の手順の試験用セッション (`--name "🤖ccmsg-verify-subagent-events"`) で行う
- 観測用 mod: `on('*')` で全イベントを JSONL に記録 (`classic.SubagentStart` / `classic.SubagentStop` / `classic.TeammateIdle` / `agent.spawn` / `agent.report` / `turn.start` / `turn.complete` は `e` 全体と `next` の結果、受信時刻)。加えて `--debug-file` で `[runAgent]` / `[stop-hooks]` / `[AsyncAgent` のログを取る
- 対象バージョン: 2.1.340 (現行。静的に読めないため実測で 2.1.337 の読解との差を確かめる)

### ケースと判定の観点

| # | 起こすこと | 見るもの |
|---|---|---|
| 1 | background の agent が長い Bash (`sleep 60`) の途中で、main から TaskStop | `SubagentStop` が module に来るか。`turn.complete` の `isAborted` / `reason`、`agent.report` の `status`。debug log の後始末の `SubagentStop` の実行の有無 |
| 2 | 1 を深さ 1 (subagent が起動した background の agent を親の subagent が TaskStop) | 1 と同じ。親の kill で子が巻き込まれる場合 (親を TaskStop) も |
| 3 | 同期の agent の実行中に main の turn を Esc で中断 | 同上 |
| 4 | モックが subagent の request に 500 / overloaded を返し続ける (エラー終了) | `SubagentStop` の有無、`turn.complete` の `reason`、`agent.report` の `failed` |
| 5 | 同期の Agent tool (深さ 0 と 1)、handback ありと無し | 発火の有無と順序 (`agent.report` と `SubagentStop` の前後) |
| 6 | Agent tool の `subagent_type: "fork"` (深さ 0 と 1) | 発火の有無、`agent_type`、親の決定に使える情報 |
| 7 | Workflow tool で `agent()` を 2 つ | `SubagentStart` / `SubagentStop` / `turn.*` の `agent_id` と transcript の位置、`agent.report` が来ないこと |
| 8 | in-process teammate に 2 回仕事を渡し、shutdown させる | prompt ごとの `SubagentStart`、turn ごとの `SubagentStop` / `TeammateIdle`、shutdown の時に来るイベント |
| 9 | 完了した agent へ SendMessage で再開、動作中の agent へ SendMessage | 再開で `agent.spawn` (`resume`) と `SubagentStart` が再び来るか、動作中への SendMessage では来ないか |
| 10 | agent の動作中に Claude Code のプロセスを終了 (`/exit`、SIGTERM)、module の hot reload | 来ないイベントの確認 (終了時の `session.end` の前後)、reload 後の `$.agent.list()` |
| 11 | built-in の `web-fetch` agent が動く操作 | `managedHooksOnly` で plugin の module に `SubagentStart` / `SubagentStop` が来るか |

判定: 各ケースで「開始の合図」「run の終わりの合図」「終了の状態」がそれぞれどのイベントで取れるかを表にし、取れないものを記録による判定 (issue の選択肢 1) で埋める範囲として確定する。
