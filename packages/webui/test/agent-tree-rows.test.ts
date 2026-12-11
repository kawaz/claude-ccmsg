// エージェントツリーの行の構築 (agent-tree-rows.ts、DR-0072): main を根とした
// 1 本の木への配置、行の model と effort、各層の並び、inactive の判定、見出しの数。
import type {
  AgentTreeNode,
  AgentTreeWorkflowGroup,
  AgyConversationSummary,
  AgyDescendant,
  SessionStatusSnapshot,
} from "@ccmsg/protocol";
import { describe, expect, test } from "bun:test";
import {
  type AgentRowView,
  buildAgentTree,
  type CounterView,
  countRows,
  counterText,
  counterView,
  descendantCount,
  descendantCounts,
  effortLevel,
  engineTitle,
  IDLE_INACTIVE_MS,
  inactiveKeys,
  isInactive,
  isShown,
  labelChars,
  MODEL_FAMILIES,
  MODEL_LABEL_MAX_CHARS,
  modelFamily,
  modelLabel,
  modelTier,
  modelVendor,
  sortLayer,
  sortTree,
  type TreeRowView,
} from "../src/client/components/agent-tree-rows.ts";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");

function node(over: Partial<AgentTreeNode> & Pick<AgentTreeNode, "agent_id">): AgentTreeNode {
  return { kind: "subagent", spawn_depth: 0, state: "active", children: [], ...over };
}

function status(over: Partial<SessionStatusSnapshot> = {}): SessionStatusSnapshot {
  return { todos: [], workflows: [], background: [], ...over };
}

function conversation(over: Partial<AgyConversationSummary> = {}): AgyConversationSummary {
  return {
    agyid: "c1000000-0000-4000-8000-000000000001",
    created_at: "2026-12-08T11:00:00.000Z",
    last_at: "2026-12-08T11:55:00.000Z",
    model: "gemini-4-neon-high",
    process: "running",
    pending: 0,
    ...over,
  };
}

function child(over: Partial<AgyDescendant> & Pick<AgyDescendant, "agyid">): AgyDescendant {
  return { in_turn: false, children: [], ...over };
}

function run(over: Partial<AgentTreeWorkflowGroup> = {}): AgentTreeWorkflowGroup {
  return { workflow_id: "wf_00000001-aaa", done: 0, total: 1, phases: [], unassigned: [], ...over };
}

function tree(s: SessionStatusSnapshot, lastActivityAt?: string) {
  return buildAgentTree({
    sid: "s1",
    status: s,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    current: null,
  });
}

/** 行の名前 (phase の行は title)。 */
function nameOf(r: TreeRowView): string {
  return r.kind === "phase" ? r.title : r.name;
}

/** 行の名前を木の形で (子を持つ行は `[名前, 子]`)。 */
function names(rows: readonly TreeRowView[]): unknown[] {
  return rows.map((r) => (r.children.length > 0 ? [nameOf(r), names(r.children)] : nameOf(r)));
}

function agentRow(rows: readonly TreeRowView[], name: string): AgentRowView {
  for (const r of rows) {
    if (r.kind !== "run" && r.kind !== "phase" && r.name === name) return r;
    const found = findIn(r.children, name);
    if (found !== undefined) return found;
  }
  throw new Error(`no row ${name}`);
}

/** 行の model と effort。 */
function engine(r: AgentRowView): [string | undefined, string | undefined] {
  return [r.model, r.effort];
}

function findIn(rows: readonly TreeRowView[], name: string): AgentRowView | undefined {
  try {
    return agentRow(rows, name);
  } catch {
    return undefined;
  }
}

describe("main を根とした 1 本の木 (DR-0072 §3)", () => {
  test("agent・fork・workflow の run・agy の会話・agy の子孫が正しい親の下に配置される", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "a1",
              description: "worker",
              children: [node({ agent_id: "f1", agent_type: "fork", description: "forked" })],
            }),
            node({ agent_id: "a2", description: "other" }),
          ],
          workflows: [
            run({
              workflow_id: "wf_00000001-aaa",
              unassigned: [
                node({ agent_id: "m1", kind: "workflow_member", description: "member" }),
              ],
            }),
            run({ workflow_id: "wf_00000002-bbb", parent_agent_id: "a2" }),
          ],
        },
        agy_conversations: [
          conversation({
            agyid: "c1000000-0000-4000-8000-000000000001",
            description: "main の依頼",
            descendants: [
              child({
                agyid: "k1000000-0000-4000-8000-000000000001",
                role: "調査",
                children: [child({ agyid: "g1000000-0000-4000-8000-000000000001", role: "孫" })],
              }),
            ],
          }),
          conversation({
            agyid: "c2000000-0000-4000-8000-000000000002",
            description: "a1 の依頼",
            agent_id: "a1",
          }),
        ],
      }),
    );
    expect(main.name).toBe("main");
    expect(names(main.children)).toEqual([
      ["worker", ["forked", "a1 の依頼"]],
      ["other", ["wf_00000002-bbb"]],
      ["wf_00000001-aaa", [["(phase 未確定)", ["member"]]]],
      ["main の依頼", [["調査", ["孫"]]]],
    ]);
  });

  test("開始した agent が木に無い run と agy の会話は main の直下", () => {
    const main = tree(
      status({
        agent_tree: { agents: [], workflows: [run({ parent_agent_id: "gone" })] },
        agy_conversations: [conversation({ description: "d", agent_id: "gone" })],
      }),
    );
    expect(names(main.children)).toEqual(["wf_00000001-aaa", "d"]);
  });

  test("agy の会話の名前は description、無ければ agyid:<先頭 8 字>。子孫の名前は role", () => {
    const main = tree(
      status({
        agy_conversations: [
          conversation({
            agyid: "abcdef01-0000-4000-8000-000000000001",
            descendants: [child({ agyid: "k1234567-0000-4000-8000-000000000001" })],
          }),
        ],
      }),
    );
    expect(names(main.children)).toEqual([["agyid:abcdef01", ["agyid:k1234567"]]]);
  });

  test("agy の会話と子孫の行は DR-0073 の URL へのリンク", () => {
    const main = tree(
      status({
        agy_conversations: [conversation({ descendants: [child({ agyid: "k1", role: "子" })] })],
      }),
    );
    expect(agentRow(main.children, "子").href).toBe("/s/s1/timeline/agent/agy/k1");
  });
});

describe("行の model と effort (DR-0072 §2・§12・§13)", () => {
  test("model は系統の名前だけ。提供元・版・[1m] を出さない", () => {
    expect(modelFamily("claude-opus-5-5")).toBe("opus");
    expect(modelFamily("claude-fable-5-1[1m]")).toBe("fable");
    expect(modelFamily("fable[1m]")).toBe("fable");
    expect(modelFamily("gpt-6-sol")).toBe("sol");
    expect(modelFamily("claude-opus-5-5-high")).toBe("opus");
    expect(modelFamily("gemini-4-hydrogen-tiered-high")).toBe("hydrogen");
    expect(modelFamily("gemini-3.8-flash")).toBe("gemini-3.8-flash");
    expect(modelFamily("inherit")).toBeUndefined();
    expect(modelFamily(undefined)).toBeUndefined();
  });

  test("model と effort、effort が分からなければ model のみ、model が分からなければどちらも無し", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "a",
              description: "a",
              running_model: "claude-opus-5-5",
              effort: "high",
            }),
            node({ agent_id: "b", description: "b", model: "claude-opus-5-5[1m]", effort: "high" }),
            node({ agent_id: "c", description: "c" }),
          ],
          workflows: [],
        },
      }),
    );
    expect(engine(agentRow(main.children, "a"))).toEqual(["opus", "high"]);
    // effort は running_model と同じ行の値のみ。
    expect(engine(agentRow(main.children, "b"))).toEqual(["opus", undefined]);
    expect(engine(agentRow(main.children, "c"))).toEqual([undefined, undefined]);
  });

  test("agy の会話は model の id の末尾の effort、無ければ記録の effort。子は transcript の model", () => {
    const main = tree(
      status({
        agy_conversations: [
          conversation({
            description: "x",
            model: "gemini-4-carbon-medium",
            descendants: [child({ agyid: "k1", role: "子", model: "claude-opus-5-5-low" })],
          }),
          conversation({ agyid: "c2", description: "y", model: "gemini-3.8-flash", effort: "low" }),
        ],
      }),
    );
    expect(engine(agentRow(main.children, "x"))).toEqual(["carbon", "medium"]);
    expect(engine(agentRow(main.children, "子"))).toEqual(["opus", "low"]);
    expect(engine(agentRow(main.children, "y"))).toEqual(["gemini-3.8-flash", "low"]);
  });

  test("main の行は ctx 行と同じ model と effort、経過時間はセッションの最後の活動から", () => {
    const main = tree(
      status({
        context: { model: "claude-fable-5-2", effort: "low", timestamp: "t" },
        turn: { state: "responding", since: "t" },
      }),
      "2026-12-08T11:50:00.000Z",
    );
    expect(engine(main)).toEqual(["fable", "low"]);
    expect(main.at).toBe(Date.parse("2026-12-08T11:50:00.000Z"));
    expect(main.vendor).toBe("claude");
    expect(main.activity).toBe("working");
  });

  test("main の行も同じ規則: 終了したセッションは inactive、30 分以上の idle は inactive、応答中は動いている", () => {
    const at = (iso: string, over: Partial<{ ended: boolean; turn: "idle" | "responding" }>) =>
      buildAgentTree({
        sid: "s1",
        status: status(over.turn === undefined ? {} : { turn: { state: over.turn, since: "t" } }),
        lastActivityAt: iso,
        ...(over.ended !== undefined ? { ended: over.ended } : {}),
        current: null,
      });
    const ended = at("2026-12-08T11:59:00.000Z", { ended: true });
    expect([ended.activity, isInactive(ended, NOW)]).toEqual(["inactive", true]);
    const stale = at("2026-12-08T11:00:00.000Z", { turn: "idle" });
    expect([stale.activity, isInactive(stale, NOW)]).toEqual(["idle", true]);
    const recent = at("2026-12-08T11:50:00.000Z", { turn: "idle" });
    expect(isInactive(recent, NOW)).toBe(false);
    const responding = at("2026-12-08T11:00:00.000Z", { turn: "responding" });
    expect([responding.activity, isInactive(responding, NOW)]).toEqual(["working", false]);
  });

  // DR-0072 §13: fork の transcript に assistant 行がまだ無い間は親の model と effort。
  test("assistant 行の無い fork は親の行の model と effort、親も分からなければ model は無し", () => {
    const main = tree(
      status({
        context: { model: "claude-opus-5-5", effort: "max", timestamp: "t" },
        agent_tree: {
          agents: [
            node({ agent_id: "f0", agent_type: "fork", description: "f0", model: "inherit" }),
            node({
              agent_id: "p",
              description: "p",
              running_model: "claude-sonnet-5-5",
              effort: "medium",
              children: [
                node({ agent_id: "f1", agent_type: "fork", description: "f1", model: "inherit" }),
                node({
                  agent_id: "f2",
                  agent_type: "fork",
                  description: "f2",
                  running_model: "claude-haiku-5-5",
                  effort: "low",
                }),
              ],
            }),
            node({
              agent_id: "q",
              description: "q",
              children: [node({ agent_id: "f3", agent_type: "fork", description: "f3" })],
            }),
          ],
          workflows: [],
        },
      }),
    );
    expect(engine(agentRow(main.children, "f0"))).toEqual(["opus", "max"]);
    expect(engine(agentRow(main.children, "f1"))).toEqual(["sonnet", "medium"]);
    expect(engine(agentRow(main.children, "f2"))).toEqual(["haiku", "low"]);
    expect(engine(agentRow(main.children, "f3"))).toEqual([undefined, undefined]);
  });

  test("fork の行に印を付け、それ以外には付けない", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({ agent_id: "f", agent_type: "fork", description: "f" }),
            node({ agent_id: "a", agent_type: "general-purpose", description: "a" }),
          ],
          workflows: [],
        },
      }),
    );
    expect(agentRow(main.children, "f").fork).toBe(true);
    expect(agentRow(main.children, "a").fork).toBe(false);
  });
});

/** 並びを見るための agent の行。 */
function rowOf(over: Partial<AgentRowView> & Pick<AgentRowView, "name">): AgentRowView {
  return {
    kind: "agent",
    key: over.name,
    model: undefined,
    effort: undefined,
    vendor: "claude",
    at: NOW,
    href: "",
    fork: false,
    current: false,
    activity: "working",
    children: [],
    ...over,
  };
}

describe("各層の並び (DR-0072 §4・§11)", () => {
  test("effort が同じなら tier → 系統の順: 表の 11 系統、系統を読み取れない id (名前の順)、model の分からないもの", () => {
    const rows = [
      rowOf({ name: "unknown" }),
      rowOf({ name: "zeta", model: "zeta-1" }),
      rowOf({ name: "alpha", model: "alpha-1" }),
      ...MODEL_FAMILIES.toReversed().map((family) => rowOf({ name: family, model: family })),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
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
      "alpha",
      "zeta",
      "unknown",
    ]);
  });

  test("同じ tier の中は effort の高い順、effort の分からないものはその後", () => {
    const rows = ["low", undefined, "max", "medium", "xhigh", "high"].map((effort) =>
      rowOf({ name: effort ?? "none", model: "opus", effort }),
    );
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
      "none",
    ]);
  });

  test("同じ tier・effort・系統の行は、動いている行 → inactive の行、その中は最後に動いた時刻の新しい順", () => {
    const rows = [
      rowOf({ name: "inactive-new", model: "opus", activity: "inactive", at: NOW - 1_000 }),
      rowOf({ name: "working-old", model: "opus", activity: "working", at: NOW - 60_000 }),
      rowOf({ name: "inactive-old", model: "opus", activity: "inactive", at: NOW - 9_000 }),
      rowOf({ name: "working-new", model: "opus", activity: "working", at: NOW - 1_000 }),
      rowOf({
        name: "idle-staler",
        model: "opus",
        activity: "idle",
        at: NOW - 2 * IDLE_INACTIVE_MS,
      }),
      rowOf({ name: "idle-stale", model: "opus", activity: "idle", at: NOW - IDLE_INACTIVE_MS }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "working-new",
      "working-old",
      "inactive-new",
      "inactive-old",
      "idle-stale",
      "idle-staler",
    ]);
  });

  test("run と phase は同じ層の agent の行の後に、最後に動いた時刻の新しい順で並ぶ", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({ agent_id: "a", description: "agent", last_activity_ms: NOW - 9_000_000 }),
          ],
          workflows: [
            run({ workflow_id: "wf_00000001-aaa", last_activity_ms: NOW - 50_000 }),
            run({ workflow_id: "wf_00000002-bbb", last_activity_ms: NOW - 10_000 }),
          ],
        },
        agy_conversations: [conversation({ description: "agy" })],
      }),
    );
    expect(sortTree(main.children, inactiveKeys(main.children, NOW)).map(nameOf)).toEqual([
      "agy",
      "agent",
      "wf_00000002-bbb",
      "wf_00000001-aaa",
    ]);
  });
});

// 並びは強さの順 (kawaz 2026-12-08): 動いている行 (inactive でない) → inactive の行
// → tier → effort の高い順 → model の系統の順 → 最後に動いた時刻の新しい順。
describe("並びのキーの順 (DR-0072 §4)", () => {
  test("inactive でないものが、tier によらず先", () => {
    const rows = [
      rowOf({ name: "mythos-inactive", model: "mythos", effort: "max", activity: "inactive" }),
      rowOf({ name: "haiku-working", model: "haiku", effort: "low" }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "haiku-working",
      "mythos-inactive",
    ]);
  });

  // 何を保証するか (DR-0072 §4、DR-0025 §2): inactive の行は 1 つの段で、inactive の
  // agent・30 分以上の idle・時刻の無い idle を区別せず、その中を tier から並べる。
  test("inactive の行は、inactive になった理由によらず 1 つの段で tier の順に並ぶ", () => {
    const rows = [
      rowOf({
        name: "haiku-stale",
        model: "haiku",
        effort: "low",
        activity: "idle",
        at: NOW - IDLE_INACTIVE_MS,
      }),
      rowOf({ name: "fable-inactive", model: "fable", effort: "max", activity: "inactive" }),
      rowOf({
        name: "opus-no-time",
        model: "opus",
        effort: "low",
        activity: "idle",
        at: undefined,
      }),
      rowOf({ name: "mythos-inactive", model: "mythos", effort: "max", activity: "inactive" }),
      rowOf({ name: "haiku-working", model: "haiku", effort: "low" }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "haiku-working",
      "mythos-inactive",
      "fable-inactive",
      "opus-no-time",
      "haiku-stale",
    ]);
  });

  test("木の各層で、state と agy の会話のプロセスから 2 段階に並ぶ", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "m",
              description: "mythos-inactive",
              state: "inactive",
              running_model: "claude-mythos-5",
              effort: "max",
              last_activity_ms: NOW,
            }),
            node({
              agent_id: "o",
              description: "opus-inactive",
              state: "inactive",
              running_model: "claude-opus-5-5",
              effort: "max",
              last_activity_ms: NOW,
            }),
            node({
              agent_id: "w",
              description: "working",
              state: "active",
              running_model: "claude-haiku-5-5",
              effort: "low",
              last_activity_ms: NOW - 60_000,
              children: [
                node({ agent_id: "wi", description: "child-inactive", state: "inactive" }),
                node({ agent_id: "wa", description: "child-active", state: "active" }),
              ],
            }),
          ],
          workflows: [],
        },
        agy_conversations: [
          conversation({
            agyid: "c1000000-0000-4000-8000-000000000001",
            description: "agy-gone",
            model: "gemini-4-carbon-high",
            process: "none",
          }),
          conversation({
            agyid: "c2000000-0000-4000-8000-000000000002",
            description: "agy-stale",
            model: "gemini-4-carbon-high",
            last_at: new Date(NOW - IDLE_INACTIVE_MS).toISOString(),
          }),
        ],
      }),
    );
    // inactive の段は tier → effort → 系統 → 時刻: mythos (max)、carbon (high) の
    // 2 つは新しい順 (agy-gone は 11:55、agy-stale は 30 分前)、opus。
    expect(names(sortTree(main.children, inactiveKeys(main.children, NOW)))).toEqual([
      ["working", ["child-active", "child-inactive"]],
      "mythos-inactive",
      "agy-gone",
      "agy-stale",
      "opus-inactive",
    ]);
  });

  test("同じ tier の中は effort の高い順を model の系統の順より先に比べ、effort の分からないものは同じ tier の最後", () => {
    const rows = [
      rowOf({ name: "mythos-low", model: "mythos", effort: "low" }),
      rowOf({ name: "astra-max", model: "astra", effort: "max" }),
      rowOf({ name: "fable-none", model: "fable" }),
      rowOf({ name: "carbon-high", model: "carbon", effort: "high" }),
      rowOf({ name: "fable-high", model: "fable", effort: "high" }),
      rowOf({ name: "opus-max", model: "opus", effort: "max" }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "astra-max",
      "fable-high",
      "carbon-high",
      "mythos-low",
      "fable-none",
      "opus-max",
    ]);
  });

  test("系統を読み取れない id と model の分からないものは、tier の後ろ", () => {
    const rows = [
      rowOf({ name: "unknown", effort: "max" }),
      rowOf({ name: "flash", model: "gemini-3.8-flash", effort: "max" }),
      rowOf({ name: "haiku", model: "haiku", effort: "low" }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "haiku",
      "flash",
      "unknown",
    ]);
  });

  test("系統を読み取れない id と model の分からないものは同じ順位として effort を比べる", () => {
    const rows = [
      rowOf({ name: "flash-low", model: "gemini-3.8-flash", effort: "low" }),
      rowOf({ name: "unknown-high", effort: "high" }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "unknown-high",
      "flash-low",
    ]);
  });

  test("同じ tier・effort・系統の中は、最後に動いた時刻の新しい順", () => {
    const rows = [
      rowOf({ name: "old", model: "sol", effort: "high", at: NOW - 60_000 }),
      rowOf({ name: "new", model: "sol", effort: "high", at: NOW - 1_000 }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual(["new", "old"]);
  });
});

describe("ラベルの部品 (DR-0072 §2)", () => {
  test("tier は 金 (1) > 紫 (2) > 青 (3) > 緑灰 (4)。系統を読み取れない id と model が分からない行は無し", () => {
    expect(MODEL_FAMILIES.map((family) => modelTier(family))).toEqual([
      1, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4,
    ]);
    expect(modelTier("gemini-3.8-flash")).toBeUndefined();
    expect(modelTier(undefined)).toBeUndefined();
  });

  test("ラベルの model の名前は系統の名前、hydrogen は hydro、分からなければ ?", () => {
    expect(modelLabel("opus")).toBe("opus");
    expect(modelLabel("hydrogen")).toBe("hydro");
    expect(modelLabel(undefined)).toBe("?");
  });

  test("ラベルの model の名前は系統の表の表示名の最長の文字数までで、超える id は … で切る。title は完全な名前", () => {
    expect(MODEL_LABEL_MAX_CHARS).toBe(6);
    expect(modelLabel("gemini-3.8-flash")).toBe("gemin…");
    expect(modelLabel("o4-x")).toBe("o4-x");
    expect(modelLabel("sonnet")).toBe("sonnet");
    expect(engineTitle({ model: "gemini-3.8-flash", effort: "low" })).toBe(
      "gemini-3.8-flash / low",
    );
    expect(engineTitle({ model: "hydrogen", effort: undefined })).toBe("hydrogen");
    expect(engineTitle({ model: undefined, effort: undefined })).toBe("?");
  });

  test("effort の目盛りの点灯数は low 1 〜 max 5、分からない effort は無し", () => {
    expect(["low", "medium", "high", "xhigh", "max"].map(effortLevel)).toEqual([1, 2, 3, 4, 5]);
    expect(effortLevel(undefined)).toBeUndefined();
    expect(effortLevel("odd")).toBeUndefined();
  });

  test("提供元は model の id の先頭の語、無ければ系統の表", () => {
    expect(modelVendor("claude-opus-5-5")).toBe("claude");
    expect(modelVendor("gemini-4-neon-high")).toBe("gemini");
    expect(modelVendor("gemini-3.8-flash")).toBe("gemini");
    expect(modelVendor("claude-opus-5-5-high")).toBe("claude");
    expect(modelVendor("gpt-6-sol")).toBe("codex");
    expect(modelVendor("opus")).toBe("claude");
    expect(modelVendor("luna")).toBe("codex");
    expect(modelVendor("odd-model")).toBeUndefined();
    expect(modelVendor(undefined)).toBeUndefined();
  });

  test("行の提供元: agent は model から決まらなければ claude、fork は親、agy の子は model が無ければ親の会話", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({ agent_id: "a", description: "sol", running_model: "gpt-6-sol", effort: "high" }),
            node({ agent_id: "b", description: "starting" }),
            node({
              agent_id: "p",
              description: "p",
              running_model: "gpt-6-luna",
              children: [node({ agent_id: "f", agent_type: "fork", description: "fork" })],
            }),
          ],
          workflows: [],
        },
        agy_conversations: [
          conversation({
            description: "agy",
            model: "claude-sonnet-5-5-low",
            descendants: [child({ agyid: "k1", role: "子" })],
          }),
        ],
      }),
    );
    expect(agentRow(main.children, "sol").vendor).toBe("codex");
    expect(agentRow(main.children, "starting").vendor).toBe("claude");
    expect(agentRow(main.children, "fork").vendor).toBe("codex");
    expect(agentRow(main.children, "agy").vendor).toBe("claude");
    expect(agentRow(main.children, "子").vendor).toBe("claude");
  });

  // 何を保証するか (DR-0025 §2、DR-0072 §2): agent の行は daemon の state だけで
  // active (動いている) か inactive。workflow の member の記録の state (done・
  // error・running) は行の状態に使わない。
  test("agent の行は daemon の state だけで動いているか inactive、member の記録の state は使わない", () => {
    const main = tree(
      status({
        workflows: [
          {
            task_id: "w1",
            name: "flow",
            status: "running",
            started_at: "2026-12-08T11:00:00.000Z",
            run_id: "wf_00000001-aaa",
            agents: [
              { agent_id: "m-done", state: "done" },
              { agent_id: "m-running", state: "running" },
              { agent_id: "m-error", state: "error" },
            ],
          },
        ],
        agent_tree: {
          agents: [
            node({ agent_id: "a", description: "active", state: "active" }),
            node({ agent_id: "i", description: "inactive", state: "inactive" }),
          ],
          workflows: [
            run({
              unassigned: [
                node({ agent_id: "m-done", description: "m-done", state: "active" }),
                node({ agent_id: "m-running", description: "m-running", state: "inactive" }),
                node({ agent_id: "m-error", description: "m-error", state: "inactive" }),
              ],
            }),
          ],
        },
      }),
    );
    expect(
      ["active", "inactive", "m-done", "m-running", "m-error"].map(
        (n) => agentRow(main.children, n).activity,
      ),
    ).toEqual(["working", "inactive", "working", "inactive", "inactive"]);
  });
});

describe("カウンターとラベルの幅 (DR-0072 §2)", () => {
  /** main の下に、親 1 つと子 3 つ (動いている子、終わった子、終わった子の下の動いている孫)。 */
  function family(): AgentRowView {
    return tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent",
              running_model: "claude-opus-5-5",
              children: [
                node({ agent_id: "c1", description: "c1", running_model: "gemini-4-hydrogen" }),
                node({ agent_id: "c2", description: "c2", state: "inactive", model: "haiku" }),
                node({
                  agent_id: "c3",
                  description: "c3",
                  state: "inactive",
                  children: [node({ agent_id: "g", description: "g", running_model: "gpt-6-sol" })],
                }),
              ],
            }),
          ],
          workflows: [],
        },
      }),
    );
  }

  test("子孫の数は、子孫の agent の形の行を active と inactive に分けて数える", () => {
    const main = family();
    const parent = agentRow(main.children, "parent");
    const inactive = inactiveKeys(main.children, NOW);
    // c1・g は active、c2・c3 (終わった子) は inactive。
    expect(descendantCount(parent, inactive)).toEqual({ active: 2, inactive: 2 });
    expect(descendantCount(main, inactive)).toEqual({ active: 3, inactive: 2 });
  });

  test("カウンターは run と phase の行を数えず、表示しない行の配下を数えない", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent",
              children: [
                node({
                  agent_id: "d",
                  description: "done",
                  state: "inactive",
                  children: [
                    node({ agent_id: "dd", description: "done-child", state: "inactive" }),
                  ],
                }),
              ],
            }),
          ],
          workflows: [
            run({
              parent_agent_id: "p",
              phases: [
                { index: 1, title: "p1", done: 0, total: 1, members: [node({ agent_id: "m" })] },
              ],
            }),
          ],
        },
      }),
    );
    const parent = agentRow(main.children, "parent");
    const inactive = inactiveKeys(main.children, NOW);
    // run・phase は数えず member (m) を数える。表示しない done と、その配下の
    // done-child も inactive として数える。
    expect(descendantCount(parent, inactive)).toEqual({ active: 1, inactive: 2 });
    // 子を持つ agent の形の行ごとの数。
    expect([...descendantCounts(main, inactive).keys()].toSorted()).toEqual([
      "agent:d",
      "agent:p",
      "main",
    ]);
  });

  test("子孫がすべて inactive の行は、active が 0", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent",
              children: [node({ agent_id: "c", description: "c", state: "inactive" })],
            }),
          ],
          workflows: [],
        },
      }),
    );
    const parent = agentRow(main.children, "parent");
    const inactive = inactiveKeys(main.children, NOW);
    expect(descendantCount(parent, inactive)).toEqual({ active: 0, inactive: 1 });
  });

  // 表示の規則 (kawaz 2026-12-09) の表の 5 行。
  test.each([
    { active: 0, inactive: 0, showInactive: false, view: { kind: "none" } },
    { active: 0, inactive: 0, showInactive: true, view: { kind: "none" } },
    { active: 0, inactive: 4, showInactive: false, view: { kind: "inactive", text: "4" } },
    { active: 0, inactive: 4, showInactive: true, view: { kind: "inactive", text: "4" } },
    { active: 2, inactive: 0, showInactive: false, view: { kind: "active", text: "2" } },
    { active: 2, inactive: 0, showInactive: true, view: { kind: "active", text: "2" } },
    { active: 2, inactive: 4, showInactive: false, view: { kind: "active", text: "2" } },
    {
      active: 2,
      inactive: 4,
      showInactive: true,
      view: { kind: "both", active: "2", inactive: "+4" },
    },
    {
      active: 12,
      inactive: 34,
      showInactive: true,
      view: { kind: "both", active: "12", inactive: "+34" },
    },
  ])(
    "カウンターの表示: active $active・inactive $inactive・inactive を表示 $showInactive",
    ({ active, inactive, showInactive, view }) => {
      expect(counterView({ active, inactive }, showInactive)).toEqual(view);
    },
  );

  test.each([
    { view: { kind: "none" }, text: "" },
    { view: { kind: "inactive", text: "4" }, text: "4" },
    { view: { kind: "active", text: "2" }, text: "2" },
    { view: { kind: "both", active: "12", inactive: "+34" }, text: "12+34" },
  ] satisfies { view: CounterView; text: string }[])(
    "カウンターに表示する文字列全体: $view.kind",
    ({ view, text }) => {
      expect(counterText(view)).toBe(text);
    },
  );

  test("ラベルの幅は、表示中の行のラベルの model の名前のうち最長の文字数", () => {
    const main = family();
    const inactive = inactiveKeys(main.children, NOW);
    const open = (): boolean => true;
    // main (?)・parent (opus)・c1 (hydro)・c3 (?)・g (sol)。c2 (haiku) は表示しない。
    expect(labelChars(main, inactive, false, open)).toBe(5);
    // 子孫を表示しない行は数えない: parent を閉じると main (?) と parent (opus) のみ。
    const parentClosed = (row: TreeRowView): boolean => nameOf(row) !== "parent";
    expect(labelChars(main, inactive, false, parentClosed)).toBe(4);
    // inactive を表示すると c2 (haiku) も表示する。c1 を sol に替えても haiku の 5 文字。
    const solChild = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent",
              running_model: "gpt-6-sol",
              children: [
                node({ agent_id: "c2", description: "c2", state: "inactive", model: "haiku" }),
              ],
            }),
          ],
          workflows: [],
        },
      }),
    );
    const solInactive = inactiveKeys(solChild.children, NOW);
    expect(labelChars(solChild, solInactive, false, open)).toBe(3);
    expect(labelChars(solChild, solInactive, true, open)).toBe(5);
  });

  test("ラベルの幅は、閉じた run と phase の member を数えず、選択中の TL で表示する inactive の行を数える", () => {
    const status_ = status({
      agent_tree: {
        agents: [
          node({ agent_id: "done", description: "done", state: "inactive", model: "sonnet" }),
        ],
        workflows: [
          run({
            phases: [
              {
                index: 1,
                title: "p1",
                done: 0,
                total: 1,
                members: [node({ agent_id: "m", running_model: "claude-mythos-1" })],
              },
            ],
          }),
        ],
      },
    });
    const closedRuns = (row: TreeRowView): boolean => row.kind !== "run" && row.kind !== "phase";
    const plain = buildAgentTree({ sid: "s1", status: status_, current: null });
    const plainInactive = inactiveKeys(plain.children, NOW);
    // main (?) のみ: done (sonnet) は表示せず、m (mythos) は閉じた run の中。
    expect(labelChars(plain, plainInactive, false, closedRuns)).toBe(1);
    // run と phase を開くと m (mythos)。
    expect(labelChars(plain, plainInactive, false, () => true)).toBe(6);
    // 選択中の TL の done は inactive でも表示する。
    const selected = buildAgentTree({ sid: "s1", status: status_, current: { agentId: "done" } });
    expect(labelChars(selected, inactiveKeys(selected.children, NOW), false, closedRuns)).toBe(6);
  });

  test("ラベルの幅は、系統を読み取れない長い id も上限の文字数まで", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({ agent_id: "a", description: "a", running_model: "some-very-long-model-id" }),
          ],
          workflows: [],
        },
      }),
    );
    expect(labelChars(main, inactiveKeys(main.children, NOW), false, () => true)).toBe(
      MODEL_LABEL_MAX_CHARS,
    );
  });
});

describe("inactive の判定 (DR-0072 §5・§14・§15)", () => {
  test("idle は最後に動いてから 30 分以上で inactive、時刻の無い idle も inactive", () => {
    expect(
      isInactive(rowOf({ name: "a", activity: "idle", at: NOW - IDLE_INACTIVE_MS + 1 }), NOW),
    ).toBe(false);
    expect(
      isInactive(rowOf({ name: "a", activity: "idle", at: NOW - IDLE_INACTIVE_MS }), NOW),
    ).toBe(true);
    expect(isInactive(rowOf({ name: "a", activity: "idle", at: undefined }), NOW)).toBe(true);
    expect(isInactive(rowOf({ name: "a", activity: "working", at: undefined }), NOW)).toBe(false);
  });

  // DR-0025 §2: agent の行は daemon の state が inactive なら、最後に動いた時刻に
  // よらず inactive (30 分の規則に掛けない)。active なら時刻によらず inactive でない。
  test("agent の行は state が inactive なら inactive、active なら inactive でない (時刻によらない)", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "i",
              description: "inactive-now",
              state: "inactive",
              last_activity_ms: NOW,
            }),
            node({
              agent_id: "a",
              description: "active-old",
              state: "active",
              last_activity_ms: NOW - 2 * IDLE_INACTIVE_MS,
            }),
          ],
          workflows: [],
        },
      }),
    );
    expect(isInactive(agentRow(main.children, "inactive-now"), NOW)).toBe(true);
    expect(isInactive(agentRow(main.children, "active-old"), NOW)).toBe(false);
  });

  test("agy の会話: 結果の無い依頼があれば動いている、プロセスのみなら idle、プロセスが無ければ inactive", () => {
    const main = tree(
      status({
        agy_conversations: [
          conversation({
            agyid: "c1",
            description: "pending",
            pending: 1,
            last_at: "2026-12-08T10:00:00.000Z",
          }),
          conversation({
            agyid: "c2",
            description: "idle-recent",
            last_at: "2026-12-08T11:45:00.000Z",
          }),
          conversation({
            agyid: "c3",
            description: "idle-old",
            last_at: "2026-12-08T11:00:00.000Z",
          }),
          conversation({ agyid: "c4", description: "none", process: "none" }),
        ],
      }),
    );
    expect(
      ["pending", "idle-recent", "idle-old", "none"].map((n) =>
        isInactive(agentRow(main.children, n), NOW),
      ),
    ).toEqual([false, false, true, true]);
  });

  // 追加の決定 3: 子は根の会話のプロセスの中で動く。根のプロセスが居て、transcript の
  // 最後の行が turn の途中なら動いている。KILLED は inactive。
  test("agy の子: 根のプロセスが居て turn の途中なら動いている、それ以外は idle、KILLED は inactive", () => {
    const children = [
      child({ agyid: "k1", role: "in-turn", in_turn: true, last_at: "2026-12-08T10:00:00Z" }),
      child({ agyid: "k2", role: "ended-turn", in_turn: false, last_at: "2026-12-08T11:50:00Z" }),
      child({ agyid: "k3", role: "ended-old", in_turn: false, last_at: "2026-12-08T11:00:00Z" }),
      child({ agyid: "k4", role: "killed", in_turn: true, state: "SUBAGENT_STATE_KILLED" }),
    ];
    const running = tree(status({ agy_conversations: [conversation({ descendants: children })] }));
    expect(
      ["in-turn", "ended-turn", "ended-old", "killed"].map((n) =>
        isInactive(agentRow(running.children, n), NOW),
      ),
    ).toEqual([false, false, true, true]);
    expect(agentRow(running.children, "in-turn").activity).toBe("working");
    const stopped = tree(
      status({ agy_conversations: [conversation({ process: "none", descendants: children })] }),
    );
    // 根のプロセスが居なければ、turn の途中の行でも動いていない (古い行は inactive)。
    expect(agentRow(stopped.children, "in-turn").activity).toBe("idle");
    expect(isInactive(agentRow(stopped.children, "in-turn"), NOW)).toBe(true);
  });

  test("動いている子孫を持つ行は、自分が inactive でも表示する。表示しない行の子は表示しない", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent-done",
              state: "inactive",
              children: [node({ agent_id: "c", description: "child-active", state: "active" })],
            }),
            node({
              agent_id: "q",
              description: "parent-done-2",
              state: "inactive",
              children: [node({ agent_id: "d", description: "child-done", state: "inactive" })],
            }),
          ],
          workflows: [],
        },
      }),
    );
    const p = agentRow(main.children, "parent-done");
    const q = agentRow(main.children, "parent-done-2");
    expect(isInactive(p, NOW)).toBe(true);
    expect(isShown(p, inactiveKeys([p], NOW), false)).toBe(true);
    expect(isShown(q, inactiveKeys([q], NOW), false)).toBe(false);
    expect(isShown(q, inactiveKeys([q], NOW), true)).toBe(true);
  });

  // inactive でない子孫を持つ行は表示する: 完了した subagent が開始した、プロセスの残る
  // agy の会話 (30 分未満の idle) は、その subagent の行の下に表示され、数にも入る。
  test("inactive でない子孫を持つ行は、自分が inactive でも表示する", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [node({ agent_id: "p", description: "parent-done", state: "inactive" })],
          workflows: [],
        },
        agy_conversations: [
          conversation({
            description: "agy-idle",
            agent_id: "p",
            last_at: "2026-12-08T11:55:00.000Z",
          }),
        ],
      }),
    );
    const p = agentRow(main.children, "parent-done");
    const inactive = inactiveKeys(main.children, NOW);
    expect(inactive.has(p.key)).toBe(true);
    expect(isShown(p, inactive, false)).toBe(true);
    expect(countRows(main.children, inactive)).toEqual({ live: 1, total: 2 });
  });

  test("選択中の TL の行とその祖先は、inactive でも表示する", () => {
    const main = buildAgentTree({
      sid: "s1",
      status: status({
        agent_tree: {
          agents: [
            node({
              agent_id: "p",
              description: "parent-done",
              state: "inactive",
              children: [node({ agent_id: "c", description: "child-done", state: "inactive" })],
            }),
          ],
          workflows: [],
        },
      }),
      current: { agentId: "c" },
    });
    const p = agentRow(main.children, "parent-done");
    const c = agentRow(main.children, "child-done");
    const inactive = inactiveKeys(main.children, NOW);
    expect(inactive.has(c.key)).toBe(true);
    expect(isShown(p, inactive, false)).toBe(true);
    expect(isShown(c, inactive, false)).toBe(true);
  });

  // DR-0025 §2: run が active かは member の state だけで決まり、done / total は
  // 使わない。
  test("active の member を持つ run の phase は、未開始でも表示する。inactive の run の phase は inactive", () => {
    const phases = (state: "active" | "inactive") => [
      { index: 1, title: "済み", done: 1, total: 1, members: [node({ agent_id: "m", state })] },
      { index: 2, title: "未開始", done: 0, total: 0, members: [] },
    ];
    const live = tree(
      status({
        agent_tree: {
          agents: [],
          workflows: [run({ done: 1, total: 1, phases: phases("active") })],
        },
      }),
    );
    const ended = tree(
      status({
        agent_tree: {
          agents: [],
          workflows: [run({ done: 1, total: 2, phases: phases("inactive") })],
        },
      }),
    );
    const phaseRows = (main: AgentRowView) => main.children[0]?.children ?? [];
    for (const phase of phaseRows(live)) {
      expect(isShown(phase, inactiveKeys(live.children, NOW), false)).toBe(true);
    }
    expect(phaseRows(live).map((p) => (p.kind === "phase" ? p.empty : null))).toEqual([
      false,
      true,
    ]);
    for (const phase of phaseRows(ended)) {
      expect(isInactive(phase, NOW)).toBe(true);
    }
  });

  test("active の member の無い run は inactive (done < total でも)、active の member を持つ run は表示する", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [],
          workflows: [
            run({
              workflow_id: "wf_00000001-aaa",
              done: 1,
              total: 2,
              unassigned: [node({ agent_id: "m1", state: "inactive" })],
              last_activity_ms: NOW,
            }),
            run({
              workflow_id: "wf_00000002-bbb",
              done: 2,
              total: 2,
              unassigned: [node({ agent_id: "m2", state: "active" })],
              last_activity_ms: NOW - 1,
            }),
          ],
        },
      }),
    );
    const [ended, live] = main.children;
    expect(ended !== undefined && isShown(ended, inactiveKeys([ended], NOW), false)).toBe(false);
    expect(live !== undefined && isShown(live, inactiveKeys([live], NOW), false)).toBe(true);
  });
});

describe("見出しの数 (DR-0072 §9)", () => {
  test("main 以外の agent・fork・agy の会話・agy の子孫を数え、run と phase は数えない", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [
            node({ agent_id: "a", state: "active" }),
            node({ agent_id: "f", agent_type: "fork", state: "inactive" }),
          ],
          workflows: [
            run({
              phases: [
                { index: 1, title: "p", done: 0, total: 1, members: [node({ agent_id: "m" })] },
              ],
            }),
          ],
        },
        agy_conversations: [
          conversation({ process: "none", descendants: [child({ agyid: "k1", in_turn: true })] }),
        ],
      }),
    );
    // live: a, m (active)。inactive: f (inactive)、agy の会話 (プロセス無し)、子 (時刻無しの idle)。
    expect(countRows(main.children, inactiveKeys(main.children, NOW))).toEqual({
      live: 2,
      total: 5,
    });
  });
});
