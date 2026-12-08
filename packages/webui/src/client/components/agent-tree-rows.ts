// エージェントツリー (DR-0072) の行の構築。main を根とした 1 本の木に、agent
// (teammate・subagent・fork)・workflow の run と phase と member・agy の会話・
// agy の子孫を配置し、各層を 1 つの規則で並べる。行の描画は AgentTreePanel.tsx。
// JSX を含まない純関数なので bun test から直接呼び出せる。
import type {
  AgentTreeGroups,
  AgentTreeNode,
  AgentTreeWorkflowGroup,
  AgentTreeWorkflowPhase,
  AgyConversationSummary,
  AgyDescendant,
  SessionStatusSnapshot,
} from "@ccmsg/protocol";
import { agyIdParts } from "@ccmsg/protocol";
import { agyName } from "../agy-note.ts";
import { agentTimelineHref, timelineHref, type AgentRef } from "../locator.ts";
import { buildWorkflowDrilldown, dedupeWorkflowRunsByRunId } from "../session-status-view.ts";
import {
  WORKING_STATES,
  agentNodeHref,
  countNodeErrors,
  countPhaseErrors,
  countRunErrors,
  dotProps,
  isRunLive,
  type NodeStateResolver,
  runDotProps,
} from "./agent-tree-view.ts";

/** model の系統 (DR-0072 §4 の表の順)。tier ごとに claude → gemini → codex。
 * 新しい model が出るたびに更新する。 */
export const MODEL_FAMILIES = [
  "mythos",
  "fable",
  "carbon",
  "astra",
  "opus",
  "neon",
  "sol",
  "sonnet",
  "hydrogen",
  "luna",
  "haiku",
] as const;

/** effort の高い順。 */
const EFFORTS = ["max", "xhigh", "high", "medium", "low"];

/** idle が inactive になるまでの時間 (DR-0072 §5)。 */
export const IDLE_INACTIVE_MS = 30 * 60 * 1000;

/** 行に表示する model: model の id を `-` で分けた語に §4 の表の系統の名前と同じ
 * 語があればその系統、無ければ id のまま (DR-0072 §12)。末尾の `[1m]` は語に
 * 含めない。meta.json の `inherit` は model として扱わない。 */
export function modelFamily(id: string | undefined): string | undefined {
  if (id === undefined || id === "" || id === "inherit") return undefined;
  const words = id.replace(/\[[^\]]*\]$/, "").split("-");
  return MODEL_FAMILIES.find((family) => words.includes(family)) ?? id;
}

/** 並びの model の順: 表の系統はその順、系統を読み取れない id はその後、
 * model が分からないものは最後。 */
function modelRank(model: string | undefined): number {
  if (model === undefined) return MODEL_FAMILIES.length + 1;
  const rank = MODEL_FAMILIES.findIndex((family) => family === model);
  return rank === -1 ? MODEL_FAMILIES.length : rank;
}

/** 並びの effort の順: 高い順、分からないものは同じ model の中で最後
 * (DR-0072 §11)。 */
function effortRank(effort: string | undefined): number {
  const rank = effort === undefined ? -1 : EFFORTS.indexOf(effort);
  return rank === -1 ? EFFORTS.length : rank;
}

/** 行が inactive かを決める状態: 動いている、idle (`at` からの経過で決まる)、
 * 終わった (分からない state を含む)。 */
export type Activity = "working" | "idle" | "ended";

/** 点 (statusdot) の class と色。 */
export type DotView = { class: string; style?: string };

/** `{statusdot} [{model}/{effort}] {dur} {name}` の形の行 (DR-0072 §2):
 * main・agent・agy の会話・agy の子孫。 */
export interface AgentRowView {
  kind: "main" | "agent" | "agy" | "agy_child";
  key: string;
  dot: DotView;
  /** 系統の名前 (`opus`) か、系統を読み取れない id。分からなければ無し。 */
  model: string | undefined;
  effort: string | undefined;
  /** 最後に動いた時刻 (ms)。 */
  at: number | undefined;
  name: string;
  href: string;
  /** fork で起こした agent (DR-0072 §6)。 */
  fork: boolean;
  /** 選択中の TL の行。 */
  current: boolean;
  activity: Activity;
  children: TreeRowView[];
}

/** workflow の run の行: run 名と進行状況 (agent ではないため model を持たない)。 */
export interface RunRowView {
  kind: "run";
  key: string;
  dot: DotView;
  name: string;
  done: number;
  total: number;
  errorCount: number;
  at: number | undefined;
  /** run が終了している。 */
  ended: boolean;
  children: TreeRowView[];
}

/** workflow の phase の行: index と title と進行状況。phase の決まっていない
 * member の組は `index` を持たない。 */
export interface PhaseRowView {
  kind: "phase";
  key: string;
  index?: number;
  title: string;
  done: number;
  total: number;
  errorCount: number;
  /** 宣言済みで、まだ member も数も無い phase。 */
  empty: boolean;
  /** phase の run が終了している。 */
  runEnded: boolean;
  at: number | undefined;
  children: TreeRowView[];
}

export type TreeRowView = AgentRowView | RunRowView | PhaseRowView;

/** idle として 30 分の規則に掛ける state。pending はまだ始まっていない
 * workflow の member。 */
const IDLE_STATES = new Set(["idle", "pending"]);

function activityOf(state: string): Activity {
  if (WORKING_STATES.has(state)) return "working";
  if (IDLE_STATES.has(state)) return "idle";
  return "ended";
}

/** 行が inactive か (DR-0072 §5): 終わったもの・分からない state・最後に動いて
 * から 30 分以上たった idle・時刻の無い idle。run は終了したもの、phase は
 * 終了した run のもの (動作中の run の phase は、未開始でも inactive でない)。 */
export function isInactive(row: TreeRowView, now: number): boolean {
  switch (row.kind) {
    case "run":
      return row.ended;
    case "phase":
      return row.runEnded;
    default:
      if (row.activity === "working") return false;
      if (row.activity === "ended") return true;
      return row.at === undefined || now - row.at >= IDLE_INACTIVE_MS;
  }
}

/** 木の行のうち、時刻 `now` で inactive な行の key。inactive の判定のみが
 * 時刻に依存し、並びと表示と数はこの集合から決める。 */
export function inactiveKeys(rows: readonly TreeRowView[], now: number): Set<string> {
  const keys = new Set<string>();
  const walk = (list: readonly TreeRowView[]): void => {
    for (const row of list) {
      if (isInactive(row, now)) keys.add(row.key);
      walk(row.children);
    }
  };
  walk(rows);
  return keys;
}

/** 子孫に inactive でない行があるか。 */
function hasLiveDescendant(row: TreeRowView, inactive: ReadonlySet<string>): boolean {
  return row.children.some(
    (child) => !inactive.has(child.key) || hasLiveDescendant(child, inactive),
  );
}

/** 行か子孫が選択中の TL の行か。 */
function holdsCurrent(row: TreeRowView): boolean {
  return (
    (row.kind !== "run" && row.kind !== "phase" && row.current) || row.children.some(holdsCurrent)
  );
}

/** 行を表示するか: inactive を表示する時、inactive でない時、inactive でない
 * 子孫を持つ時 (DR-0072 §5)、選択中の TL の行かその祖先の時。表示しない行の
 * 子孫も表示しない。 */
export function isShown(
  row: TreeRowView,
  inactive: ReadonlySet<string>,
  showInactive: boolean,
): boolean {
  return (
    showInactive || !inactive.has(row.key) || hasLiveDescendant(row, inactive) || holdsCurrent(row)
  );
}

/** 見出しの数 (DR-0072 §9): agent の形の行 (agent・fork・member・agy の会話・
 * agy の子孫) のうち、inactive でないもの (live) と全部 (total)。run と phase
 * の行は数えない。 */
export function countRows(
  rows: readonly TreeRowView[],
  inactive: ReadonlySet<string>,
): { live: number; total: number } {
  let live = 0;
  let total = 0;
  const walk = (list: readonly TreeRowView[]): void => {
    for (const row of list) {
      if (row.kind !== "run" && row.kind !== "phase") {
        total++;
        if (!inactive.has(row.key)) live++;
      }
      walk(row.children);
    }
  };
  walk(rows);
  return { live, total };
}

/** 各層の並び (DR-0072 §4): agent の形の行を model の tier → effort の高い順
 * → inactive でないもの → 最後に動いた時刻の新しい順で並べ、その後に run と
 * phase の行を最後に動いた時刻の新しい順で並べる (追加の決定 1)。同じ順位は
 * 渡された順 (daemon の並び) のまま。 */
export function sortLayer(
  rows: readonly TreeRowView[],
  inactive: ReadonlySet<string>,
): TreeRowView[] {
  const agentRows = rows.filter(
    (row): row is AgentRowView => row.kind !== "run" && row.kind !== "phase",
  );
  const workflowRows = rows.filter((row) => row.kind === "run" || row.kind === "phase");
  const byTime = (a: TreeRowView, b: TreeRowView): number => {
    if (a.at === undefined || b.at === undefined) {
      return Number(a.at === undefined) - Number(b.at === undefined);
    }
    return b.at - a.at;
  };
  const sortedAgents = agentRows.toSorted((a, b) => {
    const byModel =
      modelRank(a.model) - modelRank(b.model) ||
      (modelRank(a.model) === MODEL_FAMILIES.length &&
      a.model !== undefined &&
      b.model !== undefined
        ? a.model.localeCompare(b.model)
        : 0);
    if (byModel !== 0) return byModel;
    const byEffort = effortRank(a.effort) - effortRank(b.effort);
    if (byEffort !== 0) return byEffort;
    const byInactive = Number(inactive.has(a.key)) - Number(inactive.has(b.key));
    if (byInactive !== 0) return byInactive;
    return byTime(a, b);
  });
  return [...sortedAgents, ...workflowRows.toSorted(byTime)];
}

/** 木の全部の層を並べ直したもの。 */
export function sortTree(
  rows: readonly TreeRowView[],
  inactive: ReadonlySet<string>,
): TreeRowView[] {
  return sortLayer(rows, inactive).map((row) => ({
    ...row,
    children: sortTree(row.children, inactive),
  }));
}

/** agent の名前 (DR-0025 §6): teammate の名前、無ければ description、無ければ
 * agent の種類、無ければ agent id。 */
export function agentName(node: AgentTreeNode): string {
  return node.teammate_name ?? node.description ?? node.agent_type ?? node.agent_id;
}

/** fork で起こした agent か (DR-0072 §6、meta.json の `agentType: "fork"`)。 */
export function isFork(node: AgentTreeNode): boolean {
  return node.agent_type === "fork";
}

function isCurrentAgent(current: AgentRef | null, node: AgentTreeNode): boolean {
  if (current === null) return false;
  if (node.teammate_name !== undefined) return current.teammate === node.teammate_name;
  return node.agent_id !== "" && current.agentId === node.agent_id;
}

/** 木の材料: セッションの状態、セッションの最後の活動の時刻、選択中の TL。 */
export interface AgentTreeInput {
  sid: string;
  status: SessionStatusSnapshot | undefined;
  /** セッションの最後の活動 (ISO)。 */
  lastActivityAt?: string;
  current: AgentRef | null;
}

/** workflow の member の掘り下げの state と model (state json / journal)。 */
interface MemberDrill {
  state: string;
  model?: string;
}

function memberDrills(status: SessionStatusSnapshot | undefined): Map<string, MemberDrill> {
  const map = new Map<string, MemberDrill>();
  for (const wf of dedupeWorkflowRunsByRunId(status?.workflows ?? [])) {
    for (const a of buildWorkflowDrilldown(wf)?.agents ?? []) {
      if (!map.has(a.agentId)) {
        map.set(a.agentId, {
          state: a.state,
          ...(a.model !== undefined ? { model: a.model } : {}),
        });
      }
    }
  }
  return map;
}

function parseTime(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : at;
}

/** model の id の末尾の effort (agy の model の名前、`gemini-4-neon-high`)。 */
function idEffort(id: string | undefined): string | undefined {
  return id === undefined ? undefined : agyIdParts(id)?.effort;
}

/** main を根とした木 (DR-0072 §3): 根の main の行と、その下の各層。各層の並びは
 * sortTree で決める (時刻で変わる inactive を並びに使うため、描画の時刻で並べる)。 */
export function buildAgentTree(input: AgentTreeInput): AgentRowView {
  const { sid, status, current } = input;
  const tree: AgentTreeGroups = status?.agent_tree ?? { agents: [], workflows: [] };
  const drills = memberDrills(status);
  const resolveState: NodeStateResolver = (node) => drills.get(node.agent_id)?.state ?? node.state;
  /** agent id → その agent の行 (agy の会話と run を配置する親)。 */
  const agentRows = new Map<string, AgentRowView>();

  const turn = status?.turn?.state;
  const main: AgentRowView = {
    kind: "main",
    key: "main",
    dot: dotProps(turn === "responding" ? "active" : turn === "idle" ? "idle" : "unknown"),
    model: modelFamily(status?.context?.model),
    effort: status?.context?.effort,
    at: parseTime(input.lastActivityAt),
    name: "main",
    href: timelineHref(sid),
    fork: false,
    current: current === null,
    activity: turn === "responding" ? "working" : "idle",
    children: [],
  };

  const agentRow = (node: AgentTreeNode, parent: AgentRowView): AgentRowView => {
    const drill = drills.get(node.agent_id);
    const state = drill?.state ?? node.state;
    const fork = isFork(node);
    // fork の transcript に assistant 行がまだ無い間は、親の model と effort
    // (DR-0072 §13)。
    const inherited = fork && node.running_model === undefined;
    const model = inherited
      ? parent.model
      : modelFamily(node.running_model ?? node.model ?? drill?.model);
    const effort = inherited
      ? parent.effort
      : node.running_model !== undefined
        ? node.effort
        : undefined;
    const row: AgentRowView = {
      kind: "agent",
      key: `agent:${node.agent_id}`,
      dot: dotProps(state),
      model: model,
      effort: effort,
      at: node.last_activity_ms,
      name: agentName(node),
      href: agentNodeHref(sid, node),
      fork,
      current: isCurrentAgent(current, node),
      activity: activityOf(state),
      children: [],
    };
    agentRows.set(node.agent_id, row);
    row.children = node.children.map((child) => agentRow(child, row));
    return row;
  };

  main.children = tree.agents.map((node) => agentRow(node, main));

  const phaseRow = (
    run: AgentTreeWorkflowGroup,
    phase: AgentTreeWorkflowPhase | undefined,
    members: readonly AgentTreeNode[],
    parent: AgentRowView,
  ): PhaseRowView => {
    const children = members.map((m) => agentRow(m, parent));
    const at = children.reduce<number | undefined>(
      (latest, c) =>
        c.at !== undefined && (latest === undefined || c.at > latest) ? c.at : latest,
      undefined,
    );
    if (phase === undefined) {
      return {
        kind: "phase",
        key: `phase:${run.workflow_id}:unassigned`,
        title: "(phase 未確定)",
        done: members.filter((m) => resolveState(m) === "done").length,
        total: members.length,
        errorCount: countNodeErrors(members, resolveState),
        empty: false,
        runEnded: !isRunLive(run),
        at: at,
        children,
      };
    }
    return {
      kind: "phase",
      key: `phase:${run.workflow_id}:${String(phase.index)}`,
      index: phase.index,
      title: phase.title,
      done: phase.done,
      total: phase.total,
      errorCount: countPhaseErrors(phase, resolveState),
      empty: phase.members.length === 0 && phase.total === 0,
      runEnded: !isRunLive(run),
      at: at,
      children,
    };
  };

  for (const run of tree.workflows) {
    const parent =
      (run.parent_agent_id !== undefined ? agentRows.get(run.parent_agent_id) : undefined) ?? main;
    const errorCount = countRunErrors(run, resolveState);
    const runRow: RunRowView = {
      kind: "run",
      key: `run:${run.workflow_id}`,
      dot: runDotProps(run, errorCount),
      name: run.workflow_id,
      done: run.done,
      total: run.total,
      errorCount,
      at: run.last_activity_ms,
      ended: !isRunLive(run),
      children: [
        ...run.phases.map((phase) => phaseRow(run, phase, phase.members, parent)),
        ...(run.unassigned.length > 0 ? [phaseRow(run, undefined, run.unassigned, parent)] : []),
      ],
    };
    parent.children.push(runRow);
  }

  for (const conversation of status?.agy_conversations ?? []) {
    const parent =
      (conversation.agent_id !== undefined ? agentRows.get(conversation.agent_id) : undefined) ??
      main;
    parent.children.push(agyRow(sid, conversation, current));
  }

  return main;
}

/** agy の会話の行 (DR-0072 §7・§14): 結果の無い依頼があれば動いている、
 * プロセスだけが居れば idle、プロセスが無ければ inactive。名前は description、
 * 無ければ `agyid:<先頭 8 字>`。 */
function agyRow(sid: string, c: AgyConversationSummary, current: AgentRef | null): AgentRowView {
  const activity: Activity = c.pending > 0 ? "working" : c.process === "running" ? "idle" : "ended";
  return {
    kind: "agy",
    key: `agy:${c.agyid}`,
    dot: dotProps(activity === "working" ? "active" : activity === "idle" ? "idle" : "completed"),
    model: modelFamily(c.model),
    effort: idEffort(c.model) ?? c.effort,
    at: parseTime(c.last_at),
    name: c.description ?? agyName(c.agyid),
    href: agentTimelineHref(sid, { agyid: c.agyid }),
    fork: false,
    current: current?.agyid === c.agyid,
    activity,
    children: (c.descendants ?? []).map((d) =>
      agyChildRow(sid, d, c.process === "running", current),
    ),
  };
}

/** agy の子が動いているか (DR-0072 §15): 子は根の会話のプロセスの中で動くので、
 * 根のプロセスが居て、子が kill されておらず、子の transcript の最後の行が turn
 * の途中のもの。 */
function agyChildActivity(d: AgyDescendant, rootRunning: boolean): Activity {
  if (d.state === "SUBAGENT_STATE_KILLED") return "ended";
  return rootRunning && d.in_turn ? "working" : "idle";
}

/** agy の子孫の行 (DR-0072 §8・§15): 名前は `role`、model と effort は子の
 * transcript の model。 */
function agyChildRow(
  sid: string,
  d: AgyDescendant,
  rootRunning: boolean,
  current: AgentRef | null,
): AgentRowView {
  const activity = agyChildActivity(d, rootRunning);
  return {
    kind: "agy_child",
    key: `agy:${d.agyid}`,
    dot: dotProps(activity === "working" ? "active" : activity === "idle" ? "idle" : "killed"),
    model: modelFamily(d.model),
    effort: idEffort(d.model),
    at: parseTime(d.last_at),
    name: d.role ?? agyName(d.agyid),
    href: agentTimelineHref(sid, { agyid: d.agyid }),
    fork: false,
    current: current?.agyid === d.agyid,
    activity,
    children: d.children.map((child) => agyChildRow(sid, child, rootRunning, current)),
  };
}

/** `[opus/high]`、effort が分からなければ `[opus]`、model が分からなければ
 * `[?]` (DR-0072 §2・§11)。 */
export function engineText(row: AgentRowView): string {
  if (row.model === undefined) return "[?]";
  return row.effort !== undefined ? `[${row.model}/${row.effort}]` : `[${row.model}]`;
}
