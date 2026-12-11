---
title: "深さ 1 以上の subagent は、transcript の更新が 2 分無いと stopped (終了) と判定され、エージェントツリーで灰色に表示される"
status: resolved
category: bug
created: 2026-12-08
close_reason: ["dr/DR-0025:implemented", "dr/DR-0072:implemented"]
---

# 深さ 1 以上の subagent は、transcript の更新が 2 分無いと stopped (終了) と判定され、エージェントツリーで灰色に表示される

## 現象

daemon の `packages/daemon/src/session-status.ts` (`readAgentTree` の state の決定) は、親を持つ subagent (深さ 1 以上) の state を、transcript のファイルの更新時刻のみで決める。更新から `AGENT_LIVE_MTIME_WINDOW_MS` (2 分) 以内なら `active`、それ以外は `stopped` とする。

そのため、時間のかかる tool (テストの実行、ビルド、長い Bash など) を実行中の孫の agent は、2 分後に `stopped` になる。エージェントツリーの行のデザインの変更 ([issue](archive/2026-12-08-agent-tree-row-redesign.md)) で、終了した行はラベルを灰色にするため、点の色のみで示していた時より誤りが目立つ。

深さ 0 の subagent は、fold の背景タスクの状態か、記録が無い場合は `unknown` (灰色にしない) になる。

## 確認できている事実

- 上記の判定はコードの読解による (エージェントツリーの行のデザインの変更のレビューで判明)
- 動作中の agent の transcript は 2 分以上更新されないことがある: 調査の時点で動作中の深さ 0 の agent 4 件 (Claude Code 2.1.339) は、最後の行が tool_use または API の要求のまま 3.6 分から 6.4 分更新が無く、終了の記録 (下記) も無かった。4 件とも後に transcript の更新を再開し、うち 2 件はその後に meta.json へ `finished: true` を記録した。深さ 1 以上で動作中のものは観測していない

## 調査の結果 (2026-12-08)

Claude Code の transcript の実データを読み取りのみで調査した。対象は 2 つの設定ディレクトリの 113 セッション (41 プロジェクト、agent の transcript の更新は 2026-06 から 2026-12、Claude Code は 2.1.172 から 2.1.337) にある深さ 1 以上の subagent 641 件。深さ 1 以上は、meta.json の `toolUseId` の `Agent` の tool_use が、セッション自身の transcript に無く、別の subagent の transcript にあるものとした (自分自身の transcript は親の候補から除く。下記の fork を参照)。

### 終了の記録の形 (641 件)

| 種類 | 件数 | 親の transcript の `Agent` の `tool_result` | セッション自身の transcript の `queue-operation` (`enqueue`) の `<task-notification>` | meta.json の `finished: true` |
|---|---|---|---|---|
| 同期、`toolUseResult.status` が `completed` | 473 | あり | 72 件にあり (完了の後に再開した回の終了。下記) | 2.1.301 以降の 12 件にあり |
| 同期、`toolUseResult` が無い (本文のみ) | 48 | あり | なし | なし (すべて 2.1.300 以前) |
| 同期、`is_error` (`toolUseResult` は文字列。API のエラー、ユーザによる中断・拒否) | 15 | あり | なし | なし (すべて 2.1.300 以前) |
| 非同期、`toolUseResult.status` が `async_launched` | 96 | 起動の結果のみ | 96 件すべてにあり (`completed`) | 2.1.301 以降の 62 件すべてにあり |
| 非同期、`toolUseResult` が無く本文が起動の通知 | 4 | 起動の結果のみ | 4 件すべてにあり | なし (すべて 2.1.300 以前) |
| 記録なし | 5 | なし | なし | なし |

- 「セッション自身の transcript」の列の 2 件 (同期の `completed` と `is_error` の各 1 件) は、セッション自身の transcript のファイルが無いため確認していない
- `<task-notification>` の `<task-id>` は agent id (meta.json のファイル名の id) と一致する。`<status>` は `completed`・`failed`・`killed`・`stopped`
- 記録なしの 5 件は、親 (深さ 0) もセッション自身の transcript に終了の記録が無く、親の transcript の最後の行が tool_use の途中 (4 件) またはその結果 (1 件) で終わっている。セッション自体が途中で終了したものと解釈できる
- 非同期の子の通知は、親の subagent の transcript にも `attachment` (`queued_command`、`commandMode: "task-notification"`) または `user` (`isMeta`、`origin.kind: "task-notification"`) の行で記録される (100 件のうち 84 件。残る 16 件は親の transcript に通知の行が無い)
- 完了の後の再開: 同期の 473 件のうち 72 件は、親の `tool_result` の後に子の transcript へ新しい入力の行 (`Another Claude session sent a message:` で始まる user の行など) が追記され、動作を再開している。再開した回の終了は、72 件すべてでセッション自身の transcript の `<task-notification>` に記録される
- 記録の時刻: 同期の `tool_result` は子の最後の行から中央値 2.1 秒、最大 33 秒 (再開の無い 464 件)。非同期の最初の `<task-notification>` は最大 5 秒 (通知の後に再開したものを除く)
- 子の transcript の末尾は終了を示さない: 終了の記録がある 636 件のうち 173 件は、最後の行が `stop_reason` が `end_turn` の assistant の行ではない (`stop_reason` が null の assistant 84 件、`tool_result` の user 67 件、`stop_sequence` 15 件、文字列の user 7 件)。DR-0025 の Alternatives の判断 (末尾の完了行で判定しない) と一致する

### meta.json の `finished`

Claude Code 2.1.301 以降は、agent の終了時に meta.json へ `finished: true` を記録する (agent の transcript の最後の行の `version` で分類。2.1.300 以前は 0 件。2.1.301 以降の agent は、workflow の member と teammate を除く 1043 件のうち 1008 件にあり、深さ 0 と深さ 1 以上、同期と非同期、fork のいずれにもある)。`finished: true` のある meta.json の更新時刻は、transcript の更新時刻との差が中央値 -0.1 秒、最大 4.9 秒。

- 2.1.301 以降で `finished` が無い 35 件: 動作中 4 件 (上記)、`<task-notification>` の `<status>` が `killed` のもの 21 件、`completed` の通知があるもの 2 件、記録が何も無いもの 8 件 (深さ 0 の 7 件はセッション自身の transcript に `Agent` の結果または通知が無く、深さ 1 以上の 1 件は最後の行が API の要求)
- 深さ 1 以上の 641 件のうち 2.1.301 以降の 75 件は、記録なしの 1 件を除く 74 件に `finished: true` がある
- `killed` の agent には `finished` が記録されないため、`finished` のみでは終了を網羅しない

### daemon が読んでいる情報との関係

- meta.json: `readAgentTree` は毎回の snapshot で読み (更新時刻でメモ化)、`finished` を読む欄を持たない (`AgentMeta` の schema に無い)
- セッション自身の transcript: `readAgentToolUseIds` が追記分のみを読み、`Agent` の tool_use id と `Workflow` の run id を収集する。同じ走査で `queue-operation` の `<task-notification>` を収集できる。fold の `foldNotification` も同じ行を読むが、`state.background` に無い task id (深さ 1 以上の agent) は破棄する
- 親の transcript: `readAgentToolUseIds` が subagents 直下の全 transcript を追記分のみ読む。同じ走査で `Agent` の `tool_result` を収集できる
- `findParent` は fork を自分自身の子として扱う場合がある: fork の transcript は親の会話の複製を持ち、自分を起動した `Agent` の tool_use も含む。subagent が起動した fork (plugin の btw を除く) 30 件 (8 セッション) のすべてで、自分の transcript に起動の tool_use があり、うち 4 件は 3 つ以上の transcript にある。この 8 セッションを `readAgentTree` で読むと、30 件のうち 18 件が木に現れない (自分を親とするため根から到達できない)。fork の複製には起動の `tool_result` (`toolUseResult` が無く、本文が fork の開始の通知) も含まれるため、親の transcript の記録を終了の判定に使用する場合は、先に親の決定を修正する必要がある

## 結論

深さ 1 以上の終了は、mtime 以外の記録で判定できる (641 件のうち記録なしは 5 件で、いずれもセッション自体が途中で終了したもの)。ただし、深さ 1 以上の state は DR-0025 §2 が「transcript の mtime が 2 分以内なら `active`、それより古ければ `stopped`」と決定しており、Consequences もこの限界を記載している。また、Alternatives の「`queue-operation` の `task-notification` で判定する」の不採用の理由 (セッション自身の transcript に載るのは直下の子のみ) は、上記の観測 (深さ 1 以上の非同期の 100 件と再開の 72 件のすべてが記録される) と矛盾する。いずれの修正も DR の決定の変更になるため、実装せず裁定を待つ。

選択肢:

1. 推し: 記録による判定。深さ 1 以上は、transcript の mtime が 2 分以内なら `active`、それ以外は終了の記録があればその状態 (`<task-notification>` は最新の `<status>` の値、通知が無く meta.json に `finished: true` がある場合は `completed`。`finished: true` と `failed` の通知が両方あるものが 3 件あるため、通知を優先する)、記録が無ければ `unknown` とする。記録は meta.json の `finished` とセッション自身の transcript の `<task-notification>` の 2 つとし、どちらも daemon が既に読むファイルの、既存の走査の中で取得できる。Claude Code 2.1.301 以降の深さ 1 以上で観測した 75 件では、セッションが途中で終了した 1 件以外をすべて判定できる (深さ 1 以上で `killed` のものは観測していない)。2.1.300 以前の同期の agent は `unknown` になる (灰色にせず、inactive として既定で非表示)。DR-0025 §2 の深い段の規則、Alternatives、Consequences を変更する。workflow の member の「無ければ深い段と同じ mtime 推定」も同じ規則に従う
2. 1 に親の transcript の `Agent` の `tool_result` (非同期の起動の結果を除く) を追加する。2.1.300 以前の同期の agent も判定できるが、`toolUseResult` が無い結果 (52 件、うち 4 件は非同期の起動) の扱いの規則と、fork の親の決定の修正が前提になる
3. 更新が無い間を `stopped` ではなく `unknown` にする (記録を読まない)。DR-0025 §2 の変更は 1 語のみだが、終了した深さ 1 以上の agent がすべて `unknown` になり、終了した行 (灰色) と区別できなくなる

選択肢 1 と 2 では、終了の記録の後に再開した agent (同期の 72 件) が 2 分以上更新の無い tool を実行している間は、前回の終了の記録により終了と判定される。記録の時刻 (meta.json の更新時刻、通知の `timestamp`) が transcript の更新時刻より前の場合に記録を無効とするかは、選択肢とは別に決定する。

## 次に行うこと

- 上記の選択肢の裁定を受けて、DR-0025 §2 を変更し、失敗するテストを追加してから実装する
- fork の親の決定 (`findParent` が fork 自身の transcript を親とする) は、[別の issue](archive/2026-12-08-fork-parent-is-itself.md) で修正した。選択肢 2 の前提の 1 つは満たされた

## 決定 (kawaz 2026-12-09)

選択肢 1 (記録による判定) で直す。終了したものは inactive で灰色に打ち消し線、更新が無いだけのものは inactive の灰色のみとする (kawaz「終了としたものはインアクティブでグレーな上に打ち消し線で、時間がたっただけのものはただの idle というか inactive でグレーになるだけで良い」)。

- 深さ 1 以上: transcript の更新が 2 分以内なら `active`。それ以外は、終了の記録があればその状態 (`<task-notification>` の最新の `<status>`、通知が無く meta.json に `finished: true` があれば `completed`)、無ければ `unknown`
- 終了の記録より後に transcript が更新されている場合 (完了の後に再開した agent) は、その記録を使わない
- DR-0025 §2 の深い段の規則・Alternatives・Consequences を変更する

## 方針の変更 (kawaz 2026-12-09)

記録 (meta.json の `finished`・`<task-notification>`) による判定の実装には着手しない。先にイベントで取れるかを確認する (kawaz「実装に着手する前にイベントの確認からやれ」)。

- hooks module には `classic.SubagentStart` と `classic.SubagentStop` が届く。どちらも `agent_id`・`agent_type` を持ち、`agent_transcript_path` を持つのは `SubagentStop` のみ (下記のイベントの確認の結果で訂正)
- 孫以下の agent でも届く: 見本の agent_id を meta.json の `parentAgentId` で深さに分けると、`SubagentStart` は深さ 0 が 170 件・深さ 1 以上が 5 件、`SubagentStop` は 166 件・5 件 (見本は種別ごとに最新 10 件のため比率は全体を表さない)
- 次に行うこと: イベントの確認 (background の agent・kill された agent・fork・Skill で起動された agent・workflow の member で発火するか、発火の順序、daemon の起動の前や module の無いセッションで取れない分の扱い) をしてから、イベントを主にする判定を設計する
- 記録による判定の途中の実装は、jj workspace `nested-ended` の change `sqssnmuv` に残っている (main に取り込んでいない、レビュー前)。参考にするか破棄するかは後継が判断する

## イベントの確認の結果 (2026-12-09)

詳細は [findings](../findings/2026-12-09-subagent-start-stop-events.md)。要点:

- `SubagentStop` は終了の合図に使えない。1 回の run で 2 回来ることがある (Stop hook が turn の終わりを止めた場合)、kill (TaskStop) では module に届かない、終了の状態と親の agent id を持たない、teammate では turn ごとに来る、engine 内部の agent の分も来る
- run の終わりの合図として最も広いのは agentId 付きの `turn.complete` で、kill でも届く (`isAborted`)。完了の後に再開した agent は、再び `turn.start` から始まる
- module は既に、agentId 付きの `turn.start` / `turn.complete` から「いま turn を実行中の subagent」の一覧を facts の `subagents` として daemon に送っている (`hooks/subagents.ts`、module の読み込み時は `$.agent.list()` で取り直す)。daemon は Status の `subagents` に使っているが、エージェントツリー (`readAgentTree`) は使っていない
- イベントで取れない状況: daemon の停止中・接続の切断中、module の無いセッション、Claude Code のプロセスが agent の動作中に終了した場合、daemon の起動の前に終わった過去の agent。終了の状態 (completed / failed / killed) もイベントの側には揃っていない

## 決定 (kawaz 2026-12-11、QUESTIONS NS-Q1)

エージェントツリーの状態は、transcript と記録を読まず、イベントだけで決める (kawaz「なんでそれを第一にせずトランスクリプトで判定とかゴミなことやってんの？だったら全部イベントでいいだろが」)。

- 状態は active と inactive の 2 つ。打ち消し線 (「終わった」) はやめる。完了した agent も同じ id で再開するため、「終わった」は最終の状態ではない
- agentId 付きの `turn.start` で active。`turn.complete` から 3 分後に inactive (灰色)。3 分以内に次の `turn.start` が来たら active のまま。subagent (深さを問わず)・teammate・workflow の member に同じ規則を使う
- 元は module が既に daemon へ送っている「いま turn を実行中の agent の一覧」(facts の `subagents`)。module が接続し直した時に送り直す一覧に無い agent は inactive
- DR-0025 §2 と DR-0072 (終了の行の打ち消し線) を書き直す
- 記録による判定の途中の実装 (workspace `nested-ended`) は使わずに捨てる

