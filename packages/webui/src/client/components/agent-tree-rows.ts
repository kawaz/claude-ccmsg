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
  isErrorState,
  isRunLive,
  type NodeStateResolver,
  runDotProps,
} from "./agent-tree-view.ts";

/** model の提供元。ラベルの先頭のアイコンで表す (DR-0072 §2)。 */
export type Vendor = "claude" | "gemini" | "codex";

/** model の tier (1 が最も強い)。ラベルの色相で表し、並びの 2 番目のキー
 * (DR-0072 §2・§4)。 */
export type Tier = 1 | 2 | 3 | 4;

/** model の系統の表 (DR-0072 §4 の表の順)。tier ごとに claude → gemini →
 * codex。新しい model が出るたびに更新する。 */
const MODEL_FAMILY_TABLE: readonly { name: string; tier: Tier; vendor: Vendor }[] = [
  { name: "mythos", tier: 1, vendor: "claude" },
  { name: "fable", tier: 1, vendor: "claude" },
  { name: "carbon", tier: 1, vendor: "gemini" },
  { name: "astra", tier: 1, vendor: "codex" },
  { name: "opus", tier: 2, vendor: "claude" },
  { name: "neon", tier: 2, vendor: "gemini" },
  { name: "sol", tier: 2, vendor: "codex" },
  { name: "sonnet", tier: 3, vendor: "claude" },
  { name: "hydrogen", tier: 3, vendor: "gemini" },
  { name: "luna", tier: 3, vendor: "codex" },
  { name: "haiku", tier: 4, vendor: "claude" },
];

/** model の系統の名前 (DR-0072 §4 の表の順)。 */
export const MODEL_FAMILIES: readonly string[] = MODEL_FAMILY_TABLE.map((f) => f.name);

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

/** model の id の先頭の語が示す提供元 (`claude-opus-5-5`、`gemini-4-neon-high`、
 * `gpt-6-sol`)。 */
const ID_PREFIX_VENDORS: ReadonlyMap<string, Vendor> = new Map([
  ["claude", "claude"],
  ["gemini", "gemini"],
  ["gpt", "codex"],
]);

/** model の id の提供元: id の先頭の語、無ければ系統の表の提供元。どちらでも
 * 決まらない id と、model の無い場合は無し (呼び出し側が行の種類で決める)。 */
export function modelVendor(id: string | undefined): Vendor | undefined {
  if (id === undefined) return undefined;
  const byPrefix = ID_PREFIX_VENDORS.get(id.split("-")[0] ?? "");
  if (byPrefix !== undefined) return byPrefix;
  const family = modelFamily(id);
  return MODEL_FAMILY_TABLE.find((f) => f.name === family)?.vendor;
}

/** 行の model の tier。系統を読み取れない id と、model が分からない行は無し
 * (ラベルの色は中立、並びは tier の後ろ)。 */
export function modelTier(model: string | undefined): Tier | undefined {
  return MODEL_FAMILY_TABLE.find((f) => f.name === model)?.tier;
}

/** ラベルに表示する model の名前で、短くするもの (title には完全な名前)。 */
const MODEL_LABELS: ReadonlyMap<string, string> = new Map([["hydrogen", "hydro"]]);

/** ラベルに表示する model の名前の文字数の上限: 系統の表の表示名の最長の文字数。 */
export const MODEL_LABEL_MAX_CHARS = Math.max(
  ...MODEL_FAMILIES.map((family) => (MODEL_LABELS.get(family) ?? family).length),
);

/** ラベルに表示する model の名前: 系統の名前 (`hydrogen` は `hydro`)、系統を
 * 読み取れない id は上限の文字数まで (超える分は `…` で切る)、model が分からな
 * ければ `?` (DR-0072 §2)。完全な名前は `engineTitle`。 */
export function modelLabel(model: string | undefined): string {
  if (model === undefined) return "?";
  const label = MODEL_LABELS.get(model) ?? model;
  return label.length > MODEL_LABEL_MAX_CHARS
    ? `${label.slice(0, MODEL_LABEL_MAX_CHARS - 1)}…`
    : label;
}

/** ラベルが表す model と effort の完全な表記 (`hydrogen / high`)。ラベルの
 * title と、名前のリンクの title に出す。 */
export function engineTitle(row: {
  model: string | undefined;
  effort: string | undefined;
}): string {
  return `${row.model ?? "?"}${row.effort !== undefined ? ` / ${row.effort}` : ""}`;
}

/** effort の目盛りの点灯数 (low 1 〜 max 5)。effort が分からなければ無し
 * (目盛りを表示しない)。 */
export function effortLevel(effort: string | undefined): number | undefined {
  const rank = effort === undefined ? -1 : EFFORTS.indexOf(effort);
  return rank === -1 ? undefined : EFFORTS.length - rank;
}

/** 並びの tier の順: tier の順、系統を読み取れない id と model が分からない
 * ものはその後。 */
function tierRank(model: string | undefined): number {
  return modelTier(model) ?? 5;
}

/** 並びの model の順: 表の系統はその順、系統を読み取れない id はその後、
 * model が分からないものは最後。 */
function modelRank(model: string | undefined): number {
  if (model === undefined) return MODEL_FAMILIES.length + 1;
  const rank = MODEL_FAMILIES.indexOf(model);
  return rank === -1 ? MODEL_FAMILIES.length : rank;
}

/** 並びの effort の順: 高い順、分からないものは同じ tier の中で最後
 * (DR-0072 §4・§11)。 */
function effortRank(effort: string | undefined): number {
  const rank = effort === undefined ? -1 : EFFORTS.indexOf(effort);
  return rank === -1 ? EFFORTS.length : rank;
}

/** 行が inactive かを決める状態: 動いている、idle (`at` からの経過で決まる)、
 * 終わった (分からない state を含む)。 */
export type Activity = "working" | "idle" | "ended";

/** 点 (statusdot) の class と色 (workflow の run の行)。 */
export type DotView = { class: string; style?: string };

/** 終わった state (DR-0072 §5 の「終わったもの」)。分からない state は含めない。 */
const ENDED_STATES = new Set(["completed", "done", "stopped", "killed", "failed", "error"]);

/** 行が終わったか: 終わっていない、終わった、error / failed で終わった。終わった
 * 行のラベルは tier と effort によらず灰色で、model の名前と行の名前に打ち消し線を
 * 付ける。error / failed の行は model の名前と名前の文字色を赤にする (DR-0072
 * §2)。並びでは終わった行を最後の段に置く (§4)。 */
export type RowEnd = "none" | "ended" | "error";

function endOf(state: string): RowEnd {
  if (isErrorState(state)) return "error";
  return ENDED_STATES.has(state) ? "ended" : "none";
}

/** `{ラベル} {dur} {fork の印} {name}` の形の行 (DR-0072 §2): main・agent・agy の
 * 会話・agy の子孫。ラベルは提供元のアイコン・model・effort の目盛りをまとめた
 * もの。 */
export interface AgentRowView {
  kind: "main" | "agent" | "agy" | "agy_child";
  key: string;
  /** 系統の名前 (`opus`) か、系統を読み取れない id。分からなければ無し。 */
  model: string | undefined;
  effort: string | undefined;
  /** 提供元。model が分からない行も必ず決まる。 */
  vendor: Vendor;
  end: RowEnd;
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

/** 行が agent の形の行 (run と phase 以外) か。 */
export function isAgentRow(row: TreeRowView): row is AgentRowView {
  return row.kind !== "run" && row.kind !== "phase";
}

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
  return (isAgentRow(row) && row.current) || row.children.some(holdsCurrent);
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
      if (isAgentRow(row)) {
        total++;
        if (!inactive.has(row.key)) live++;
      }
      walk(row.children);
    }
  };
  walk(rows);
  return { live, total };
}

/** 子孫の agent の形の行のうち、inactive でないもの (active) と inactive のもの
 * (inactive) の数。 */
export interface DescendantCount {
  active: number;
  inactive: number;
}

/** 子孫の数 (DR-0072 §2): 子孫 (子・孫…) の agent の形の行を、inactive でないもの
 * と inactive のものに分けて数える。run と phase の行は数えない。表示しない行も
 * 数える (数は inactive を表示するかによらない)。 */
export function descendantCount(row: TreeRowView, inactive: ReadonlySet<string>): DescendantCount {
  const count = { active: 0, inactive: 0 };
  const walk = (list: readonly TreeRowView[]): void => {
    for (const child of list) {
      if (isAgentRow(child)) {
        if (inactive.has(child.key)) count.inactive++;
        else count.active++;
      }
      walk(child.children);
    }
  };
  walk(row.children);
  return count;
}

/** 子を持つ agent の形の行の key → その行の子孫の数 (`descendantCount`)。 */
export function descendantCounts(
  root: AgentRowView,
  inactive: ReadonlySet<string>,
): Map<string, DescendantCount> {
  const counts = new Map<string, DescendantCount>();
  const walk = (row: TreeRowView): void => {
    if (isAgentRow(row) && row.children.length > 0) {
      counts.set(row.key, descendantCount(row, inactive));
    }
    for (const child of row.children) walk(child);
  };
  walk(root);
  return counts;
}

/** ラベルの右の辺に重ねるカウンターの表示。`none` はカウンターを表示しない (余白も
 * 取らない)。`active` は通常の見た目、`inactive` は inactive の見た目。`both` は
 * 通常の見た目に active の数 (`active`) と灰色の `+{inactive}` (`inactive`) を並べる。 */
export type CounterView =
  | { kind: "none" }
  | { kind: "active" | "inactive"; text: string }
  | { kind: "both"; active: string; inactive: string };

/** カウンターの表示の規則 (DR-0072 §2、kawaz 2026-12-09):
 * - active も inactive も 0: 表示しない
 * - active が 0 で inactive が 1 以上: inactive の見た目に inactive の数
 * - active が 1 以上で inactive が 0: active の見た目に active の数
 * - 両方 1 以上で inactive を表示しない: active の見た目に active の数
 * - 両方 1 以上で inactive を表示する: active の見た目に `{active}+{inactive}`。
 *   `+{inactive}` は灰色 (kawaz 2026-12-09) */
export function counterView(count: DescendantCount, showInactive: boolean): CounterView {
  if (count.active === 0) {
    return count.inactive === 0
      ? { kind: "none" }
      : { kind: "inactive", text: String(count.inactive) };
  }
  if (count.inactive > 0 && showInactive) {
    return { kind: "both", active: String(count.active), inactive: `+${count.inactive}` };
  }
  return { kind: "active", text: String(count.active) };
}

/** カウンターに表示する文字列全体 (余白の文字数の基準)。 */
export function counterText(view: CounterView): string {
  switch (view.kind) {
    case "none":
      return "";
    case "both":
      return view.active + view.inactive;
    default:
      return view.text;
  }
}

/** ラベルの幅を決める文字数 (DR-0072 §2): 表示中の行のラベルに表示する model の
 * 名前のうち最長の文字数。表示中の行は、開いている行の子のうち表示する行
 * (`isShown`)。 */
export function labelChars(
  root: AgentRowView,
  inactive: ReadonlySet<string>,
  showInactive: boolean,
  isOpen: (row: TreeRowView) => boolean,
): number {
  let chars = 0;
  const walk = (row: TreeRowView): void => {
    if (isAgentRow(row)) chars = Math.max(chars, modelLabel(row.model).length);
    if (!isOpen(row)) return;
    for (const child of row.children) {
      if (isShown(child, inactive, showInactive)) walk(child);
    }
  };
  walk(root);
  return chars;
}

/** 並びの最初のキー (DR-0072 §4): 動いている行 (inactive でない) → inactive で
 * 終了していない行 → 終了した行。分からない state の行は終了した行にしない
 * (inactive で終了していない行)。 */
function stageRank(row: AgentRowView, inactive: ReadonlySet<string>): number {
  if (!inactive.has(row.key)) return 0;
  return row.end === "none" ? 1 : 2;
}

/** 各層の並び (DR-0072 §4): agent の形の行を動いている行 → inactive で終了して
 * いない行 → 終了した行、その中を model の tier → effort の高い順 → model の
 * 系統の順 → 最後に動いた時刻の新しい順で並べ、その後に run と phase の行を
 * 最後に動いた時刻の新しい順で並べる (追加の決定 1)。同じ順位は渡された順
 * (daemon の並び) のまま。 */
export function sortLayer(
  rows: readonly TreeRowView[],
  inactive: ReadonlySet<string>,
): TreeRowView[] {
  const agentRows = rows.filter(isAgentRow);
  const workflowRows = rows.filter((row) => !isAgentRow(row));
  const byTime = (a: TreeRowView, b: TreeRowView): number => {
    if (a.at === undefined || b.at === undefined) {
      return Number(a.at === undefined) - Number(b.at === undefined);
    }
    return b.at - a.at;
  };
  const byModel = (a: AgentRowView, b: AgentRowView): number =>
    modelRank(a.model) - modelRank(b.model) ||
    (modelRank(a.model) === MODEL_FAMILIES.length && a.model !== undefined && b.model !== undefined
      ? a.model.localeCompare(b.model)
      : 0);
  const sortedAgents = agentRows.toSorted(
    (a, b) =>
      stageRank(a, inactive) - stageRank(b, inactive) ||
      tierRank(a.model) - tierRank(b.model) ||
      effortRank(a.effort) - effortRank(b.effort) ||
      byModel(a, b) ||
      byTime(a, b),
  );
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

/** 木の材料: セッションの状態、セッションの最後の活動の時刻、セッションが終了
 * したか、選択中の TL。 */
export interface AgentTreeInput {
  sid: string;
  status: SessionStatusSnapshot | undefined;
  /** セッションの最後の活動 (ISO)。 */
  lastActivityAt?: string;
  /** セッションが終了した (接続も Claude Code の agents の行も無い)。 */
  ended?: boolean;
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
  // main の行も他の行と同じ規則: 終了したセッションは終わった行、応答中は動いて
  // いる行、それ以外は idle として 30 分の規則に掛ける (DR-0072 §10)。
  const mainActivity: Activity =
    input.ended === true ? "ended" : turn === "responding" ? "working" : "idle";
  const main: AgentRowView = {
    kind: "main",
    key: "main",
    model: modelFamily(status?.context?.model),
    effort: status?.context?.effort,
    // セッションは Claude Code なので、model から決まらなければ claude。
    vendor: modelVendor(status?.context?.model) ?? "claude",
    end: mainActivity === "ended" ? "ended" : "none",
    at: parseTime(input.lastActivityAt),
    name: "main",
    href: timelineHref(sid),
    fork: false,
    current: current === null,
    activity: mainActivity,
    children: [],
  };

  const agentRow = (node: AgentTreeNode, parent: AgentRowView): AgentRowView => {
    const drill = drills.get(node.agent_id);
    const state = drill?.state ?? node.state;
    const fork = isFork(node);
    // fork の transcript に assistant 行がまだ無い間は、親の model と effort
    // (DR-0072 §13)。
    const inherited = fork && node.running_model === undefined;
    const id = node.running_model ?? node.model ?? drill?.model;
    const model = inherited ? parent.model : modelFamily(id);
    const effort = inherited
      ? parent.effort
      : node.running_model !== undefined
        ? node.effort
        : undefined;
    // Claude Code の agent なので、model から決まらなければ claude。
    const vendor = inherited ? parent.vendor : (modelVendor(id) ?? "claude");
    const row: AgentRowView = {
      kind: "agent",
      key: `agent:${node.agent_id}`,
      model: model,
      effort: effort,
      vendor,
      end: endOf(state),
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

/** agy の会話の model の id から提供元が決まらない場合の提供元 (DR-0072 の
 * 「§2・§4 の実装で決めた点」)。 */
const AGY_DEFAULT_VENDOR: Vendor = "gemini";

/** agy の会話の行 (DR-0072 §7・§14): 結果の無い依頼があれば動いている、
 * プロセスだけが居れば idle、プロセスが無ければ inactive。名前は description、
 * 無ければ `agyid:<先頭 8 字>`。 */
function agyRow(sid: string, c: AgyConversationSummary, current: AgentRef | null): AgentRowView {
  const activity: Activity = c.pending > 0 ? "working" : c.process === "running" ? "idle" : "ended";
  const vendor = modelVendor(c.model) ?? AGY_DEFAULT_VENDOR;
  return {
    kind: "agy",
    key: `agy:${c.agyid}`,
    model: modelFamily(c.model),
    effort: idEffort(c.model) ?? c.effort,
    vendor,
    end: activity === "ended" ? "ended" : "none",
    at: parseTime(c.last_at),
    name: c.description ?? agyName(c.agyid),
    href: agentTimelineHref(sid, { agyid: c.agyid }),
    fork: false,
    current: current?.agyid === c.agyid,
    activity,
    children: (c.descendants ?? []).map((d) =>
      agyChildRow(sid, d, c.process === "running", vendor, current),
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
 * transcript の model。model の無い子の提供元は親の行の提供元。 */
function agyChildRow(
  sid: string,
  d: AgyDescendant,
  rootRunning: boolean,
  parentVendor: Vendor,
  current: AgentRef | null,
): AgentRowView {
  const activity = agyChildActivity(d, rootRunning);
  const vendor = modelVendor(d.model) ?? parentVendor;
  return {
    kind: "agy_child",
    key: `agy:${d.agyid}`,
    model: modelFamily(d.model),
    effort: idEffort(d.model),
    vendor,
    end: activity === "ended" ? "ended" : "none",
    at: parseTime(d.last_at),
    name: d.role ?? agyName(d.agyid),
    href: agentTimelineHref(sid, { agyid: d.agyid }),
    fork: false,
    current: current?.agyid === d.agyid,
    activity,
    children: d.children.map((child) => agyChildRow(sid, child, rootRunning, vendor, current)),
  };
}
