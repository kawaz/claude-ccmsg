// Claude Code の agent (subagent / teammate / workflow の agent) の TL が、
// セッション自身の TL と同じく位置 (行の uuid) を持つことを、Timeline を
// マウントして固定する (DR-0073 §2・§3・§7)。あわせて、エージェントの TL の
// fold の既定 (§5・§9) を描画で確かめる。
//
// - 吹き出しのクリックで、その agent の TL の path の末尾に位置を書く
// - 位置の付いた URL で開くと、末尾でなくその位置へ着地する。位置の無い URL は
//   末尾へ
// - fold の中の Edit (E) は既定で閉じている
//
// happy-dom はレイアウトをしないので、scroller (`.timeline-view`) の高さと、
// 位置を持つ項目の上端は、項目の並びの順から決まるように差し替える (1 項目
// 100px、表示領域 200px)。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { agentTimelineHref, timelineHref, type AgentRef } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { useStoreState } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { defined, instanceOf, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
} from "./timeline-harness.ts";

withDom();

const ITEM_PX = 100;
const VIEWPORT_PX = 200;

const mounted = new Mounted();
let restores: Array<() => void> = [];
let layoutRestores: Array<() => void> = [];
let navigations: string[] = [];

function isScroller(el: HTMLElement): boolean {
  return el.classList.contains("timeline-view");
}

/** The items with a position, in the order they are drawn. */
function positioned(scroller: Element): HTMLElement[] {
  return [...scroller.querySelectorAll<HTMLElement>("[data-timeline-uuid]")];
}

beforeAll(() => {
  const proto = HTMLElement.prototype;
  layoutRestores = [
    stubProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return isScroller(this) ? positioned(this).length * ITEM_PX : 0;
      },
    }),
    stubProperty(proto, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return isScroller(this) ? VIEWPORT_PX : 0;
      },
    }),
    stubProperty(proto, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, options: ScrollToOptions) {
        this.scrollTop = options.top ?? this.scrollTop;
      },
    }),
    // An item with a position stands at its place in the order, moved up by
    // the scroller's scrollTop; everything else at the scroller's top.
    stubProperty(proto, "getBoundingClientRect", {
      configurable: true,
      value(this: HTMLElement) {
        const scroller = this.closest<HTMLElement>(".timeline-view");
        const index =
          scroller === null || this.dataset.timelineUuid === undefined
            ? -1
            : positioned(scroller).indexOf(this);
        const top = index < 0 ? 0 : index * ITEM_PX - (scroller?.scrollTop ?? 0);
        const height = index < 0 ? 0 : ITEM_PX;
        return DOMRect.fromRect({ x: 0, y: top, width: 0, height });
      },
    }),
  ];
});

afterAll(() => {
  for (const restore of layoutRestores.reverse()) restore();
  layoutRestores = [];
});

beforeEach(() => {
  localStorage.clear();
  navigations = [];
  restores = [
    stubGlobal("navigation", {
      navigate(url: string) {
        navigations.push(url);
      },
    }),
  ];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

const AGENT_ID = "a0123456789abcdef";
const AGENT: AgentRef = { agentId: AGENT_ID };
const SIDECHAIN = { isSidechain: true, agentId: AGENT_ID };

/** The Timeline of the session or of the agent the store's locator names (as
 * TimelinePanes draws it). */
function TimelineOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  const agent = useStoreState(store, (s) => s.currentAgent);
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent,
    active: true,
    visible: true,
  });
}

function answerUuid(n: number): string {
  return `00000000-0000-4000-8000-00000000020${String(n)}`;
}

/** The agent's prompt from its parent, then its answers 1..`count`. */
function answers(count: number): string[] {
  return [
    jsonl(
      userContentRow("調べて報告して", {
        ...SIDECHAIN,
        uuid: "00000000-0000-4000-8000-000000000101",
        parentUuid: null,
      }),
    ),
    ...Array.from({ length: count }, (_, i) =>
      jsonl(
        assistantContentRow([textBlock(`報告 ${String(i + 1)}`)], {
          ...SIDECHAIN,
          uuid: answerUuid(i + 1),
        }),
      ),
    ),
  ];
}

/** The agent's Timeline, opened at `position` (the URL's) and answered with
 * `lines` for its first read. */
async function openAgent(lines: readonly string[], position?: string): Promise<HTMLElement> {
  return (await open(AGENT, lines, position)).root;
}

/** The Timeline of `agent` (the session's own when null), opened at
 * `position` and answered with `lines` for its first read. */
async function open(agent: AgentRef | null, lines: readonly string[], position?: string) {
  const store = timelineStore({
    ...(agent !== null ? { agent } : {}),
    ...(position !== undefined ? { position } : {}),
  });
  const ws = new FakeTranscriptWs(store);
  const root = await mounted.mount(store, ws.handle, h(TimelineOf, {}));
  await ws.lastRead().answer(page(lines));
  return { root, store, ws };
}

function scroller(root: HTMLElement): HTMLElement {
  return instanceOf(root.querySelector(".timeline-view"), HTMLElement, "scroller");
}

function item(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    root.querySelector(`.tl-item[data-timeline-uuid="${uuid}"]`),
    HTMLElement,
    `item ${uuid}`,
  );
}

describe("an agent Timeline's position (DR-0073 §2・§3・§7)", () => {
  test("a click on a bubble writes its position last in the agent's path", async () => {
    const root = await openAgent(answers(3));
    await act(() => item(root, answerUuid(2)).click());
    expect(navigations).toEqual([agentTimelineHref(SID, AGENT, answerUuid(2))]);
    expect(navigations[0]).toBe(`/s/${SID}/timeline/agent/sub/${AGENT_ID}/${answerUuid(2)}`);
  });

  test("opened at a position, it lands there instead of at the bottom", async () => {
    const root = await openAgent(answers(5), answerUuid(1));
    const target = item(root, answerUuid(1));
    expect(target.classList.contains("tl-position-selected")).toBe(true);
    // The first answer is the first item with a position: at the top.
    const view = scroller(root);
    expect(view.scrollTop).toBe(positioned(view).indexOf(target) * ITEM_PX);
    expect(view.scrollTop).toBeLessThan(view.scrollHeight - view.clientHeight);
    expect(view.scrollTop).not.toBe(view.scrollHeight);
  });

  test("opened without a position, it is at the bottom", async () => {
    const root = await openAgent(answers(5));
    // The bottom is written as scrollHeight (a browser clamps it); happy-dom
    // keeps the value as written.
    const view = scroller(root);
    expect(view.scrollTop).toBe(view.scrollHeight);
    expect(root.querySelector(".tl-position-selected")).toBeNull();
  });

  // §8: an agent's Timeline has no bookmark (☆ stays disabled) and no dump of
  // a position.
  test("its items have positions but no bookmark", async () => {
    const root = await openAgent(answers(2));
    const star = instanceOf(
      item(root, answerUuid(1)).querySelector(".tl-item-star"),
      HTMLButtonElement,
      "star",
    );
    expect(star.disabled).toBe(true);
    expect(star.title).toBe("エージェントの TL の項目はブックマークできない");
  });
});

// 着地済みの記録は TL ごと: 同じセッションの別のエージェントの同じ位置を開くと、
// その TL で改めて着地する。
describe("landing on the same position in another agent's Timeline", () => {
  test("switching to another agent at the same position lands there again", async () => {
    const position = answerUuid(3);
    const { root, store, ws } = await open(AGENT, answers(5), position);
    expect(item(root, position).classList.contains("tl-position-selected")).toBe(true);
    const other: AgentRef = { agentId: "a1111111111111111" };
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, position, agent: other },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    await ws.lastRead().answer(page(answers(5)));
    const view = scroller(root);
    const target = item(root, position);
    expect(view.scrollTop).toBe(positioned(view).indexOf(target) * ITEM_PX);
    expect(view.scrollTop).toBeGreaterThan(0);
  });
});

// 位置の行が無い URL で開くと、head に戻して末尾へ移動する (先頭に残さない)。
// セッション自身の TL も同じ hook を使う。
describe("a position that is not there", () => {
  test("an agent Timeline goes to its head at the bottom", async () => {
    const root = await openAgent(answers(5), "00000000-0000-4000-8000-0000000009ff");
    const view = scroller(root);
    expect(navigations).toEqual([agentTimelineHref(SID, AGENT)]);
    expect(view.scrollTop).toBe(view.scrollHeight);
  });

  test("the session's own Timeline goes to its head at the bottom", async () => {
    const { root } = await open(null, [...exchange(1), ...exchange(2), ...exchange(3)], "u-none");
    const view = scroller(root);
    expect(navigations).toEqual([timelineHref(SID)]);
    expect(view.scrollTop).toBe(view.scrollHeight);
    expect(view.scrollTop).toBeGreaterThan(0);
  });
});

// DR-0073 §11: a Claude Code agent's Timeline reads the tail of its transcript
// and has the session Timeline's buttons to read older pages, the same parts
// as the session's own (Timeline.tsx, LoadOlder.tsx).
describe("an agent Timeline's older pages (DR-0073 §11)", () => {
  test("a tail that does not start the transcript has the buttons, which read older by before with the agent's fields", async () => {
    const store = timelineStore({ agent: AGENT });
    const ws = new FakeTranscriptWs(store);
    const root = await mounted.mount(store, ws.handle, h(TimelineOf, {}));
    expect(ws.lastRead().opts).toEqual({ agent_id: AGENT_ID });
    const lines = answers(3);
    await ws.lastRead().answer(page(lines.slice(2), 500));
    const buttons = [...root.querySelectorAll<HTMLButtonElement>(".tl-load-older > button")];
    expect(buttons.map((button) => button.textContent)).toEqual([
      "↑過去分を上に読み込む↑",
      "↓過去分を下に読み込む↓",
    ]);
    await act(() => buttons[0]?.click());
    expect(ws.lastRead().opts).toEqual({ agent_id: AGENT_ID, before: 500 });
  });
});

describe("an agent Timeline's folds (DR-0073 §5・§9・§12)", () => {
  const edit = [
    jsonl(
      assistantContentRow(
        [
          toolUseBlock(
            "Edit",
            { file_path: "src/a.ts", old_string: "alpha", new_string: "beta" },
            "tu_edit",
          ),
        ],
        SIDECHAIN,
      ),
    ),
    jsonl(userContentRow([toolResultBlock("updated", { tool_use_id: "tu_edit" })], SIDECHAIN)),
  ];
  function foldGroups(root: HTMLElement): HTMLDetailsElement[] {
    return [...root.querySelectorAll(".tl-fold-group")].map((group) =>
      instanceOf(group, HTMLDetailsElement, "fold group"),
    );
  }

  // The fold group holds the parent's prompt (the agent's request) and an
  // Edit (E): the request opens by default apart from A (§12), so the group
  // opens with the request open; the Edit stays closed (§5・§9).
  test("a fold group of the parent's prompt and an Edit opens with the prompt open and the Edit closed", async () => {
    const lines = answers(1);
    const root = await openAgent([...lines.slice(0, 1), ...edit, ...lines.slice(1)]);
    const [group] = foldGroups(root);
    const opened = defined(group, "fold group");
    expect(opened.querySelector("summary")?.textContent).toContain("agent");
    expect(opened.open).toBe(true);
    const request = instanceOf(
      defined(opened.querySelector("details.tl-agent-fold"), "the parent's prompt"),
      HTMLDetailsElement,
      "the parent's prompt",
    );
    expect(request.open).toBe(true);
    expect(request.textContent).toContain("調べて報告して");
    const editFold = defined(
      [...opened.querySelectorAll("details")].find((d) => d.textContent?.includes("src/a.ts")),
      "the Edit",
    );
    expect(editFold.open).toBe(false);
  });

  // A fold group without the request (an Edit after the first answer) stays
  // closed (§5・§9).
  test("a fold group of an Edit alone starts closed", async () => {
    const lines = answers(2);
    const root = await openAgent([...lines.slice(0, 2), ...edit, ...lines.slice(2)]);
    const groups = foldGroups(root);
    expect(groups.map((group) => group.open)).toEqual([true, false]);
    expect(groups[0]?.textContent).toContain("調べて報告して");
  });
});
