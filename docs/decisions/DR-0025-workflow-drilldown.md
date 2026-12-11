# DR-0025: workflow / subagent / teammate の掘り下げ (Timeline の agent tree から各 agent の TL を読む)

- Status: Accepted (2026-11-11、kawaz 裁定) — ✅ 実装済み (daemon: session_status の `workflows[]` の `run_id` / `phases` / `agents` と `agent_tree`、transcript_read と transcript_subscribe / transcript_unsubscribe の `agent_id` / `run_id` / `teammate`。webui: Timeline の agent tree、agent の TL とその URL、Timeline の 🤖 カードの名前から agent の TL へのリンク)
- Date: 2026-07-17

## Context

セッションが起動した workflow / subagent / teammate は、セッション自身の transcript には tool call (`Workflow` / `Agent`) として 1 行ずつしか現れない。実際の進捗と会話は、Claude Code がセッション transcript の隣に別ファイルとして書き出す。

```
<projDir>/<sid>.jsonl                                         # セッション自身
<projDir>/<sid>/subagents/agent-<agentId>.jsonl               # subagent / teammate の会話
<projDir>/<sid>/subagents/agent-<agentId>.meta.json           # 起動記録 (agentType / name / taskKind / toolUseId / spawnDepth / model …)
<projDir>/<sid>/subagents/workflows/<runId>/agent-<agentId>.jsonl
<projDir>/<sid>/subagents/workflows/<runId>/agent-<agentId>.meta.json
<projDir>/<sid>/subagents/workflows/<runId>/journal.jsonl     # run 実行中に書かれる (agent の開始と戻り)
<projDir>/<sid>/workflows/<runId>.json                        # run 完了時に書かれる state (宣言した phase と各 agent の進捗)
```

TUI はこれらを基に workflow の phase 進捗 (`Implement 1/1 → Verify 0/1`) や phase ごとの agent 一覧 (完了 / 作業中、model・token 数) を表示している (kawaz、TUI のスクショ付き要望)。webui でも同等の情報を閲覧でき、さらに各 agent の会話を TL として読めるようにする。

agent の TL は、セッション本体の TL と同様に開いている間 live に追記される。webui の入力欄から agent へ送った文 (DR-0039 §6) は送信直後にその agent の TL に表示する (kawaz 2026-11-17: 「送った直後に入れるに決まってるだろ。」)。親セッションの TL には出さない。

増やしたくないもの:

- **クライアントからのパス指定**: agent transcript の読み口にパスを渡させると path traversal の攻撃面が生まれる。DR-0009 の `transcript_read` と同様、daemon が解決したファイルのみを読む
- **掘り下げ専用の購読・push 経路**: 掘り下げ情報はセッションの `session_status` (DR-0020) の snapshot に載せ、既存の push に相乗りする
- **transcript 行を webui に届ける経路の種類**: agent TL の live 更新は、セッション本体と同じ仕組み (module の `transcript_push` を合図に daemon が jsonl を読み、`ev:"transcript"` で購読者へ配信、DR-0045) に載せる。agent 専用の別イベント・別読み込み方式・webui 側の定期ポーリングは作らない

## Decision

```mermaid
flowchart LR
  subgraph CC["Claude Code のファイル群"]
    Main["sid.jsonl"]
    Sub["subagents/agent-*.jsonl と .meta.json"]
    Wf["workflows/runId.json と journal.jsonl"]
  end
  subgraph Daemon["daemon"]
    Status["session_status (workflows[] / agent_tree)"]
    ReadSub["transcript_read / transcript_subscribe"]
  end
  subgraph UI["webui (Timeline)"]
    Tree["AgentTreePanel (左ペイン)"]
    TL["agent TL (/timeline/agent/...)"]
  end
  Main --> Status
  Sub --> Status
  Wf --> Status
  Sub --> ReadSub
  Status -->|"snapshot push"| Tree
  ReadSub -->|"paging / ev:transcript"| TL
  Tree -->|"選択"| TL
```

### 1. workflow の phases / agents (`session_status` の `workflows[]`)

- fold は `Workflow` tool の結果の `runId` を `RUN_ID_RE` (`^wf_[0-9a-f]{8}-[0-9a-f]{3}$`) で検証し、一致する時だけ workflow 項目の `run_id` に設定する (transcript の行はエージェントが書きうる入力であり、`run_id` は後にファイルパスへ入るため)。不一致なら `run_id` を持たず掘り下げも行わない
- snapshot 生成のたびに、`run_id` を持つ各 workflow を次の優先順で読み込む (`readWorkflowDrilldown`)
  1. `<sid>/workflows/<runId>.json` (run の state) がある場合は、これだけから畳む
     - `phases`: 宣言された `phases` の title を 1 始まりの順で並べ、`workflowProgress` の `workflow_phase` で宣言に無い index を補う。title が空の phase は除外する
     - `agents`: `workflowProgress` の `workflow_agent` のうち `agentId` を持つもの (未起動 agent は id を持たないため除外)
     - 各 phase の `done` / `total` は、その phase の index を `phase_index` に持つ agent の数 (`done` は state が `done` のもの)。`phase_index` の無い agent はどの phase にも計上しない
  2. state が無い場合 (run 実行中) は `<sid>/subagents/workflows/<runId>/journal.jsonl` を畳む
     - agent ごとに `result` 行があれば `done` (複数あれば後の `result` が勝つ)、`started` 行のみなら `running`。`result` が文字列なら先頭 200 文字を `result_preview` にする
     - `agent_type` は同ディレクトリの `agent-<agentId>.meta.json` の `agentType` から取得する
     - journal は phase 情報を持たないため `phases` は出力しない
- 読めないファイルやスキーマ不一致のファイルは存在しないものとして扱う (journal は行単位)。その workflow の `phases` / `agents` が欠けるだけで workflow 項目自体は残る
- 読み取り結果はパスごとにメモ化し、`mtime`・`size`・`ino` の 3 つが変わらない限り読み直さない (完了済み run の state は不変であり、journal は agent の開始・完了時しか伸びない)
- 非 live セッションも、`session_status` の一回走査 (DR-0020 §3.1) で同じ情報を載せる
- push 契機は増やさない。workflow や agent のファイル変化単独では push せず、`session_status` の push (DR-0020 §3.1) のたびに読み直す

### 2. agent tree (`session_status` の `agent_tree`)

- `<sid>/subagents/agent-*.meta.json` および `<sid>/subagents/workflows/<runId>/agent-*.meta.json` (`<runId>` が `RUN_ID_RE` に一致するディレクトリのみ) の 1 件を 1 ノードとする。`agent_id` はファイル名の `agent-` と `.meta.json` の間
- ノードは `agents` と `workflows` の 2 群に分ける。teammate と subagent は群を分けない (kawaz 2026-11-26: teammate 機能は legacy 扱いであり、できることも subagent と変わらなくなる)
  - **`agents`** (`subagents/` 直下のノード):
    - `meta.json` の `taskKind` が `in_process_teammate` のものは `kind: "teammate"` とし、`teammate_name` に `meta.json` の `name` を入れて最上段に置く
    - それ以外は `kind: "subagent"` とする。`meta.json` の `toolUseId` を、セッション自身および `subagents/` 直下の全ノード (teammate 含む) の transcript 内の `Agent` tool_use id と突き合わせて親を決定し、親の `children` に入れる (workflow member の transcript は親探索の対象外)。親が見つからないノードは消さずに最上段に置く
      - `toolUseId` の無いノード (Skill ツールの forked execution で起動された subagent) は、`meta.json` に `parentAgentId` がある場合は次の `parentAgentId` の規則で親を決め、無い場合は最上段に置く。`parentAgentId` が workflow の member を指すものは、木に無いノードを指すものとして最上段に置く。teammate は `parentAgentId` があっても最上段に置く (2026-12-08 の確認: 2.1.202 以降、agent から Skill で起動された agent は全件が `parentAgentId` を持ち、その値は Skill の結果を持つ transcript の agent と全件で一致した。main の Skill で起動された agent は `toolUseId` も `parentAgentId` も持たない。[issue](../issue/archive/2026-12-08-agent-without-tooluseid-at-top.md))
      - `meta.json` に `parentAgentId` がある場合は、突き合わせを行わない。`parentAgentId` が木のノード (自分以外) を指す場合はそのノードを親とし、それ以外 (自分、存在しない agent、btw の fork などの木に入れない agent を指す場合) は最上段に置く。本当の親が木に無いため、突き合わせで残る候補は fork の複製のみになる。Claude Code は subagent が起動した agent の `meta.json` に `parentAgentId` を記録し、セッション自身が起動した agent には記録しない (2026-12-08 の確認: `toolUseId` を持つ agent のうち、2.1.202 以降に subagent が起動した 505 件 (fork 30 件を含む) のすべてにあり、指す agent の transcript に起動の `Agent` tool_use があった。セッション自身が起動した 2,035 件にはない)
      - 突き合わせでは、ノード自身の transcript を候補から除き、セッション自身、fork でないノード、fork のノード ([DR-0072](./DR-0072-agent-tree-one-tree.md) の「確かめたこと」の見分け方) の順に優先する。fork のノードが複数ある場合は、agent id の順で最初のノードとする。fork の transcript は親の会話の複製を持ち、自分を起動した `Agent` tool_use と、それより前に親が起動した agent の tool_use も含むため (2026-12-08 の確認: 複製の行は元の行と同じキーと `timestamp` を持ち、`agentId` は複製先の id で、行の側に複製の印は無い。複製を持つのは fork の transcript のみ)。btw の fork の transcript は候補にしない
      - 親をたどると循環するノード (根から到達できないノード) は、循環の上のノードを最上段に置き、循環の外の子は親の下に残す。親が木に無い fork が fork を起動すると、`parentAgentId` の無い記録では互いを親と判定する
    - 深さは最上段を 0 として最大 5 まで (それより深い子は落とす)。各段は種別を問わず `last_activity_ms` の新しい順に並べる
  - **`workflows`** (run ごとの群): `workflow_id`、run 全体の `done` / `total`、`phases` (`index` / `title` / `done` / `total` / `members`)、`unassigned`、`last_activity_ms` を持つ
    - phase の `index` は §1 の元の index (宣言順または `workflow_phase` の index) を維持し、並び順で振り直さない。`title` と `done` / `total` も §1 と同じ
    - member は自分の `phase_index` と一致する phase に入る。`phase_index` が無いか一致する phase が無い場合は `unassigned` に入る
    - run の `done` / `total` は、`phases` がある場合は各 phase の `done` / `total` の合計とする (`phase_index` が無い、または title 付き phase に属さない agent は計上されないため、run の総 agent 数と一致しない場合がある)
    - `phases` が無い run (state 未生成) では全 member が `unassigned` に入り、`total` は member 数、`done` は §1 の掘り下げの state が `done` の member 数とする
- **ノードの `state`** は `active` と `inactive` の 2 つで、イベントだけで決める (kawaz 2026-12-11、[issue](../issue/archive/2026-12-08-nested-subagent-stopped-by-mtime.md) の「決定 (kawaz 2026-12-11、QUESTIONS NS-Q1)」)。subagent (深さを問わず)・teammate・workflow の member に同じ規則を使う
  - agent の `turn.start` (`agentId` 付き) で `active` になり、`turn.complete` から 3 分 (`AGENT_INACTIVE_AFTER_MS`) 後に `inactive` になる。3 分以内に次の `turn.start` が来たら `active` のまま
  - 元は hooks module が送る facts の `subagents` (いま turn を実行中の agent の一覧、DR-0039 §6) のみ。module は一覧が変わるたびに一覧の全体を送り直し、daemon は一覧から外れた agent ごとに、その facts を受けた時刻 (daemon の時計) を turn の終わりとして記録する (`agent-activity.ts`)。記録は daemon のメモリのみに置き、daemon の再起動で消える
  - 一覧に無く、3 分以内に一覧から外れた記録も無い agent は `inactive` とする (module の無いセッション、module が一覧を読む前、daemon の再起動の後、module が送り直した一覧に無い agent)
  - 3 分が過ぎて `inactive` になった時は、facts も transcript の行も来ないため、daemon がその時刻にセッションの status を push する
  - transcript とその更新時刻、セッション自身の transcript の fold (background・teammates)、`meta.json` の `finished`、`<task-notification>`、§1 の掘り下げの state は使わない
- `last_activity_ms` は `agent-<agentId>.jsonl` の mtime (無ければ `meta.json` の mtime)。ノードの `name` / `running_model` / `effort` は DR-0020 Addendum 2026-11-06 に従う
- run の `parent_agent_id` は、その run の `Workflow` の結果 (`toolUseResult.runId`) を transcript に持つ subagent / teammate の agent id (fork の transcript は結果の複製も持つため、§2 の突き合わせと同じく fork でないノードを fork のノードより優先する)。main の transcript にある run と、どの transcript にも無い run では省略する ([DR-0072](./DR-0072-agent-tree-one-tree.md) の追加の決定 1)
- `subagents/` が存在しないか、2 群がどちらも空なら `agent_tree` 自体を省略する

### 3. wire の形

| 場所 | field / 引数 | 内容 |
|---|---|---|
| `session_status` `workflows[]` | `run_id` | §1 で検証済みの `wf_XXXXXXXX-XXX` |
| 同 | `phases[]` | `{ title, done, total }`。run の state がある時のみ |
| 同 | `agents[]` | `{ agent_id, state, label?, model?, agent_type?, tokens?, tool_calls?, phase_index?, phase_title?, last_tool?, result_preview?, error?, started_at?, duration_ms? }`。`state` は state 由来の `done` / `error` / `progress` と journal 由来の `running` (open set)。`last_tool` は `<lastToolName>: <lastToolSummary>` (片方のみならそれ) |
| `session_status` | `agent_tree` | `{ agents[], workflows[] }` (§2)。run は `workflow_id` / `done` / `total` / `phases[]` / `unassigned[]` / `last_activity_ms?` / `parent_agent_id?`。ノードは `AgentTreeNode` (`agent_id` / `kind` (`teammate` / `subagent` / `workflow_member`) / `state` (`active` / `inactive`) / `spawn_depth` / `children` / `teammate_name?` / `workflow_id?` / `last_activity_ms?`、`meta.json` 由来の `name?` / `agent_type?` / `description?` / `color?` / `model?` / `team_name?`、agent transcript 末尾から読む `running_model?` / `effort?` (DR-0020 Addendum 2026-11-06)) |
| `transcript_read` | `agent_id` / `run_id` / `teammate` | §4。`before` / `after` / `max_bytes` と併用 |
| `transcript_subscribe` / `transcript_unsubscribe` | `agent_id` / `run_id` / `teammate` | §4。`transcript_read` と同じ形式で agent を指定 |
| `ev:"transcript"` | `agent_id` / `run_id` / `teammate` | §4。agent の行イベントのみ、購読時と同じ指定を付与 |

### 4. agent の transcript を読む (`transcript_read` / `transcript_subscribe`)

#### 読み取り (`transcript_read`)

- `transcript_read` (DR-0009 §3) に `agent_id` / `run_id` / `teammate` を渡すと、`sid` のセッション本体ではなく、その隣の agent transcript を同じ byte offset ページングで読む
  - `agent_id` のみ: `<sid>/subagents/agent-<agent_id>.jsonl` (subagent / teammate)
  - `agent_id` + `run_id`: `<sid>/subagents/workflows/<run_id>/agent-<agent_id>.jsonl` (workflow の agent)
  - `teammate`: `<sid>/subagents/agent-*.meta.json` のうち `taskKind === "in_process_teammate"` かつ `name` が一致するファイルの隣の `.jsonl` (複数あれば mtime が最新のもの)。transcript 側の teammate id は `name@team` でありファイル名と対応しないため、`name` で `meta.json` を引く
- **権限**: `user` role のみ許可。他 role がこれら 3 引数のいずれかを指定すると `bad_request` を返す (AI セッションが自 agent の transcript を読む用途はなく、webui 閲覧専用機能のため。`agents` / `transcript_subscribe` の制限と同じ)
- `sid` はまずセッション transcript として解決する。`user` role のため、過去セッション (DR-0021 §3 の仮想 session) の agent も読める
- **エラーコード**:
  - `invalid_args`: `agent_id` と `teammate` の併用、どちらも未指定、`agent_id` なしの `run_id`、§5 の正規表現に不一致の値
  - `not_found`: `<sid>` ディレクトリ不在、ファイル不在・通常ファイルでない、該当名の teammate 不在
  - `path_forbidden`: §5 の範囲検査に違反

#### 購読 (`transcript_subscribe` / `transcript_unsubscribe`)

- 同じ 3 引数を渡すことで、セッション本体の TL live (DR-0045 §2 / §4) と同じ仕組みで agent transcript を追従できる
- 購読時に `transcript_read` と同じ解決および §5 の検査で対象ファイルを確定する。`user` role 限定 (他 role は `bad_request`) であり、対象セッションが接続中で transcript を申告している必要がある (過去セッションの agent は購読不可)。エラーは `transcript_read` と同じものに加え `session_not_found`
- 購読は対象ファイルの現在末尾 (応答の `size`) から開始する。それ以前の行は `transcript_read` で取得する
- daemon は、module の `transcript_push` のうち `agent_id` が付いた行 (`queue` 行を除く) を合図に、該当 `agent-<agent_id>.jsonl` (teammate も同形式) の購読ファイルを続きから読む。push 時点で jsonl に未反映の行は、セッション本体と同様に短い間隔で再読して書き込み後に配信する (Claude Code は append 後に jsonl へ書き込むため)
- 配信先は該当 agent を購読中の接続のみとする。agent 行の `ev:"transcript"` には購読時と同じ `agent_id` / `run_id` / `teammate` を付与し、セッション本体の行イベントには付与しない。購読キーは `sid` と 3 引数の組であり、セッション本体と各 agent は別々の購読となる
- 購読解除・切断・最終購読者離脱時の停止はセッション本体と同一。daemon 再起動時は webui が再接続後に再購読する
- module なしのセッションや agent 行を push しない module のセッションでは live 追記されない (§6 のキャッチアップと「更新」ボタンのみ)。これを補う別機構は設けない
- Design rationale: agent 用の専用 op / event を新設せず既存の `transcript_subscribe` と `ev:"transcript"` を拡張することで、配信経路を増やさず (Context の方針)、webui のキャッシュ・連続性判定・キャッチアップ部品をセッション本体 TL と共有できる

### 5. 読んでよい範囲 (path traversal を防ぐ検査)

- クライアントが渡すのは id のみとし、パスは受け取らない。id は `path.join` の前に正規表現で検証し、不一致なら `invalid_args` を返す。3 種とも `/` `\` `.` NUL 空白を禁止するため、組み立てたパスがディレクトリ外へ出ることはない
  - `agent_id`: `AGENT_ID_RE` = `^a[A-Za-z0-9_-]{5,120}$`
  - `run_id`: `RUN_ID_RE` = `^wf_[0-9a-f]{8}-[0-9a-f]{3}$` (大文字 hex は不可)
  - `teammate`: `TEAMMATE_NAME_RE` = `^[A-Za-z0-9_-]{1,64}$`
- 起点は daemon が解決したセッション transcript (DR-0009 §2 の hello 検証済み、または DR-0021 仮想 session の resolver 結果) から `.jsonl` を除いた `<sid>` ディレクトリとする。これを realpath し、2 つ上のディレクトリ名が `projects` でなければ `path_forbidden` とする
- 読み取りは realpath 済み `<sid>` ディレクトリ配下に限定する
  - 途中のディレクトリ (`subagents/`、`subagents/workflows/`、`subagents/workflows/<runId>/`、`workflows/`) は symlink を解決し、実体が `<sid>` 配下であることを検証する (ファイルブラウズと同じ realpath 検査)。`<sid>` 内を指すディレクトリ symlink は辿る
  - 読み取り対象ファイルは、そのディレクトリ内の symlink でない通常ファイルに限る (`lstat`)。ファイルの symlink は `<sid>` 内を指していても読まない (agent 数分のファイルが status push のたびに読まれるため、ディレクトリ一覧のエントリ種別のみで判定し追加 realpath を省く)
  - `transcript_read` は、途中ディレクトリの実体が `<sid>` 外 (または解決不能) なら `path_forbidden`、ディレクトリやファイル不在・通常ファイル以外なら `not_found` を返す。teammate 解決 (`meta.json` 走査と隣接 `.jsonl`) も同じ範囲に収める
  - `session_status` (§1 / §2)、過去セッションの通知一覧、dump の agent 一覧は、範囲外のファイルを存在しないものとして扱う
- `session_status` 側でも、`run_id` は §1 の fold で、agent tree の run ディレクトリ名は §2 で同じ `RUN_ID_RE` を通してからパスに使う。journal 行の `agentId` も `AGENT_ID_RE` に一致する場合のみ `meta.json` のパスに使う

### 6. webui の入口: Timeline の agent tree

#### 配置と左ペインの開閉・レイアウト

- 入口は Timeline タブの左ペインの agent tree (`AgentTreePanel`) と、Timeline 内の 🤖 カードの名前とする。Status タブには掘り下げの入口を置かない (DR-0020 Addendum 2026-11-09)
- **常時表示**: agent tree は `agent_tree` の有無にかかわらず常に出す (kawaz 2026-11-22: agent を 1 回でも使うと現れるという挙動差をなくす)。先頭はセッション本体の TL へ戻る `main` 行で、その下に Agents (teammate と subagent を統合した群) / Workflows の群を並べる (`agent_tree` が無い間は `main` 行のみ)
- **セッションヘッダ左端の ☰ トグル**: agent tree の開閉はセッションヘッダ (タブ列) 左端の ☰ で行う (kawaz 2026-11-26: 「TL ヘッダや Files ヘッダの左端に置いてたけど、位置が動いて触りにくいので、セッションヘッダの左端に置いて」)
  - ☰ は全タブ共通でヘッダ行の先頭位置に 1 つだけ配置し、現在表示中のタブの左ペインを開閉する。左ペインを持たないタブ (Status、Terminal) では同じ位置に押せない ☰ (`disabled`、disabled タブと同色) を表示する。TL ツールバーや Files プレビューヘッダには置かない
  - アイコン・`aria-pressed`・title (「エージェントのリストを隠す」/「…を出す」) の持ち方はグローバルヘッダのハンバーガー (サイドバー開閉) と同じ。開閉状態はそのウィンドウ内のみ記憶する (`sessionStorage` `ccmsg.timelineTreeOpen`、全セッション共通)
  - 既定は開いた状態とし、スマホ幅 (サイドバーと本文を並べられない幅、`app.css` の `720px` `@media` 境界) で開いたウィンドウのみ既定を閉じた状態とする (kawaz 2026-11-24)。既定値が効くのは記憶値がない時だけで、判定はウィンドウ起動時の 1 度のみ (後から幅が変わっても自動切替しない)
  - 非表示中は左ペインを `hidden` にしてスプリッターを外すが、DOM 要素は残す (再表示時にスクロール位置や展開状態を維持するため)。Files タブのツリーも同じ仕様で、Files タブ表示中の ☰ で開閉する (`sessionStorage` `ccmsg.filesTreeOpen`)
- **左ペイン下部の隠すボタン**: agent tree・Files ツリーの中身の下に隠すボタン (`<< 隠す <<`、読み上げ名は ☰ の title と同じ「エージェントのリストを隠す」/「ツリーを隠す」) を配置する (kawaz 2026-11-26: 「下の方は基本空いているので、空いている場所に押しやすいサイズの隠すボタンを置いて欲しい」)。押すと ☰ と同じ状態・記憶方式で閉じる (開く操作は持たない)。スマホ幅で sessions が隠れている間は左スワイプでも同様に閉じられる ([DR-0069](./DR-0069-pane-tree-swipe-hide.md))
  - 中身の下に空きがある時は、空き領域の中央に枠付きの押しやすいボタンを配置する。中身がペイン下端まで伸びて空きが無い時は、ペイン最下部に幅いっぱいの 1 行ボタンを固定し、中身はその上でスクロールする
  - 切替は CSS レイアウトのみで制御する (中身は自身の高さまで伸び、ボタン区画 `.pane-hide` が残り高さ・下限 1 行を取る。区画をサイズコンテナにし、高さ 6rem 以上なら中央配置にする。JS で高さを計測しない)。ペイン右の境界線は中身とボタン区画を貫いて高さいっぱいに引く
- **左右スプリッターと幅制約**: agent tree と TL は画面幅によらず左右に並べ、間を左右スプリッターで区切る (kawaz 2026-11-23: 狭い幅でも SESSIONS と同じく横並び。上下積みは狭く邪魔であり、不要時は ☰ で隠せるため横で十分)。Files ツリーとプレビューも同様とする
  - PC 幅では左ペイン表示中に本体が残り幅へ縮む。スマホ幅 (`app.css` の `720px` `@media`) では、左ペイン表示中でも本体は画面幅いっぱいを保ち、左ペインが左側に足されて本体の右側が画面外へ出る (kawaz 2026-12-03: 「スマホでは保つ」)。開閉・左スワイプ中 ([DR-0069](./DR-0069-pane-tree-swipe-hide.md))・sessions 開閉のいずれでも本体幅は変わらない
  - 分割比率は Timeline と Files で個別に記憶する (`localStorage` `ccmsg.timelinePaneRatio` / `ccmsg.sessionPaneRatio`)
  - 左ペインの下限幅は 5rem (約 5 文字が読める幅、kawaz 2026-11-22)。SESSIONS 一覧の下限と同じく `app.css` の `--pane-list-min` 1 箇所で管理し、Files ツリーにも適用する
  - 本体 (TL、Files プレビュー) の下限幅は 17rem とし、左ペインを広げても本体 (スマホ幅では画面内の可視部分) はこれより狭くならない (スプリッター上限、kawaz 2026-11-23)。Timeline ツールバーの ☰ とバッジ列が 1 段、日付帯が 2 段に収まる幅 (幅 390 実測) で、`app.css` の `--pane-body-min` 1 箇所で管理する。比率が残り幅に食い込む時は左ペイン側が縮む (比率は JS が記憶し、下限・上限は `app.css` のみが持つ)
  - Files プレビューヘッダは 1 行に収まらない場合、部品単位で次行へ折り返す (kawaz 2026-11-23: 重なりや欠けを作らない)。ボタン類は縮めず、パス表示は配置行の残り幅を名前の長さまで使い、不足分は省略記号で切る

#### エージェントと workflow の表示

- エージェント一覧の木 (main を根とした 1 本の木)・行の形・並び・inactive の表示の切り替えは [DR-0072](./DR-0072-agent-tree-one-tree.md) に従う
- **workflow の run** (DR-0072 の追加の決定 1):
  - run は main の直下、または run を開始した agent (`parent_agent_id`) の行の下に配置し、その下に phase、その下に member を配置する
  - run 行には点、`workflow_id`、`done/total` (全完了なら先頭に ✓)、配下のエラー数を表示する。phase 行には `index`、title、`done/total` を表示し、`total === 0` の phase は淡色で展開不可。`unassigned` は「(phase 未確定)」の下に並ぶ。run と phase は既定で閉
  - `active` (§2) の member を持つ run は active、それ以外の run は inactive とし、`[ ] inactive を表示` が off の場合は inactive の run を表示しない。run の点の色も同じ判定による。`done` / `total` は使わない
  - member 行は他の agent と同じ形 (DR-0072 §2) で、model は agent tree ノードの model / effort、無ければ §1 の `agents` の `model`。行の状態はノードの `state` (§2)。§1 の掘り下げの state は、run と phase の行のエラー数と、`unassigned` の `done` の数にのみ使う
  - pause / resume により同一 run が複数の Workflow 結果を持つ場合は、`run_id` ごとに 1 つへ集約して読む
- **ノード見出しとリンク**: 見出しは `teammate_name` → `description` → `agent_type` → `agent_id` の優先順で選ぶ。見出しはその agent の TL へのリンクとし、teammate は名前、workflow member は `agent_id` + `workflow_id`、それ以外は `agent_id` で指定する (§7)。現在表示中の agent 行は強調表示する
- **Timeline の 🤖 カードからのリンク**: 展開時ヘッダの名前を、teammate は名前で、workflow agent は §1 の `agents` の `label` で引いて TL へのリンクにする。teammate 名と重複する label や、複数 agent に同一 label がある場合はリンクにしない。pause / resume で重複した項目は `run_id` で 1 つにまとめてから数える

#### agent の TL 画面

- セッション本体の TL と同じ部品で描画し、すべての `transcript_read` に §4 の引数を付与する
- 上部に「agent: `<識別子>`」と「親セッションへ戻る」リンクを表示する。識別子は teammate が `teammate <name>`、workflow agent が `<runId>/<agentId>`、それ以外が `<agentId>`
- 開いている間はその agent transcript を購読し (§4)、届いた行を本体 TL と同じ連続性判定で末尾へ追加する (不連続なら `after` でキャッチアップ)。末尾追従中なら追従を維持し、閉じるか別 agent・本体 TL へ切り替えると購読を解除する
- TL キャッシュは現在開いている agent の transcript のみ保持し、セッション本体や切替前の別 agent の残留イベントは混ぜない
- 本体 TL と同様に、開いた時・別セッションから戻った時・再接続時に読み込み済み末尾から `after` でキャッチアップする (購読開始前や切断中に書かれた行を補う)。「更新」ボタンは末尾を再読込する
- 開く agent が切り替わったら、そのセッションの TL 読み込み済み内容を破棄して読み直す
- ツールバーの 🔔 / 🔐 と `filter` は表示しない (集計対象は main thread の未読であり、agent TL には該当バブルが無いため、DR-0050 §3)
- TL 内の位置 (行の uuid) は本体 TL と同じく吹き出しのクリックで選択し、§7 の位置付き path に書く。位置付き URL で開くとその行へ着地する。URL に位置が無い時は末尾を表示し、位置の行が読み込んだ範囲に無い時は位置の無い URL に置き換えて末尾へ移動する ([DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §2・§3・§7)。位置を使う吹き出しの dump メニューは表示しない (DR-0073 §8)

### 7. URL

| path | 画面 |
|---|---|
| `/s/<sid>/timeline/agent/tm/<name>` | teammate の TL |
| `/s/<sid>/timeline/agent/sub/<agentId>` | subagent の TL |
| `/s/<sid>/timeline/agent/wf/<runId>/<agentId>` | workflow の agent の TL |
| `/s/<sid>/timeline/agent/agy/<conversationId>` | agy 会話とその子孫の TL ([DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §1) |

- 各 segment は URL エンコードする。`?filter=` と `?seek=` は読まない
- TL 位置は path 末尾に付ける (`/s/<sid>/timeline/agent/sub/<agentId>/<position>` 等、DR-0073 §7)。`<position>` は agent TL では行の uuid、agy 会話 TL では `step_index` の数字。URL に位置が無ければ `head`
- URL 文法の正本は [webui-url-grammar](../design/webui-url-grammar.md)

### 8. 扱わないこと

- **agent への入力**: 走行中の subagent に文脈を追加する機能は DR-0039 §6 の責務 (セッション入力欄の宛先 select。`agent_id` で指定する subagent / workflow agent の TL 表示中はその agent を初期選択し、`agent_id` を持たない teammate TL (`tm/<name>`) では `main` のまま)。本 DR の TL は閲覧専用とする
- **agent の say と許可依頼の集計**: agent transcript から say を拾って親セッションの未読に計上し、通知一覧を作る処理は DR-0050 の責務とする

## Alternatives Considered

- **agent の状態を transcript の更新時刻で推定する**: 不採用。時間のかかる tool を実行中の agent は transcript が数分更新されず、動作中でも止まったと判定される ([issue](../issue/archive/2026-12-08-nested-subagent-stopped-by-mtime.md) の「確認できている事実」)
- **agent の状態を記録 (`meta.json` の `finished`、セッション自身の transcript の `<task-notification>`、親の transcript の `Agent` の `tool_result`、fold の background と teammates) で決める**: 不採用。完了した agent も同じ id で再開するため、「終わった」は最終の状態ではない。また kill された agent は `finished` を持たない、workflow の member と teammate は終了の記録の形が異なる、など種類ごとに規則が分かれる。module が既に送っている turn の実行中の一覧で、すべての種類を同じ規則で決められる (kawaz 2026-12-11)
- **終了の合図に `SubagentStop` (または `agent.report`) を使う**: 不採用。`SubagentStop` は 1 回の run で複数回来ることがあり、kill では module に届かない。`agent.report` は workflow の member と teammate で来ない ([findings](../findings/2026-12-09-subagent-start-stop-events.md))。`turn.complete` (`agentId` 付き) は kill でも届く
- **3 分の猶予を module が持ち、turn を終えて 3 分以内の agent も facts の一覧に含める**: 不採用。facts の `subagents` は「いま turn を実行中で、会話に文を足せる agent」(DR-0039 §6) であり、入力欄の宛先と Timeline の判定 (`answersNoTurn`) もこの意味で読む。猶予は状態の表示の都合であり、表示を作る daemon が持つ
- **掘り下げを transcript の行ごとに畳む**: 不採用。run の state・journal・`meta.json` は transcript 行と非同期に書かれるため、行の fold では遅れて出現したファイルを取りこぼす。§1 / §2 では snapshot 生成のたびに読む
- **agent TL の live を webui の定期再読込や `session_status` push (`last_activity_ms` 変化) 契機で実現する**: 不採用。行の書き込みから TL 反映までポーリング間隔や status push 粒度ぶん遅延し、送信文が即座に出ない。さらにセッション本体 TL と別実装が並立する

## Consequences

- 実行中の workflow は phase 情報が分からない (journal が phase を記録しないため)。agent tree では全 member が「(phase 未確定)」に並び、run 完了後に state が書かれると phase ごとに分類される
- agent の state は hooks module のイベントでのみ決まる。module の無いセッション、Claude Code 2.1.336 より前、daemon の停止中や module の pipe の切断中に turn を始めた agent、daemon の起動の前に終わった agent は、module が一覧を送り直すまで (送り直した一覧に無ければその後も) `inactive` と表示される。agent の動作中に Claude Code のプロセスが終了した場合は `turn.complete` が来ないため、その agent は daemon がセッションの終了を知って記録を捨てるまで `active` のまま残る
- module の pipe が切断されている間に turn を終えた agent は、送り直された一覧を daemon が受けた時刻から 3 分 `active` と表示される (turn の終わりの時刻は daemon には分からない)
- module は facts の送信を直列にし、送信中に変わった分を次の 1 回にまとめる。送信の間に始まって終わった turn は一覧に現れず、その agent は `active` にならない
- module の読み込み (hot reload を含む) の時は `$.agent.list()` から一覧を取り直す。workflow の member はこの一覧に含まれないため、読み込みの時に turn を実行中の member は、その turn の間 `inactive` と表示される ([findings](../findings/2026-12-09-subagent-start-stop-events.md) の「イベントで取れない状況」)
- agent TL が live に伸びるのは、module が agent 行を push するセッションに限る。daemon は購読された agent ごとに該当ファイルを読む
- teammate の購読は購読開始時に名前で解決したファイルを追う。同名の新しい teammate ファイルが後から作られても、TL を開き直すまで追従しない
- agent TL の位置は path 末尾に載る (DR-0073 §7)。位置依存の dump メニューは agent TL では非表示のまま (DR-0073 §8)
- `agents[]` は webui が表示しない field (`tool_calls` / `last_tool` / `result_preview` / `error` / `started_at` / `duration_ms` / `phase_title`) も運ぶ
- snapshot ごとに以下を読み取る (ファイルごとの `mtime`・`size`・`ino` メモ化により、未変更内容は読み直さない)
  - `readWorkflowDrilldown`: `workflows[]` の `run_id` 付き項目ごと、および agent tree の run 群ごとに各 1 回 (両方に現れる run は 2 回以上参照される)。都度 state または journal と `meta.json` を読む
  - agent 数分の `meta.json` と transcript 末尾 (DR-0020 Addendum 2026-11-06)
  - 親決定のため、セッション自身と `subagents/` 直下各ノードの transcript 内の `Agent` tool_use id。ファイルごとに読了 offset を記憶し、前回からの追記分だけを読む

## 関連

- [DR-0009](./DR-0009-session-transcript-access.md) — `transcript_read`。本 DR §4 は読み出し対象を agent transcript へ拡張
- [DR-0020](./DR-0020-session-status-tab.md) — `session_status` の fold と push (§3.1)、agent tree ノードと行 (Addendum 2026-11-06)、Status タブの中身 (Addendum 2026-11-09)
- [DR-0021](./DR-0021-session-search.md) — 過去セッションの仮想 session 読み出し (§3)
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) — 走行中 subagent への直送 (§6)
- [DR-0050](./DR-0050-timeline-notification-badges.md) — agent の say 集計、agent TL でツールバーの 🔔 / 🔐 を出さない規定
- [webui-url-grammar](../design/webui-url-grammar.md) — agent TL の URL
