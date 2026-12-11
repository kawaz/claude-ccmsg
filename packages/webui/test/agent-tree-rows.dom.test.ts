// エージェントツリーのパネル (DR-0072): main を根とした 1 本の木、行の形
// `{ラベル} {dur} {fork の印} {name}` (ラベルは提供元のアイコン・effort の目盛り・
// model の名前)、木の上の `[ ] inactive を表示` (既定 off) と `(N live / M)`。
// 区画・model の見出し・節は無い。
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
  options: { currentAgent?: AgentRef | null; lastActivityAt?: string; sessionEnded?: boolean } = {},
): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  container = root;
  await act(() => render(h(AgentTreePanel, { sid: "s1", sessionStatus, ...options }), root));
  return root;
}

/** 行の部品の並び。 */
function partsOf(row: Element | null | undefined): string[] {
  const parts: string[] = [];
  for (const el of row?.children ?? []) {
    for (const p of ["engine", "elapsed", "fork", "label"]) {
      if (el.classList.contains(`agent-tree-${p}`)) parts.push(p);
    }
  }
  return parts;
}

/** 行のラベルの提供元・model の名前・effort の目盛りの点灯数 (目盛りが無ければ無し)。 */
function engineOf(row: Element | null | undefined): {
  vendor: string | undefined;
  model: string | undefined;
  effort: number | undefined;
} {
  const label = row?.querySelector(":scope > .agent-tree-engine");
  const vendor = [...(label?.querySelector(".agent-tree-vendor")?.classList ?? [])]
    .find((c) => c.startsWith("agent-tree-vendor-"))
    ?.slice("agent-tree-vendor-".length);
  const ticks = label?.querySelector(".agent-tree-ticks");
  return {
    vendor,
    model: label?.querySelector(".agent-tree-model")?.textContent ?? undefined,
    effort:
      ticks === null || ticks === undefined
        ? undefined
        : ticks.querySelectorAll(".agent-tree-tick-on").length,
  };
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
  test("どの行も ラベル・経過時間・名前 の順で、最上段と配下で同じ形", async () => {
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
    expect(partsOf(parent)).toEqual(["engine", "elapsed", "label"]);
    expect(partsOf(child)).toEqual(["engine", "elapsed", "label"]);
    expect(engineOf(parent)).toEqual({ vendor: "claude", model: "opus", effort: 3 });
    expect(parent?.querySelector(".agent-tree-elapsed")?.textContent).toBe("3m");
    expect(engineOf(child)).toEqual({ vendor: "claude", model: "haiku", effort: 1 });
    expect(child?.querySelector(".agent-tree-elapsed")?.textContent).toBe("2h");
    expect(root.querySelector(".agent-tree-model-heading")).toBeNull();
    expect(root.querySelector(".agent-tree-completed-toggle")).toBeNull();
  });

  test("根の main の行も同じ形: ctx 行の model と effort、最後の活動からの経過", async () => {
    const root = await mount(
      status({
        context: { model: "claude-fable-5-2", effort: "low", timestamp: "t" },
        turn: { state: "responding", since: "t" },
      }),
      { lastActivityAt: new Date(NOW - 45_000).toISOString() },
    );
    const [main] = rows(root);
    expect(partsOf(main)).toEqual(["engine", "elapsed", "label"]);
    expect(engineOf(main)).toEqual({ vendor: "claude", model: "fable", effort: 1 });
    expect(main?.querySelector(".agent-tree-elapsed")?.textContent).toBe("45s");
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
    expect(partsOf(byName("forked"))).toEqual(["engine", "elapsed", "fork", "label"]);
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
    expect(engineOf(agy)).toEqual({ vendor: "gemini", model: "neon", effort: 3 });
    expect(engineOf(kid)).toEqual({ vendor: "gemini", model: "hydro", effort: 1 });
    expect(partsOf(kid)).toEqual(["engine", "elapsed", "label"]);
    expect(kid?.querySelector("a")?.getAttribute("href")).toBe(
      "/s/s1/timeline/agent/agy/kkkkkkkk-0000-4000-8000-000000000001",
    );
    expect(rows(root).map((r) => r.getAttribute("aria-current"))).toEqual([null, null, "true"]);
  });
});

describe("inactive を表示 (DR-0072 §5・§9・§18)", () => {
  /** プロセスだけが居る agy の会話 (idle、30 分の規則に掛ける。DR-0072 §14)。 */
  const idleAgy = (agyid: string, description: string, ago: number): AgyConversationSummary => ({
    agyid,
    description,
    created_at: "2026-12-08T11:00:00.000Z",
    last_at: new Date(NOW - ago).toISOString(),
    model: "x",
    process: "running",
    pending: 0,
  });
  // 並びの tier・effort・系統がどの行も同じになるよう、model は系統を読み取れない
  // 同じ id。
  const MIXED = withAgents(
    [
      sub({ agent_id: "s1", description: "working", model: "x", last_activity_ms: NOW }),
      sub({
        agent_id: "s2",
        description: "done",
        state: "inactive",
        model: "x",
        last_activity_ms: NOW,
      }),
    ],
    {
      agy_conversations: [
        idleAgy("c1", "idle-recent", 29 * 60_000),
        idleAgy("c2", "idle-old", 30 * 60_000),
      ],
    },
  );

  test("既定は off で inactive の行を表示せず、数は (N live / M)。on で全部の行を表示する", async () => {
    const root = await mount(MIXED);
    expect(checkbox(root).checked).toBe(false);
    expect(root.querySelector(".agent-tree-header")?.textContent).toContain("inactive を表示");
    expect(root.querySelector(".agent-tree-count")?.textContent).toBe("(2 live / 4)");
    expect(labels(root)).toEqual(["main", "working", "idle-recent"]);
    await act(() => checkbox(root).click());
    expect(checkbox(root).checked).toBe(true);
    expect(labels(root).toSorted()).toEqual(
      ["main", "working", "done", "idle-recent", "idle-old"].toSorted(),
    );
  });

  test("on の間の並びは、動いている行 → inactive の行 (DR-0072 §4)", async () => {
    const root = await mount(MIXED);
    await act(() => checkbox(root).click());
    // inactive の段の中は最後に動いた時刻の新しい順 (inactive の agent と 30 分以上の
    // idle を区別しない)。
    expect(labels(root)).toEqual(["main", "working", "idle-recent", "done", "idle-old"]);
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
      expect(root.querySelector(".agent-tree-count")?.textContent).toBe("(1 live / 4)");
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
          state: "inactive",
          children: [sub({ agent_id: "c", description: "child-active", state: "active" })],
        }),
      ]),
    );
    expect(labels(root)).toEqual(["main", "parent-done", "child-active"]);
  });

  test("完了した agent の下の、プロセスの残る agy の会話は、agent の行ごと表示し数に入る", async () => {
    const root = await mount(
      withAgents([sub({ agent_id: "p", description: "parent-done", state: "inactive" })], {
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
          state: "inactive",
          children: [sub({ agent_id: "c", description: "child-done", state: "inactive" })],
        }),
        sub({ agent_id: "q", description: "other-done", state: "inactive" }),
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
  test("run は開閉の三角・点・run 名・進行状況、phase は index・title・進行状況で、member は agent の形", async () => {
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
    expect(run?.querySelector(".agent-tree-caret")?.getAttribute("aria-expanded")).toBe("false");
    expect(run?.querySelector(".status-teammate-dot")).not.toBeNull();
    // run と phase は既定で閉じる。
    await act(() => run?.querySelector<HTMLButtonElement>(".agent-tree-caret")?.click());
    const phase = root.querySelector(".agent-tree-phase-row");
    expect(phase?.querySelector(".agent-tree-phase-title")?.textContent).toBe("調べる");
    expect(phase?.querySelector(".agent-tree-phase-progress")?.textContent).toBe("1/2");
    await act(() => phase?.querySelector<HTMLButtonElement>(".agent-tree-caret")?.click());
    const member = rows(root).find(
      (r) => r.querySelector(".agent-tree-label")?.textContent === "member",
    );
    expect(partsOf(member)).toEqual(["engine", "elapsed", "label"]);
    expect(engineOf(member)).toEqual({ vendor: "claude", model: "sonnet", effort: 2 });
    expect(member?.querySelector("a")?.getAttribute("href")).toBe(
      "/s/s1/timeline/agent/wf/wf_00000001-aaa/m1",
    );
  });

  // run が active かは member の state で決まる (DR-0025 §2)。
  test("active の member を持つ run の未開始の phase は、off でも淡色で表示する", async () => {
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
                  title: "済み",
                  done: 1,
                  total: 1,
                  members: [sub({ agent_id: "m1", kind: "workflow_member", description: "m1" })],
                },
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

  test("off の場合、active の member の無い run は表示しない (done < total でも)", async () => {
    const root = await mount(
      status({
        agent_tree: {
          agents: [sub({ agent_id: "a", description: "a" })],
          workflows: [
            {
              workflow_id: "wf_00000001-aaa",
              done: 1,
              total: 2,
              phases: [],
              unassigned: [
                sub({
                  agent_id: "m1",
                  kind: "workflow_member",
                  description: "m1",
                  state: "inactive",
                }),
              ],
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

describe("ラベル (DR-0072 §2)", () => {
  const FAMILY = withAgents([
    sub({
      agent_id: "p",
      description: "parent",
      running_model: "claude-opus-5-5",
      effort: "xhigh",
      last_activity_ms: NOW,
      children: [
        sub({
          agent_id: "c1",
          description: "child-working",
          running_model: "gemini-4-hydrogen-high",
          effort: "high",
          last_activity_ms: NOW,
        }),
        sub({
          agent_id: "c2",
          description: "child-done",
          state: "inactive",
          model: "haiku",
          last_activity_ms: NOW,
        }),
      ],
    }),
  ]);

  function rowNamed(root: HTMLElement, name: string): Element {
    const row = rows(root).find((r) => r.querySelector(".agent-tree-label")?.textContent === name);
    if (row === undefined) throw new Error(`no row ${name}`);
    return row;
  }

  test("子を持つ行のラベルは開閉の button で、押すと子を閉じ、閉じたラベルの class を付ける", async () => {
    const root = await mount(FAMILY);
    const label = rowNamed(root, "parent").querySelector(":scope > .agent-tree-engine");
    if (!(label instanceof HTMLButtonElement)) throw new Error("the label is not a button");
    expect(label.getAttribute("aria-expanded")).toBe("true");
    expect(labels(root)).toEqual(["main", "parent", "child-working"]);
    await act(() => label.click());
    expect(label.getAttribute("aria-expanded")).toBe("false");
    expect(label.classList.contains("agent-tree-engine-closed")).toBe(true);
    expect(labels(root)).toEqual(["main", "parent"]);
    await act(() => label.click());
    expect(labels(root)).toEqual(["main", "parent", "child-working"]);
    // 子の無い行のラベルは button ではない (押すと行のリンクの遷移)。
    const leaf = rowNamed(root, "child-working").querySelector(":scope > .agent-tree-engine");
    expect(leaf?.tagName).toBe("SPAN");
    expect(leaf?.hasAttribute("aria-expanded")).toBe(false);
  });

  /** 表示の規則 (DR-0072 §2、kawaz 2026-12-09) の表の各行に当たる行を並べた木。
   * - none: 子が member の無い workflow の run のみ (active 0・inactive 0)
   * - dormant: 子が inactive の 2 つ (active 0・inactive 2)
   * - working: 子が動いている 1 つ (active 1・inactive 0)
   * - mixed: 子が動いている 1 つと inactive の 1 つ (active 1・inactive 1)
   * - main: active 6 (none・dormant・working・mixed と動いている子 2 つ)・inactive 3 */
  const COUNTERS = status({
    agent_tree: {
      agents: [
        sub({ agent_id: "p0", description: "none", last_activity_ms: NOW }),
        sub({
          agent_id: "p1",
          description: "dormant",
          last_activity_ms: NOW,
          children: [
            sub({ agent_id: "p1a", description: "dormant-a", state: "inactive" }),
            sub({ agent_id: "p1b", description: "dormant-b", state: "inactive" }),
          ],
        }),
        sub({
          agent_id: "p2",
          description: "working",
          last_activity_ms: NOW,
          children: [sub({ agent_id: "p2a", description: "working-a", last_activity_ms: NOW })],
        }),
        sub({
          agent_id: "p3",
          description: "mixed",
          last_activity_ms: NOW,
          children: [
            sub({ agent_id: "p3a", description: "mixed-a", last_activity_ms: NOW }),
            sub({ agent_id: "p3b", description: "mixed-b", state: "inactive" }),
          ],
        }),
      ],
      workflows: [
        {
          workflow_id: "wf_00000002-bbb",
          parent_agent_id: "p0",
          done: 0,
          total: 0,
          phases: [],
          unassigned: [],
          last_activity_ms: NOW,
        },
      ],
    },
  });

  /** 行のラベル (button か) と、カウンターの文字列・灰色の部分の文字列・見た目の
   * 種類・余白の文字数。 */
  function counterOf(root: HTMLElement, name: string) {
    const label = rowNamed(root, name).querySelector(":scope > .agent-tree-engine");
    const counter = label?.querySelector(":scope > .agent-tree-descendants");
    return {
      tag: label?.tagName,
      text: counter?.textContent ?? undefined,
      rest: counter?.querySelector(".agent-tree-descendants-rest")?.textContent ?? undefined,
      kind:
        counter === null || counter === undefined
          ? undefined
          : counter.classList.contains("agent-tree-descendants-inactive")
            ? "inactive"
            : "active",
      chars:
        label instanceof HTMLElement
          ? label.style.getPropertyValue("--agent-tree-count-chars") || undefined
          : undefined,
    };
  }

  test("カウンターの表示: inactive を表示しない間", async () => {
    const root = await mount(COUNTERS);
    expect(labels(root)).toEqual([
      "main",
      "none",
      "dormant",
      "working",
      "working-a",
      "mixed",
      "mixed-a",
    ]);
    const none = {
      tag: "BUTTON",
      text: undefined,
      rest: undefined,
      kind: undefined,
      chars: undefined,
    };
    expect(counterOf(root, "none")).toEqual(none);
    expect(counterOf(root, "dormant")).toEqual({
      tag: "BUTTON",
      text: "2",
      rest: undefined,
      kind: "inactive",
      chars: "1",
    });
    expect(counterOf(root, "working")).toEqual({
      tag: "BUTTON",
      text: "1",
      rest: undefined,
      kind: "active",
      chars: "1",
    });
    expect(counterOf(root, "mixed")).toEqual({
      tag: "BUTTON",
      text: "1",
      rest: undefined,
      kind: "active",
      chars: "1",
    });
    expect(counterOf(root, "main")).toEqual({
      tag: "BUTTON",
      text: "6",
      rest: undefined,
      kind: "active",
      chars: "1",
    });
  });

  test("カウンターの表示: inactive を表示する間", async () => {
    const root = await mount(COUNTERS);
    await act(() => checkbox(root).click());
    const none = {
      tag: "BUTTON",
      text: undefined,
      rest: undefined,
      kind: undefined,
      chars: undefined,
    };
    expect(counterOf(root, "none")).toEqual(none);
    expect(counterOf(root, "dormant")).toEqual({
      tag: "BUTTON",
      text: "2",
      rest: undefined,
      kind: "inactive",
      chars: "1",
    });
    expect(counterOf(root, "working")).toEqual({
      tag: "BUTTON",
      text: "1",
      rest: undefined,
      kind: "active",
      chars: "1",
    });
    expect(counterOf(root, "mixed")).toEqual({
      tag: "BUTTON",
      text: "1+1",
      rest: "+1",
      kind: "active",
      chars: "3",
    });
    expect(counterOf(root, "main")).toEqual({
      tag: "BUTTON",
      text: "6+3",
      rest: "+3",
      kind: "active",
      chars: "3",
    });
    // off に戻すと active の数のみ。
    await act(() => checkbox(root).click());
    expect(counterOf(root, "mixed")).toEqual({
      tag: "BUTTON",
      text: "1",
      rest: undefined,
      kind: "active",
      chars: "1",
    });
  });

  test("色相の tier の class、effort の目盛りの点灯数、model の title", async () => {
    const root = await mount(FAMILY);
    await act(() => checkbox(root).click());
    const label = (name: string) =>
      rowNamed(root, name).querySelector(":scope > .agent-tree-engine");
    expect(label("parent")?.classList.contains("agent-tree-tier-2")).toBe(true);
    expect(label("child-working")?.classList.contains("agent-tree-tier-3")).toBe(true);
    expect(label("child-done")?.classList.contains("agent-tree-tier-4")).toBe(true);
    expect(label("parent")?.querySelectorAll(".agent-tree-tick")).toHaveLength(5);
    expect(engineOf(rowNamed(root, "parent")).effort).toBe(4);
    expect(label("child-working")?.getAttribute("title")).toBe("hydrogen / high");
    expect(engineOf(rowNamed(root, "child-working")).model).toBe("hydro");
    // effort の分からない行は目盛りを表示しない。
    expect(label("child-done")?.querySelector(".agent-tree-ticks")).toBeNull();
  });

  test("model が分からない行は ? (提供元のアイコンは表示する)、tier の class は無し", async () => {
    const root = await mount(withAgents([sub({ agent_id: "a", description: "starting" })]));
    const row = rowNamed(root, "starting");
    expect(engineOf(row)).toEqual({ vendor: "claude", model: "?", effort: undefined });
    const label = row.querySelector(":scope > .agent-tree-engine");
    expect(label?.querySelector(".agent-tree-model-unknown")).not.toBeNull();
    expect([...(label?.classList ?? [])].some((c) => c.startsWith("agent-tree-tier-"))).toBe(false);
  });

  // 行の状態は active と inactive の 2 つ (DR-0025 §2、DR-0072 §2): 終了・error の
  // class は無い。inactive の行のラベルの灰色は app.css が描画し、E2E
  // (end-agents.e2e.ts) で確認する。
  test("行の class は inactive の有無のみ。動作中と待機中は区別しない", async () => {
    const root = await mount(
      withAgents([
        sub({ agent_id: "w", description: "working", state: "active", last_activity_ms: NOW }),
        sub({ agent_id: "d", description: "done", state: "inactive", last_activity_ms: NOW }),
      ]),
    );
    await act(() => checkbox(root).click());
    const cls = (name: string) =>
      [...rowNamed(root, name).classList].filter((c) => c !== "agent-tree-row").toSorted();
    expect(cls("working")).toEqual([]);
    expect(cls("done")).toEqual(["agent-tree-row-inactive"]);
    expect(root.querySelector(".agent-tree-row .status-teammate-dot")).toBeNull();
  });

  test("行の名前はリンクの中の .agent-tree-name で、fork の印と経過時間はその外", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "f",
          agent_type: "fork",
          description: "forked-done",
          state: "inactive",
          last_activity_ms: NOW,
        }),
      ]),
    );
    await act(() => checkbox(root).click());
    const row = rowNamed(root, "forked-done");
    expect(row.classList.contains("agent-tree-row-inactive")).toBe(true);
    const name = row.querySelector(":scope > .agent-tree-label > .agent-tree-name");
    expect(name?.textContent).toBe("forked-done");
    expect(name?.querySelector(".agent-tree-fork, .agent-tree-elapsed")).toBeNull();
    expect(row.querySelector(":scope > .agent-tree-engine > .agent-tree-model")).not.toBeNull();
    expect(partsOf(row)).toEqual(["engine", "elapsed", "fork", "label"]);
  });

  test("ラベルの幅の文字数は、表示中の行の model の名前のうち最長のもの", async () => {
    const root = await mount(FAMILY);
    const panel = root.querySelector<HTMLElement>(".agent-tree-panel");
    const chars = () => panel?.style.getPropertyValue("--agent-tree-model-ch");
    // main (?)・parent (opus)・child-working (hydro)。
    expect(chars()).toBe("5");
    const label = rowNamed(root, "parent").querySelector<HTMLButtonElement>(
      ":scope > .agent-tree-engine",
    );
    await act(() => label?.click());
    // 閉じた子の行は表示中ではない: main (?)・parent (opus)。
    expect(chars()).toBe("4");
  });

  test("子の無い行のリンクの title に model と effort、ラベルの button の aria-label に名前と開閉の動作", async () => {
    const root = await mount(FAMILY);
    const link = rowNamed(root, "child-working").querySelector(".agent-tree-label");
    expect(link?.getAttribute("title")).toBe("child-working (hydrogen / high)");
    const label = rowNamed(root, "parent").querySelector<HTMLButtonElement>(
      ":scope > .agent-tree-engine",
    );
    expect(label?.getAttribute("aria-label")).toBe("parent を折りたたむ");
    await act(() => label?.click());
    expect(label?.getAttribute("aria-label")).toBe("parent を展開する");
  });

  test("系統を読み取れない長い id は … で切り、完全な id は title に出す", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "a",
          description: "odd",
          running_model: "some-very-long-model-id",
          effort: "low",
          last_activity_ms: NOW,
        }),
      ]),
    );
    const row = rowNamed(root, "odd");
    expect(engineOf(row).model).toBe("some-…");
    expect(row.querySelector(":scope > .agent-tree-engine")?.getAttribute("title")).toBe(
      "some-very-long-model-id / low",
    );
    expect(row.querySelector(".agent-tree-label")?.getAttribute("title")).toBe(
      "odd (some-very-long-model-id / low)",
    );
  });

  // tier の class は残し、inactive の灰色は app.css が inactive の class から付ける。
  test("inactive の行は inactive の class のみで、ラベルの tier の class は残る", async () => {
    const root = await mount(
      withAgents([
        sub({
          agent_id: "i",
          description: "idle-old",
          state: "inactive",
          running_model: "claude-opus-5-5",
          last_activity_ms: NOW,
        }),
      ]),
    );
    await act(() => checkbox(root).click());
    const row = rowNamed(root, "idle-old");
    expect([...row.classList].toSorted()).toEqual(["agent-tree-row", "agent-tree-row-inactive"]);
    expect(row.querySelector(".agent-tree-tier-2")).not.toBeNull();
  });

  test("main の行: 終了したセッションと 30 分以上の idle は inactive。どちらも表示する", async () => {
    const ended = await mount(status({}), {
      sessionEnded: true,
      lastActivityAt: new Date(NOW - 60_000).toISOString(),
    });
    expect([...(rows(ended)[0]?.classList ?? [])].toSorted()).toEqual([
      "agent-tree-row",
      "agent-tree-row-current",
      "agent-tree-row-inactive",
    ]);
    await act(() => render(null, ended));
    ended.remove();
    container = null;
    const stale = await mount(status({ turn: { state: "idle", since: "t" } }), {
      lastActivityAt: new Date(NOW - 31 * 60_000).toISOString(),
    });
    expect([...(rows(stale)[0]?.classList ?? [])].toSorted()).toEqual([
      "agent-tree-row",
      "agent-tree-row-current",
      "agent-tree-row-inactive",
    ]);
    expect(labels(stale)).toEqual(["main"]);
  });

  test("開閉の状態は、選択中の TL の変更と inactive を表示の切り替えの後も維持する", async () => {
    const root = await mount(FAMILY);
    const parentLabel = () =>
      rowNamed(root, "parent").querySelector<HTMLButtonElement>(":scope > .agent-tree-engine");
    await act(() => parentLabel()?.click());
    expect(labels(root)).toEqual(["main", "parent"]);
    await act(() =>
      render(
        h(AgentTreePanel, { sid: "s1", sessionStatus: FAMILY, currentAgent: { agentId: "p" } }),
        root,
      ),
    );
    expect(parentLabel()?.getAttribute("aria-expanded")).toBe("false");
    expect(labels(root)).toEqual(["main", "parent"]);
    await act(() => checkbox(root).click());
    expect(parentLabel()?.getAttribute("aria-expanded")).toBe("false");
    expect(labels(root)).toEqual(["main", "parent"]);
  });
});
