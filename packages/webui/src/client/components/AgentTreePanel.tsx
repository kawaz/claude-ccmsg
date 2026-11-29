// r46 m8 / m12 / m17: セッションツリーの左ペイン (TimelinePanes 内)。
// daemon 側で 2 グループ (Agents / Workflows) に分けた AgentTreeGroups を
// 受け取り、以下のルールで描画する:
//
// - グループヘッダは "Agents (N live / M)" 形式。空グループはヘッダごと非表示。
// - Agents グループ (teammate と subagent を分けない) 内は、ノードを
//   active / idle / completed / unknown の 4 区画に分け (agentListSection)、
//   それぞれ折りたたみ可能に。default 開閉は active / idle = 開、
//   completed / unknown = 閉。空の区画は出さない。数十体ぶら下がって縦に
//   伸びるのを畳むための r46 m17 対応。
// - Workflows は run 単位でネスト。run ヘッダに done/total、run の下に
//   フェーズ (title + done/total)、フェーズの下に member agent を並べる。
//   フェーズ情報が取れない (run 中で state.json 未 landing) 場合は unassigned
//   バケットに直接 member を並べる。Workflows は既にフェーズ構造で
//   ネストされているため state 別サブグループ化はしない。
//
// - agy の会話は別の節で、中を Agents の区画と同じく model の見出しで分ける。
//
// ノード 1 行は [caret live-dot [effort] 経過時間 label] (DR-0020 Addendum
// 2026-11-06)。経過時間は最も大きい単位 1 つ (`28m`)。
import type {
  AgentTreeGroups,
  AgyConversationSummary,
  AgentTreeNode,
  AgentTreeWorkflowGroup,
  AgentTreeWorkflowPhase,
  SessionWorkflowStatus,
} from "@ccmsg/protocol";
import { type ComponentChildren, createContext, Fragment } from "preact";
import { useContext, useState } from "preact/hooks";
import { agyName } from "../agy-note.ts";
import { agentTimelineHref, timelineHref, type AgentRef } from "../locator.ts";
import { useSecondTick } from "../useSecondTick.ts";
import { formatCoarseDuration } from "../utils.ts";
import {
  agentEngineLabel,
  agentNodeHref,
  countPhaseErrors,
  countRunErrors,
  countRunsErrors,
  agentListSection,
  agySection,
  dotProps,
  groupAgyByModel,
  groupByModel,
  isRunLive,
  runDotProps,
  spawnModelLabel,
  type AgentListSection,
  type ModelGroup,
  type NodeStateResolver,
} from "./agent-tree-view.ts";
import {
  buildWorkflowDrilldown,
  dedupeWorkflowRunsByRunId,
  type WorkflowDrilldownAgentView,
} from "../session-status-view.ts";

/** issue 2026-07-21 (workflow TUI parity): agentId → workflow drilldown view の
 * 逆引き。同一 agentId が複数 run に出現する事はない (workflows/<runId>/ の
 * 一意 subagent id) が、pause→resume で同じ run が複数 Workflow toolUseResult
 * を持つ場合に備えて dedup 後の workflows から作る。呼び出し側 (TimelinePanes)
 * が snapshot.workflows を渡さない場合は空 Map (enrichment 無し)。 */
function buildAgentDrillLookup(
  workflows: readonly SessionWorkflowStatus[] | undefined,
): Map<string, WorkflowDrilldownAgentView> {
  const map = new Map<string, WorkflowDrilldownAgentView>();
  if (!workflows) return map;
  for (const wf of dedupeWorkflowRunsByRunId(workflows)) {
    const drill = buildWorkflowDrilldown(wf);
    if (!drill) continue;
    for (const a of drill.agents) {
      if (!map.has(a.agentId)) map.set(a.agentId, a);
    }
  }
  return map;
}

function formatTokens(tokens: number | undefined): string | null {
  if (tokens === undefined) return null;
  if (tokens < 1000) return `${tokens}`;
  return `${Math.round(tokens / 1000)}k`;
}

/** グループヘッダの「N live」に数える state。state.background 由来
 * (active/idle/spawned/running) と、workflow drilldown 由来 (running/progress)
 * を包含する。 */
const LIVE_STATES = new Set(["active", "idle", "spawned", "running", "progress"]);
function isLive(state: string): boolean {
  return LIVE_STATES.has(state);
}

// 区画の表示順。
const SECTION_ORDER: readonly AgentListSection[] = ["active", "idle", "completed", "unknown"];

// 既定で開く区画。idle は使っていないだけで生きている agent なので開く
// (kawaz 2026-11-06)。completed と unknown は畳む (r46 m17)。
const DEFAULT_OPEN_SECTIONS: ReadonlySet<AgentListSection> = new Set(["active", "idle"]);

function displayLabel(node: AgentTreeNode): string {
  return node.teammate_name ?? node.description ?? node.agent_type ?? node.agent_id;
}

/** 行の最終活動からの経過時間の基準時刻。行ごとに interval を張らず、
 * パネルが 1 本の秒 tick (応答中の経過時間と同じ更新間隔) を配る。 */
const NowContext = createContext<number>(0);

function LastActivity({ atMs }: { atMs: number | undefined }) {
  const now = useContext(NowContext);
  if (atMs === undefined) return null;
  return <span class="agent-tree-elapsed">{formatCoarseDuration(now - atMs)}</span>;
}

/** kawaz r46 mid=29: 選択中の agent TL をツリー上で識別するための現在地。
 * prop drilling (4 呼び出し経路 × 階層) を避けて context で配る。 */
const CurrentAgentContext = createContext<AgentRef | null>(null);

function isCurrentAgent(current: AgentRef | null, node: AgentTreeNode): boolean {
  if (!current) return false;
  if (node.teammate_name) return current.teammate === node.teammate_name;
  return !!node.agent_id && current.agentId === node.agent_id;
}

function Effort({ effort }: { effort: string }) {
  return <span class="agent-tree-effort">[{effort}]</span>;
}

/** model の見出しで分けた行 (Agents の区画、agy の節)。見出しは開閉しない
 * 小見出しで、分からないものは `model 不明`。 */
function ModelGroups<T>({
  groups,
  rowKey,
  renderRow,
}: {
  groups: readonly ModelGroup<T>[];
  rowKey: (item: T) => string;
  renderRow: (item: T, effort: string | undefined) => ComponentChildren;
}) {
  return (
    <>
      {groups.map((group) => (
        <li key={group.model ?? ""} class="agent-tree-model-group">
          <div class="agent-tree-model-heading">{group.model ?? "model 不明"}</div>
          <ul class="agent-tree-root">
            {group.rows.map((row) => (
              <Fragment key={rowKey(row.item)}>{renderRow(row.item, row.effort)}</Fragment>
            ))}
          </ul>
        </li>
      ))}
    </>
  );
}

function AgentTreeNodeRow({
  sid,
  node,
  workflowId,
  drillLookup,
  underModelHeading = false,
  effort,
}: {
  sid: string;
  node: AgentTreeNode;
  workflowId?: string;
  /** issue 2026-07-21 (workflow TUI parity): agentId → drilldown view lookup。
   * Workflows section の member 行にモデル名/tokens/state 注記を出すためだけに
   * 参照する (Agents section の node には無い情報)。 */
  drillLookup?: Map<string, WorkflowDrilldownAgentView>;
  /** model の見出しの下の行 (Agents の区画の最上段)。model は見出しが示すので
   * 行には出さず、`effort` を経過時間と名前の前に `[high]` の形で出す。 */
  underModelHeading?: boolean;
  effort?: string;
}) {
  const [open, setOpen] = useState(true);
  const label = displayLabel(node);
  const href = agentNodeHref(sid, node);
  const hasChildren = node.children.length > 0;
  // Drill enrichment は workflow_member (workflowId prop 経由) 限定。
  // Agents 側 node には tokens 情報が無いので drillLookup を引かない
  // (agentId 衝突は理論上無いが、責務境界を UI 側にも残す)。
  const drill = workflowId ? drillLookup?.get(node.agent_id) : undefined;
  // Timeline の 🤖 バブルと同じ `(model/effort)` の綴り。workflow member で
  // node から取れない時だけ drilldown の model を使う (effort は無い)。
  const modelDisplay = underModelHeading
    ? undefined
    : (agentEngineLabel(node) ?? (drill?.model ? spawnModelLabel(drill.model) : undefined));
  const tokensLabel = formatTokens(drill?.tokens);
  // state 注記は workflow member の drill.state (done / running / error /
  // progress / pending) だけ。teammate / agent の行は state 別の区画名が状態を
  // 示すので出さず、代わりに最終活動からの経過時間を出す。
  const stateNote = drill?.state;
  const dotState = stateNote ?? node.state;
  const current = isCurrentAgent(useContext(CurrentAgentContext), node);
  return (
    <li class="agent-tree-node" data-workflow-id={workflowId}>
      <div
        class={"agent-tree-row" + (current ? " agent-tree-row-current" : "")}
        aria-current={current ? "true" : undefined}
      >
        {hasChildren ? (
          <button
            type="button"
            class="agent-tree-caret"
            aria-expanded={open}
            aria-label={open ? "折りたたむ" : "展開する"}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "▽" : "▶"}
          </button>
        ) : (
          <span class="agent-tree-caret agent-tree-caret-empty" aria-hidden="true" />
        )}
        <span {...dotProps(dotState)} aria-hidden="true">
          ●
        </span>
        {underModelHeading && effort !== undefined ? <Effort effort={effort} /> : null}
        {workflowId ? null : <LastActivity atMs={node.last_activity_ms} />}
        <a class="agent-tree-label" href={href} title={label}>
          {label}
        </a>
        {modelDisplay ? <span class="agent-tree-model">{modelDisplay}</span> : null}
        {tokensLabel ? <span class="agent-tree-tokens">{tokensLabel} tok</span> : null}
        {stateNote ? <span class="agent-tree-state-note">{stateNote}</span> : null}
      </div>
      {hasChildren && open ? (
        <ul class="agent-tree-children">
          {node.children.map((child) => (
            <AgentTreeNodeRow
              key={child.agent_id}
              sid={sid}
              node={child}
              drillLookup={drillLookup}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** 区画ごとに分け、SECTION_ORDER の順に並べる。区画の中は渡された順のまま。
 * 空の区画は返さない。 */
function groupBySection(
  nodes: readonly AgentTreeNode[],
): Array<[AgentListSection, AgentTreeNode[]]> {
  const buckets = new Map<AgentListSection, AgentTreeNode[]>();
  for (const n of nodes) {
    const key = agentListSection(n);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(n);
    else buckets.set(key, [n]);
  }
  return SECTION_ORDER.flatMap((section): Array<[AgentListSection, AgentTreeNode[]]> => {
    const bucket = buckets.get(section);
    return bucket ? [[section, bucket]] : [];
  });
}

function StateSubgroup({
  sid,
  section,
  nodes,
}: {
  sid: string;
  section: AgentListSection;
  nodes: AgentTreeNode[];
}) {
  const isCompleted = !DEFAULT_OPEN_SECTIONS.has(section);
  const [open, setOpen] = useState(!isCompleted);
  return (
    <div class={isCompleted ? "agent-tree-completed" : "agent-tree-state-group"}>
      <button
        type="button"
        class="agent-tree-completed-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? "▽" : "▶"} {section} ({nodes.length})
      </button>
      {open ? (
        <ul class={isCompleted ? "agent-tree-root agent-tree-completed-list" : "agent-tree-root"}>
          <ModelGroups
            groups={groupByModel(nodes)}
            rowKey={(node) => node.agent_id}
            renderRow={(node, effort) => (
              <AgentTreeNodeRow sid={sid} node={node} underModelHeading effort={effort} />
            )}
          />
        </ul>
      ) : null}
    </div>
  );
}

function AgentsGroup({ sid, nodes }: { sid: string; nodes: readonly AgentTreeNode[] }) {
  if (nodes.length === 0) return null;
  const liveCount = nodes.reduce((acc, n) => acc + (isLive(n.state) ? 1 : 0), 0);
  return (
    <section class="agent-tree-group">
      <h3 class="agent-tree-group-header">
        Agents
        <span class="agent-tree-group-count">
          {" "}
          ({liveCount} live / {nodes.length})
        </span>
      </h3>
      {groupBySection(nodes).map(([section, ns]) => (
        <StateSubgroup key={section} sid={sid} section={section} nodes={ns} />
      ))}
    </section>
  );
}

/** そのセッションが始めた agy の会話 (DR-0066) の節。Agents の区画と同じく
 * model の見出し (系列名) で分け、行は `[effort] 経過時間 名前`。見出しの中は
 * effort の高い順、同じ effort の中は新しい順。点の色は区画 (`agySection`) の色。
 * 名前は TL の agy の吹き出しと同じ `agyName` で、押すとその会話の TL を開く。 */
function AgyGroup({
  sid,
  conversations,
}: {
  sid: string;
  conversations: readonly AgyConversationSummary[];
}) {
  if (conversations.length === 0) return null;
  const liveCount = conversations.filter((c) => agySection(c) !== "completed").length;
  return (
    <section class="agent-tree-group">
      <h3 class="agent-tree-group-header">
        agy
        <span class="agent-tree-group-count">
          {" "}
          ({liveCount} live / {conversations.length})
        </span>
      </h3>
      <ul class="agent-tree-root">
        <ModelGroups
          groups={groupAgyByModel(conversations)}
          rowKey={(c) => c.agyid}
          renderRow={(c, effort) => <AgyRow sid={sid} conversation={c} effort={effort} />}
        />
      </ul>
    </section>
  );
}

function AgyRow({
  sid,
  conversation: c,
  effort,
}: {
  sid: string;
  conversation: AgyConversationSummary;
  effort: string | undefined;
}) {
  const here = useContext(CurrentAgentContext)?.agyid === c.agyid;
  const lastAt = Date.parse(c.last_at);
  return (
    <li class="agent-tree-node">
      <div
        class={"agent-tree-row" + (here ? " agent-tree-row-current" : "")}
        aria-current={here ? "true" : undefined}
      >
        <span class="agent-tree-caret agent-tree-caret-empty" aria-hidden="true" />
        <span {...dotProps(agySection(c))} aria-hidden="true">
          ●
        </span>
        {effort !== undefined ? <Effort effort={effort} /> : null}
        <LastActivity atMs={Number.isNaN(lastAt) ? undefined : lastAt} />
        <a
          class="agent-tree-label"
          href={agentTimelineHref(sid, { agyid: c.agyid })}
          title={c.agyid}
        >
          {agyName(c.agyid)}
        </a>
      </div>
    </li>
  );
}

/** member 行の state 表示と同じ優先順位 (drilldown 由来 → node.state) を
 * 祖先行の error 集計にも使うための resolver。 */
function makeStateResolver(
  drillLookup: Map<string, WorkflowDrilldownAgentView> | undefined,
): NodeStateResolver {
  return (node) => drillLookup?.get(node.agent_id)?.state ?? node.state;
}

/** 子孫に error がいることを畳んだ祖先行で示すバッジ (kawaz r99 m34)。 */
function ErrorBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span class="agent-tree-error-badge" title={`配下に error の agent が ${count} 件`}>
      ⚠ {count}
    </span>
  );
}

function WorkflowPhaseRow({
  sid,
  phase,
  workflowId,
  drillLookup,
}: {
  sid: string;
  phase: AgentTreeWorkflowPhase;
  workflowId: string;
  drillLookup?: Map<string, WorkflowDrilldownAgentView>;
}) {
  // kawaz r46 mid=27: workflow 配下は内部含めて default 全閉
  const [open, setOpen] = useState(false);
  // issue 2026-07-21 (#3): 宣言済みだが member 0 & total 0 の phase は「未開始」
  // として淡色表示 (index + title、TUI の「3 Finalize」形式)。members が居るが
  // 未 done は running 側なので dim にしない (done < total は進行中)。
  const isEmpty = phase.members.length === 0 && phase.total === 0;
  const errorCount = countPhaseErrors(phase, makeStateResolver(drillLookup));
  const cls =
    "agent-tree-phase" +
    (isEmpty ? " agent-tree-phase-empty" : "") +
    (errorCount > 0 ? " agent-tree-has-error" : "");
  return (
    <li class={cls}>
      <div class="agent-tree-phase-row">
        {isEmpty ? (
          <span class="agent-tree-caret agent-tree-caret-empty" aria-hidden="true" />
        ) : (
          <button
            type="button"
            class="agent-tree-caret"
            aria-expanded={open}
            aria-label={open ? "折りたたむ" : "展開する"}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "▽" : "▶"}
          </button>
        )}
        <span class="agent-tree-phase-index">{phase.index}</span>
        <span class="agent-tree-phase-title">{phase.title}</span>
        <ErrorBadge count={errorCount} />
        {isEmpty ? null : (
          <span class="agent-tree-phase-progress">
            {/* kawaz r46 mid=27: 全完了は頭に ✓ */}
            {phase.done >= phase.total && phase.total > 0 ? "✓ " : ""}
            {phase.done}/{phase.total}
          </span>
        )}
      </div>
      {open && phase.members.length > 0 ? (
        <ul class="agent-tree-children">
          {phase.members.map((m) => (
            <AgentTreeNodeRow
              key={m.agent_id}
              sid={sid}
              node={m}
              workflowId={workflowId}
              drillLookup={drillLookup}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function WorkflowRunRow({
  sid,
  run,
  drillLookup,
}: {
  sid: string;
  run: AgentTreeWorkflowGroup;
  drillLookup?: Map<string, WorkflowDrilldownAgentView>;
}) {
  // kawaz r46 mid=27: workflow 配下は内部含めて default 全閉
  const [open, setOpen] = useState(false);
  // run 単位の走行状態。判定は WorkflowsGroup の live/完了 振り分けと同じ式で、
  // 畳んだ run 行だけを見ても走行中か完了かが分かるようにする。
  const errorCount = countRunErrors(run, makeStateResolver(drillLookup));
  return (
    <li class={"agent-tree-workflow-run" + (errorCount > 0 ? " agent-tree-has-error" : "")}>
      <div class="agent-tree-workflow-run-row">
        <button
          type="button"
          class="agent-tree-caret"
          aria-expanded={open}
          aria-label={open ? "折りたたむ" : "展開する"}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "▽" : "▶"}
        </button>
        <span {...runDotProps(run, errorCount)} aria-hidden="true">
          ●
        </span>
        <span class="agent-tree-workflow-run-id" title={run.workflow_id}>
          {run.workflow_id}
        </span>
        <ErrorBadge count={errorCount} />
        <span class="agent-tree-workflow-run-progress">
          {/* kawaz r46 mid=27: 全完了は頭に ✓ */}
          {run.done >= run.total && run.total > 0 ? "✓ " : ""}
          {run.done}/{run.total}
        </span>
      </div>
      {open ? (
        <ul class="agent-tree-children">
          {run.phases.map((p) => (
            <WorkflowPhaseRow
              key={p.index}
              sid={sid}
              phase={p}
              workflowId={run.workflow_id}
              drillLookup={drillLookup}
            />
          ))}
          {run.unassigned.length > 0 ? (
            <li class="agent-tree-phase agent-tree-phase-unassigned">
              <div class="agent-tree-phase-row">
                <span class="agent-tree-caret agent-tree-caret-empty" aria-hidden="true" />
                <span class="agent-tree-phase-title">(phase 未確定)</span>
              </div>
              <ul class="agent-tree-children">
                {run.unassigned.map((m) => (
                  <AgentTreeNodeRow
                    key={m.agent_id}
                    sid={sid}
                    node={m}
                    workflowId={run.workflow_id}
                    drillLookup={drillLookup}
                  />
                ))}
              </ul>
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  );
}

function WorkflowsGroup({
  sid,
  runs,
  drillLookup,
}: {
  sid: string;
  runs: readonly AgentTreeWorkflowGroup[];
  drillLookup?: Map<string, WorkflowDrilldownAgentView>;
}) {
  const [showCompleted, setShowCompleted] = useState(false);
  if (runs.length === 0) return null;
  const liveRuns: AgentTreeWorkflowGroup[] = [];
  const completedRuns: AgentTreeWorkflowGroup[] = [];
  for (const r of runs) {
    (isRunLive(r) ? liveRuns : completedRuns).push(r);
  }
  return (
    <section class="agent-tree-group">
      <h3 class="agent-tree-group-header">
        Workflows
        <span class="agent-tree-group-count">
          {" "}
          ({liveRuns.length} live / {runs.length})
        </span>
        <ErrorBadge count={countRunsErrors(runs, makeStateResolver(drillLookup))} />
      </h3>
      {liveRuns.length > 0 ? (
        <ul class="agent-tree-root">
          {liveRuns.map((r) => (
            <WorkflowRunRow key={r.workflow_id} sid={sid} run={r} drillLookup={drillLookup} />
          ))}
        </ul>
      ) : null}
      {completedRuns.length > 0 ? (
        <div class="agent-tree-completed">
          <button
            type="button"
            class="agent-tree-completed-toggle"
            aria-expanded={showCompleted}
            onClick={() => setShowCompleted((v) => !v)}
          >
            {showCompleted ? "▽" : "▶"} 完了 ({completedRuns.length})
          </button>
          {/* 完了 run はデフォルト非表示なので、error を含む run があることは
              トグルの隣に出さないと畳んだ状態で気づけない。 */}
          <ErrorBadge count={countRunsErrors(completedRuns, makeStateResolver(drillLookup))} />
          {showCompleted ? (
            <ul class="agent-tree-root agent-tree-completed-list">
              {completedRuns.map((r) => (
                <WorkflowRunRow key={r.workflow_id} sid={sid} run={r} drillLookup={drillLookup} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function AgentTreePanel({
  sid,
  tree,
  workflows,
  agyConversations,
  currentAgent,
}: {
  sid: string;
  tree: AgentTreeGroups;
  /** そのセッションが始めた agy の会話 (session_status の `agy_conversations`)。 */
  agyConversations?: readonly AgyConversationSummary[];
  /** issue 2026-07-21 (workflow TUI parity): Status タブの workflow drilldown と
   * 同じ SessionWorkflowStatus[] を渡すと、workflow member 行に model / tokens /
   * state 注記が付く (無ければ従来通り [dot label] だけ)。 */
  workflows?: readonly SessionWorkflowStatus[];
  /** kawaz r46 mid=29: 選択中の agent TL (locator の AgentRef)。一致する
   * ノード行がハイライトされる。 */
  currentAgent?: AgentRef | null;
}) {
  const drillLookup = buildAgentDrillLookup(workflows);
  const now = useSecondTick();
  const onMain = !currentAgent;
  return (
    <CurrentAgentContext.Provider value={currentAgent ?? null}>
      <NowContext.Provider value={now}>
        <div class="agent-tree-panel">
          {/* kawaz r76 m59: ツリーはセッションが生やした agent しか並べておらず、
           * agent TL からセッション自身の TL へ戻る導線がツリー側に無かった。
           * 先頭にセッション自身の行を置き、他の行と同じ選択ハイライト規則
           * (agent 未選択 = ここが current) で現在地も示す。 */}
          <ul class="agent-tree-root agent-tree-self">
            <li class="agent-tree-node">
              <div
                class={"agent-tree-row" + (onMain ? " agent-tree-row-current" : "")}
                aria-current={onMain ? "true" : undefined}
              >
                {/* kawaz r99m36: main はグループ見出しと同レベルの単独行なので
                 * caret/dot のスペーサを置かず左端に揃える (agent 行との整列
                 * ではなく見出しとの整列が正)。 */}
                <a
                  class="agent-tree-label"
                  href={timelineHref(sid)}
                  title="このセッション自身の TL"
                >
                  main
                </a>
              </div>
            </li>
          </ul>
          <AgentsGroup sid={sid} nodes={tree.agents} />
          <WorkflowsGroup sid={sid} runs={tree.workflows} drillLookup={drillLookup} />
          <AgyGroup sid={sid} conversations={agyConversations ?? []} />
        </div>
      </NowContext.Provider>
    </CurrentAgentContext.Provider>
  );
}
