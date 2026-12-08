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
  countRows,
  engineText,
  IDLE_INACTIVE_MS,
  inactiveKeys,
  isInactive,
  isShown,
  MODEL_FAMILIES,
  modelFamily,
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

  test("[model/effort]、effort が分からなければ [model]、model が分からなければ [?]", () => {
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
    expect(engineText(agentRow(main.children, "a"))).toBe("[opus/high]");
    // effort は running_model と同じ行の値のみ。
    expect(engineText(agentRow(main.children, "b"))).toBe("[opus]");
    expect(engineText(agentRow(main.children, "c"))).toBe("[?]");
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
    expect(engineText(agentRow(main.children, "x"))).toBe("[carbon/medium]");
    expect(engineText(agentRow(main.children, "子"))).toBe("[opus/low]");
    expect(engineText(agentRow(main.children, "y"))).toBe("[gemini-3.8-flash/low]");
  });

  test("main の行は ctx 行と同じ model と effort、経過時間はセッションの最後の活動から", () => {
    const main = tree(
      status({
        context: { model: "claude-fable-5-2", effort: "low", timestamp: "t" },
        turn: { state: "responding", since: "t" },
      }),
      "2026-12-08T11:50:00.000Z",
    );
    expect(engineText(main)).toBe("[fable/low]");
    expect(main.at).toBe(Date.parse("2026-12-08T11:50:00.000Z"));
    expect(main.dot.class).toContain("status-teammate-dot-active");
  });

  // DR-0072 §13: fork の transcript に assistant 行がまだ無い間は親の model と effort。
  test("assistant 行の無い fork は親の行の model と effort、親も分からなければ [?]", () => {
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
    expect(engineText(agentRow(main.children, "f0"))).toBe("[opus/max]");
    expect(engineText(agentRow(main.children, "f1"))).toBe("[sonnet/medium]");
    expect(engineText(agentRow(main.children, "f2"))).toBe("[haiku/low]");
    expect(engineText(agentRow(main.children, "f3"))).toBe("[?]");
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
    dot: { class: "" },
    model: undefined,
    effort: undefined,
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
  test("model の tier の順: 表の 11 系統、系統を読み取れない id (名前の順)、[?]", () => {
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

  test("同じ model の中は effort の高い順、effort の分からないものはその後", () => {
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

  test("同じ model と effort の中は inactive でないものが先、その中は最後に動いた時刻の新しい順", () => {
    const rows = [
      rowOf({ name: "ended-new", model: "opus", activity: "ended", at: NOW - 1_000 }),
      rowOf({ name: "working-old", model: "opus", activity: "working", at: NOW - 60_000 }),
      rowOf({ name: "working-new", model: "opus", activity: "working", at: NOW - 1_000 }),
      rowOf({ name: "idle-stale", model: "opus", activity: "idle", at: NOW - IDLE_INACTIVE_MS }),
    ];
    expect(sortLayer(rows, inactiveKeys(rows, NOW)).map(nameOf)).toEqual([
      "working-new",
      "working-old",
      "ended-new",
      "idle-stale",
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

  test("終わった state と分からない state は inactive、動いている state は inactive でない", () => {
    const states = [
      "completed",
      "done",
      "stopped",
      "killed",
      "failed",
      "error",
      "unknown",
      "odd",
      "active",
      "running",
      "progress",
      "spawned",
    ];
    const main = tree(
      status({
        agent_tree: {
          agents: states.map((state) => node({ agent_id: state, description: state, state })),
          workflows: [],
        },
      }),
    );
    expect(states.map((s) => isInactive(agentRow(main.children, s), NOW))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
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
              state: "completed",
              children: [node({ agent_id: "c", description: "child-active", state: "active" })],
            }),
            node({
              agent_id: "q",
              description: "parent-done-2",
              state: "completed",
              children: [node({ agent_id: "d", description: "child-done", state: "completed" })],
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
          agents: [node({ agent_id: "p", description: "parent-done", state: "completed" })],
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
              state: "completed",
              children: [node({ agent_id: "c", description: "child-done", state: "completed" })],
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

  test("動作中の run の phase は、未開始でも表示する。終了した run の phase は inactive", () => {
    const phases = [
      { index: 1, title: "済み", done: 1, total: 1, members: [] },
      { index: 2, title: "未開始", done: 0, total: 0, members: [] },
    ];
    const live = tree(
      status({ agent_tree: { agents: [], workflows: [run({ done: 1, total: 2, phases })] } }),
    );
    const ended = tree(
      status({ agent_tree: { agents: [], workflows: [run({ done: 1, total: 1, phases })] } }),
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

  test("終了した run は inactive、動作中の run は表示する", () => {
    const main = tree(
      status({
        agent_tree: {
          agents: [],
          workflows: [
            run({ workflow_id: "wf_00000001-aaa", done: 2, total: 2 }),
            run({ workflow_id: "wf_00000002-bbb", done: 1, total: 2 }),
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
            node({ agent_id: "f", agent_type: "fork", state: "completed" }),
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
    // live: a, m (active)。inactive: f (completed)、agy の会話 (プロセス無し)、子 (時刻無しの idle)。
    expect(countRows(main.children, inactiveKeys(main.children, NOW))).toEqual({
      live: 2,
      total: 5,
    });
  });
});
