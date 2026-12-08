// エージェントツリーのパネル (DR-0072): main を根とした 1 本の木、行の形
// `{statusdot} [{model}/{effort}] {dur} {name}` (fork は名前の前に印)、木の上の
// `[ ] inactive を表示` (既定 off) と `(N live / M)`。区画・model の見出し・
// 節は無い。
import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type {
  AgentTreeGroups,
  AgentTreeNode,
  AgyConversationSummary,
  SessionStatusSnapshot,
} from "@ccmsg/protocol";
import { AgentTreePanel } from "../src/client/components/AgentTreePanel.tsx";
import type { AgentRef } from "../src/client/locator.ts";
import { withDom } from "./dom.ts";

withDom();

const NOW = Date.parse("2026-12-08T12:00:00.000Z");

let container: HTMLElement | null = null;

beforeEach(() => setSystemTime(NOW));

afterEach(async () => {
  setSystemTime();
  const root = container;
  container = null;
  if (root === null) return;
  await act(() => render(null, root));
  root.remove();
});

function sub(over: Partial<AgentTreeNode> & Pick<AgentTreeNode, "agent_id">): AgentTreeNode {
  return { kind: "subagent", spawn_depth: 0, state: "active", children: [], ...over };
}

function status(over: Partial<SessionStatusSnapshot> = {}): SessionStatusSnapshot {
  return { todos: [], workflows: [], background: [], ...over };
}

function withAgents(agents: AgentTreeNode[], extra: Partial<SessionStatusSnapshot> = {}) {
  const tree: AgentTreeGroups = { agents, workflows: [] };
  return status({ agent_tree: tree, ...extra });
}

async function mount(
  sessionStatus: SessionStatusSnapshot | undefined,
  options: { currentAgent?: AgentRef | null; lastActivityAt?: string } = {},
): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  container = root;
  await act(() => render(h(AgentTreePanel, { sid: "s1", sessionStatus, ...options }), root));
  return root;
}

/** 行の部品の並び (caret を除く)。 */
function partsOf(row: Element | null | undefined): string[] {
  const parts: string[] = [];
  for (const el of row?.children ?? []) {
    if (el.classList.contains("status-teammate-dot")) parts.push("dot");
    for (const p of ["engine", "elapsed", "fork", "label"]) {
      if (el.classList.contains(`agent-tree-${p}`)) parts.push(p);
    }
  }
  return parts;
}

function rows(root: HTMLElement): Element[] {
  return [...root.querySelectorAll(".agent-tree-row")];
}

function labels(root: HTMLElement): string[] {
  return [...root.querySelectorAll(".agent-tree-label")].map((e) => e.textContent ?? "");
}

function checkbox(root: HTMLElement): HTMLInputElement {
  const box = root.querySelector<HTMLInputElement>(".agent-tree-header input[type='checkbox']");
  if (box === null) throw new Error("the checkbox");
  return box;
}

describe("行の形 (DR-0072 §2)", () => {
  test("どの行も 点・[model/effort]・経過時間・名前 の順で、最上段と配下で同じ形", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "a1",
          description: "parent",
          running_model: "claude-opus-5-5",
          effort: "high",
          last_activity_ms: NOW - 190_000,
          children: [
            sub({
              agent_id: "c1",
              description: "child",
              running_model: "claude-haiku-5-5",
              effort: "low",
              last_activity_ms: NOW - 2 * 3_600_000 - 59 * 60_000,
            }),
          ],
        }),
      ]),
    );
    const [, parent, child] = rows(root);
    expect(partsOf(parent)).toEqual(["dot", "engine", "elapsed", "label"]);
    expect(partsOf(child)).toEqual(["dot", "engine", "elapsed", "label"]);
    expect(parent?.querySelector(".agent-tree-engine")?.textContent).toBe("[opus/high]");
    expect(parent?.querySelector(".agent-tree-elapsed")?.textContent).toBe("3m");
    expect(child?.querySelector(".agent-tree-engine")?.textContent).toBe("[haiku/low]");
    expect(child?.querySelector(".agent-tree-elapsed")?.textContent).toBe("2h");
    expect(root.querySelector(".agent-tree-model-heading")).toBeNull();
    expect(root.querySelector(".agent-tree-completed-toggle")).toBeNull();
  });

  test("根の main の行も同じ形: セッションの state の点、ctx 行の model と effort、最後の活動からの経過", async () => {
    const root = await mount(
      status({
        context: { model: "claude-fable-5-2", effort: "low", timestamp: "t" },
        turn: { state: "responding", since: "t" },
      }),
      { lastActivityAt: new Date(NOW - 45_000).toISOString() },
    );
    const [main] = rows(root);
    expect(partsOf(main)).toEqual(["dot", "engine", "elapsed", "label"]);
    expect(main?.querySelector(".agent-tree-engine")?.textContent).toBe("[fable/low]");
    expect(main?.querySelector(".agent-tree-elapsed")?.textContent).toBe("45s");
    expect(main?.querySelector(".status-teammate-dot-active")).not.toBeNull();
    expect(main?.querySelector(".agent-tree-label")?.getAttribute("href")).toBe(
      "/s/s1/timeline/head",
    );
    expect(main?.getAttribute("aria-current")).toBe("true");
    // main 以外の行が無い間は、木の上のチェックボックスと数を配置しない。
    expect(root.querySelector(".agent-tree-header")).toBeNull();
  });

  test("fork の行は経過時間の次・名前の前に印を付ける", async () => {
    const root = await mount(
      withAgents([
        sub({ agent_id: "f1", agent_type: "fork", description: "forked", last_activity_ms: NOW }),
        sub({ agent_id: "a1", description: "plain", last_activity_ms: NOW }),
      ]),
    );
    const byName = (name: string) =>
      rows(root).find((r) => r.querySelector(".agent-tree-label")?.textContent === name);
    expect(partsOf(byName("forked"))).toEqual(["dot", "engine", "elapsed", "fork", "label"]);
    expect(byName("forked")?.querySelector(".agent-tree-fork")?.textContent).toBe("⑂");
    expect(byName("plain")?.querySelector(".agent-tree-fork")).toBeNull();
  });

  test("agy の会話と子孫は同じ木の同じ形の行で、押すとその TL、今の会話は印", async () => {
    const conversation: AgyConversationSummary = {
      agyid: "aaaaaaaa-0000-4000-8000-000000000001",
      description: "設計の確認",
      created_at: "2026-12-08T11:00:00.000Z",
      last_at: new Date(NOW - 60_000).toISOString(),
      model: "gemini-4-neon-high",
      process: "running",
      pending: 1,
      descendants: [
        {
          agyid: "kkkkkkkk-0000-4000-8000-000000000001",
          role: "調査",
          model: "gemini-4-hydrogen-tiered-low",
          last_at: new Date(NOW - 120_000).toISOString(),
          in_turn: true,
          children: [],
        },
      ],
    };
    const root = await mount(status({ agy_conversations: [conversation] }), {
      currentAgent: { agyid: "kkkkkkkk-0000-4000-8000-000000000001" },
    });
    expect(labels(root)).toEqual(["main", "設計の確認", "調査"]);
    const [, agy, kid] = rows(root);
    expect(agy?.querySelector(".agent-tree-engine")?.textContent).toBe("[neon/high]");
    expect(kid?.querySelector(".agent-tree-engine")?.textContent).toBe("[hydrogen/low]");
    expect(partsOf(kid)).toEqual(["dot", "engine", "elapsed", "label"]);
    expect(kid?.querySelector("a")?.getAttribute("href")).toBe(
      "/s/s1/timeline/agent/agy/kkkkkkkk-0000-4000-8000-000000000001",
    );
    expect(rows(root).map((r) => r.getAttribute("aria-current"))).toEqual([null, null, "true"]);
    expect(agy?.querySelector(".status-teammate-dot-active")).not.toBeNull();
    expect(kid?.querySelector(".status-teammate-dot-active")).not.toBeNull();
  });
});

describe("inactive を表示 (DR-0072 §5・§9・§18)", () => {
  const MIXED = withAgents([
    sub({ agent_id: "s1", description: "working", state: "active", last_activity_ms: NOW }),
    sub({ agent_id: "s2", description: "done", state: "completed", last_activity_ms: NOW }),
    sub({
      agent_id: "s3",
      description: "idle-recent",
      state: "idle",
      last_activity_ms: NOW - 29 * 60_000,
    }),
    sub({
      agent_id: "s4",
      description: "idle-old",
      state: "idle",
      last_activity_ms: NOW - 30 * 60_000,
    }),
    sub({ agent_id: "s5", description: "odd", state: "odd", last_activity_ms: NOW }),
  ]);

  test("既定は off で inactive の行を表示せず、数は (N live / M)。on で全部の行を表示する", async () => {
    const root = await mount(MIXED);
    expect(checkbox(root).checked).toBe(false);
    expect(root.querySelector(".agent-tree-header")?.textContent).toContain("inactive を表示");
    expect(root.querySelector(".agent-tree-count")?.textContent).toBe("(2 live / 5)");
    expect(labels(root)).toEqual(["main", "working", "idle-recent"]);
    await act(() => checkbox(root).click());
    expect(checkbox(root).checked).toBe(true);
    expect(labels(root).toSorted()).toEqual(
      ["main", "working", "done", "idle-recent", "idle-old", "odd"].toSorted(),
    );
  });

  // 30 分の idle の判定は、経過時間の表示の秒の tick で行う (DR-0072)。
  test("30 分を過ぎた idle は、秒の tick で隠れる", async () => {
    jest.useFakeTimers();
    try {
      setSystemTime(NOW);
      const root = await mount(MIXED);
      expect(labels(root)).toContain("idle-recent");
      await act(() => {
        jest.advanceTimersByTime(60_000);
      });
      expect(labels(root)).not.toContain("idle-recent");
      expect(root.querySelector(".agent-tree-count")?.textContent).toBe("(1 live / 5)");
    } finally {
      jest.useRealTimers();
    }
  });

  test("動いている子孫を持つ行は inactive でも表示する", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "p",
          description: "parent-done",
          state: "completed",
          children: [sub({ agent_id: "c", description: "child-active", state: "active" })],
        }),
      ]),
    );
    expect(labels(root)).toEqual(["main", "parent-done", "child-active"]);
  });

  test("完了した agent の下の、プロセスの残る agy の会話は、agent の行ごと表示し数に入る", async () => {
    const root = await mount(
      withAgents([sub({ agent_id: "p", description: "parent-done", state: "completed" })], {
        agy_conversations: [
          {
            agyid: "c1",
            description: "agy-idle",
            agent_id: "p",
            created_at: "2026-12-08T11:00:00.000Z",
            last_at: new Date(NOW - 5 * 60_000).toISOString(),
            model: "gemini-4-neon-high",
            process: "running",
            pending: 0,
          },
        ],
      }),
    );
    expect(labels(root)).toEqual(["main", "parent-done", "agy-idle"]);
    expect(root.querySelector(".agent-tree-count")?.textContent).toBe("(1 live / 2)");
  });

  test("選択中の TL の行とその祖先は、inactive でも既定で表示する", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "p",
          description: "parent-done",
          state: "completed",
          children: [sub({ agent_id: "c", description: "child-done", state: "completed" })],
        }),
        sub({ agent_id: "q", description: "other-done", state: "completed" }),
      ]),
      { currentAgent: { agentId: "c" } },
    );
    expect(labels(root)).toEqual(["main", "parent-done", "child-done"]);
  });

  test("チェックボックスの状態は保持しない: 開き直すと off", async () => {
    const first = await mount(MIXED);
    await act(() => checkbox(first).click());
    await act(() => render(null, first));
    first.remove();
    container = null;
    const again = await mount(MIXED);
    expect(checkbox(again).checked).toBe(false);
  });
});

describe("workflow の run と phase (DR-0072 の追加の決定 1)", () => {
  test("run は点・run 名・進行状況、phase は index・title・進行状況で、member は agent の形", async () => {
    const root = await mount(
      status({
        agent_tree: {
          agents: [],
          workflows: [
            {
              workflow_id: "wf_00000001-aaa",
              done: 1,
              total: 2,
              phases: [
                {
                  index: 1,
                  title: "調べる",
                  done: 1,
                  total: 2,
                  members: [
                    sub({
                      agent_id: "m1",
                      kind: "workflow_member",
                      workflow_id: "wf_00000001-aaa",
                      description: "member",
                      running_model: "claude-sonnet-5-5",
                      effort: "medium",
                      last_activity_ms: NOW,
                    }),
                  ],
                },
              ],
              unassigned: [],
              last_activity_ms: NOW,
            },
          ],
        },
      }),
    );
    const run = root.querySelector(".agent-tree-workflow-run-row");
    expect(run?.querySelector(".agent-tree-workflow-run-id")?.textContent).toBe("wf_00000001-aaa");
    expect(run?.querySelector(".agent-tree-workflow-run-progress")?.textContent).toBe("1/2");
    expect(run?.querySelector(".agent-tree-engine")).toBeNull();
    // run と phase は既定で閉じる。
    await act(() => run?.querySelector<HTMLButtonElement>(".agent-tree-caret")?.click());
    const phase = root.querySelector(".agent-tree-phase-row");
    expect(phase?.querySelector(".agent-tree-phase-title")?.textContent).toBe("調べる");
    expect(phase?.querySelector(".agent-tree-phase-progress")?.textContent).toBe("1/2");
    await act(() => phase?.querySelector<HTMLButtonElement>(".agent-tree-caret")?.click());
    const member = rows(root).find(
      (r) => r.querySelector(".agent-tree-label")?.textContent === "member",
    );
    expect(partsOf(member)).toEqual(["dot", "engine", "elapsed", "label"]);
    expect(member?.querySelector(".agent-tree-engine")?.textContent).toBe("[sonnet/medium]");
    expect(member?.querySelector("a")?.getAttribute("href")).toBe(
      "/s/s1/timeline/agent/wf/wf_00000001-aaa/m1",
    );
  });

  test("動作中の run の未開始の phase は、off でも淡色で表示する", async () => {
    const root = await mount(
      status({
        agent_tree: {
          agents: [],
          workflows: [
            {
              workflow_id: "wf_00000001-aaa",
              done: 1,
              total: 2,
              phases: [
                { index: 1, title: "済み", done: 1, total: 1, members: [] },
                { index: 2, title: "未開始", done: 0, total: 0, members: [] },
              ],
              unassigned: [],
            },
          ],
        },
      }),
    );
    const run = root.querySelector(".agent-tree-workflow-run-row");
    await act(() => run?.querySelector<HTMLButtonElement>(".agent-tree-caret")?.click());
    const titles = [...root.querySelectorAll(".agent-tree-phase-title")].map((e) => e.textContent);
    expect(titles).toEqual(["済み", "未開始"]);
    expect(root.querySelector(".agent-tree-phase-empty .agent-tree-phase-title")?.textContent).toBe(
      "未開始",
    );
  });

  test("off の場合、終了した run は表示しない", async () => {
    const root = await mount(
      status({
        agent_tree: {
          agents: [sub({ agent_id: "a", description: "a" })],
          workflows: [
            {
              workflow_id: "wf_00000001-aaa",
              done: 1,
              total: 1,
              phases: [],
              unassigned: [],
            },
          ],
        },
      }),
    );
    expect(root.querySelector(".agent-tree-workflow-run")).toBeNull();
    await act(() => checkbox(root).click());
    expect(root.querySelector(".agent-tree-workflow-run")).not.toBeNull();
  });
});
