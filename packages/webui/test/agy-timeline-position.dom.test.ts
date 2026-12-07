// An agy conversation's Timeline moves as the session's own does (DR-0073
// §2〜§4), with the same hooks and parts:
// - a step is a position (its step_index): a click on a bubble writes it last
//   in the conversation's path, and a URL with one lands there instead of at
//   the bottom; a step not in the transcript falls back to the bottom
// - opened without a position it is at the bottom, and it follows the lines
//   the transcript grows by while the reader is near the bottom
// - the toolbar has ⤒ ⤓, and ↓先頭に移動↓ stands below the view
//
// happy-dom does no layout: the scroller's height and the top of each item
// with a position come from the order the items are drawn in (100px an item,
// a view of 200px).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { AgyTimeline } from "../src/client/components/timeline/AgyTimeline.tsx";
import { agentTimelineHref } from "../src/client/locator.ts";
import { defined, instanceOf, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { endOf, FakeTranscriptWs, Mounted, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const ITEM_PX = 100;
const VIEWPORT_PX = 200;
const AGYID = "0f1e2d3c-4b5a-4968-8776-655443322110";

const mounted = new Mounted();
let restores: Array<() => void> = [];
let layoutRestores: Array<() => void> = [];
let navigations: string[] = [];

function isScroller(el: HTMLElement): boolean {
  return el.classList.contains("timeline-view");
}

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
    stubProperty(proto, "getBoundingClientRect", {
      configurable: true,
      value(this: HTMLElement) {
        const scroller = this.closest<HTMLElement>(".timeline-view");
        const index =
          scroller === null || this.dataset.timelineUuid === undefined
            ? -1
            : positioned(scroller).indexOf(this);
        const top = index < 0 ? 0 : index * ITEM_PX - (scroller?.scrollTop ?? 0);
        return DOMRect.fromRect({ x: 0, y: top, width: 0, height: index < 0 ? 0 : ITEM_PX });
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
    // Reduced motion: a press moves at once, so the test reads where it went.
    stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
    })),
  ];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

/** Step 0 the request, then one answer per step 1..`count`. */
function steps(count: number, from = 1): string[] {
  return Array.from({ length: count }, (_, i) =>
    JSON.stringify({ step_index: from + i, type: "PLANNER_RESPONSE", content: `答え ${from + i}` }),
  );
}
const REQUEST = JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "見て" });

async function open(lines: readonly string[], position?: string) {
  const store = timelineStore({
    agent: { agyid: AGYID },
    ...(position !== undefined ? { position } : {}),
  });
  const ws = new FakeTranscriptWs(store);
  ws.agyTranscripts = new Map([[AGYID, lines]]);
  const root = await mounted.mount(
    store,
    ws.handle,
    h(AgyTimeline, { sid: SID, agyid: AGYID, conversation: undefined, visible: true }),
  );
  await ws.answerAgySubscribe();
  const scroller = instanceOf(root.querySelector(".timeline-view"), HTMLElement, "scroller");
  return { root, ws, store, scroller };
}

function item(root: HTMLElement, step: number): HTMLElement {
  return instanceOf(
    root.querySelector(`.tl-item[data-timeline-uuid="${String(step)}"]`),
    HTMLElement,
    `item of step ${String(step)}`,
  );
}

describe("an agy conversation's Timeline position (DR-0073 §2・§7)", () => {
  test("a click on a bubble writes its step last in the conversation's path", async () => {
    const { root } = await open([REQUEST, ...steps(3)]);
    await act(() => item(root, 2).click());
    expect(navigations).toEqual([agentTimelineHref(SID, { agyid: AGYID }, "2")]);
    expect(navigations[0]).toBe(`/s/${SID}/timeline/agent/agy/${AGYID}/2`);
  });

  test("a URL with a step lands on it instead of at the bottom, and marks it", async () => {
    const { root, scroller } = await open([REQUEST, ...steps(6)], "2");
    const target = item(root, 2);
    expect(target.classList.contains("tl-position-selected")).toBe(true);
    expect(scroller.scrollTop).toBe(positioned(scroller).indexOf(target) * ITEM_PX);
    expect(scroller.scrollTop).not.toBe(scroller.scrollHeight);
  });

  test("a step the transcript does not have falls back to the conversation's bottom", async () => {
    const { scroller } = await open([REQUEST, ...steps(4)], "40");
    expect(navigations).toEqual([agentTimelineHref(SID, { agyid: AGYID })]);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  });

  // DR-0073 §7: a tool's result step (GENERIC) is drawn in its call's card, so
  // its position lands on that card and shows it selected. The card's own
  // position is its call's step: a click on it, selected, clears it.
  test("a result step's position lands on the card of its call", async () => {
    const call = JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "manage_task", args: {} }],
    });
    const result = JSON.stringify({ step_index: 4, type: "GENERIC", content: "done" });
    const lines = [REQUEST, ...steps(2), call, result, ...steps(3, 5)];
    const { root, scroller } = await open(lines, "4");
    expect(navigations).toEqual([]);
    const card = defined(
      [...root.querySelectorAll<HTMLElement>('[data-timeline-uuid="3"]')].find((el) =>
        el.classList.contains("tl-position-selected"),
      ),
      "the card of step 3, selected",
    );
    expect(scroller.scrollTop).toBe(positioned(scroller).indexOf(card) * ITEM_PX);
    await act(() => card.click());
    expect(navigations).toEqual([agentTimelineHref(SID, { agyid: AGYID })]);
  });
});

describe("an agy conversation's Timeline at the bottom (DR-0073 §3・§4)", () => {
  test("opened without a position it is at the bottom, and follows what the transcript grows by", async () => {
    const first = [REQUEST, ...steps(4)];
    const { store, scroller } = await open(first);
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
    const grown = steps(2, 5);
    await act(() => {
      store.dispatch({
        type: "agy-transcript/tail",
        agyid: AGYID,
        lines: grown,
        start: endOf(first, 0),
        end: endOf(grown, endOf(first, 0)),
      });
    });
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  });

  test("the toolbar's ⤒ ⤓ and ↓先頭に移動↓ are the session Timeline's parts and move to the ends", async () => {
    const { root, scroller } = await open([REQUEST, ...steps(6)]);
    const top = defined(
      [...root.querySelectorAll<HTMLButtonElement>(".tl-toolbar .tl-toolbar-end button")].find(
        (button) => button.title === "最上部へ",
      ),
      "⤒",
    );
    const bottom = defined(
      [...root.querySelectorAll<HTMLButtonElement>(".tl-toolbar .tl-toolbar-end button")].find(
        (button) => button.title === "最下部へ",
      ),
      "⤓",
    );
    await act(() => top.click());
    expect(scroller.scrollTop).toBe(0);
    await act(() => bottom.click());
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
    const pill = instanceOf(
      root.querySelector(".tl-bottom-pill-slot > .tl-bottom-pill"),
      HTMLButtonElement,
      "↓先頭に移動↓",
    );
    expect(pill.textContent).toBe("↓先頭に移動↓");
    expect(root.querySelector(".tl-tail")).not.toBeNull();
    await act(() => top.click());
    await act(() => pill.click());
    expect(scroller.scrollTop).toBe(scroller.scrollHeight);
  });
});
