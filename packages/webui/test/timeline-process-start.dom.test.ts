// The mark of when the session's current Claude Code process started
// (DR-0054 §12), mounted in a Timeline: it comes from the session's agents row
// (not a row of the transcript) and stands among the rows by its time — at the
// top for a new session, between the rows of a session gone on since, at the
// bottom right after a restart or a resume — and moves there on a restart.
// The pure placement rule is fixed in process-start.test.ts.
//
// The rows are stamped at noon UTC, so the day bands (DR-0054) above them fall
// on the same local date in any zone from UTC-12 to UTC+11 and the sequence
// reads the same wherever the test runs.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { AgentInfo } from "@ccmsg/protocol";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { AgentRef, TimelineFilter } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { formatClockTime } from "../src/client/utils.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import { instanceOf } from "./helpers.ts";
import { withDom } from "./dom.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  endOf,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
  uuidOf,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();

beforeEach(() => {
  setSystemTime(Date.parse("2027-01-01T00:00:00Z"));
  localStorage.clear();
});

afterEach(async () => {
  await mounted.unmount();
  setSystemTime();
});

/** noon UTC of 2027-01-12, plus `minutes`. */
function at(minutes: number): string {
  return new Date(Date.parse("2027-01-12T12:00:00Z") + minutes * 60_000).toISOString();
}

/** A user prompt and its answer, both at `ts` (uuid `u<n>` / `a<n>`). */
function exchangeAt(n: number, ts: string): string[] {
  return [
    jsonl(userContentRow(`question ${n}`, { uuid: uuidOf("u", n), timestamp: ts })),
    jsonl(assistantContentRow([textBlock(`answer ${n}`)], { uuid: uuidOf("a", n), timestamp: ts })),
  ];
}

function agentRow(startedAt: string, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    pid: 4242,
    cwd: "/work/repo",
    kind: "interactive",
    startedAt: Date.parse(startedAt),
    version: "2.1.310",
    sessionId: SID,
    config_dir: "/c",
    ...overrides,
  };
}

function TimelineOf({ agent }: { agent: AgentRef | null }) {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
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

interface View {
  root: HTMLElement;
  store: Store;
  ws: FakeTranscriptWs;
}

async function open(options: {
  rows: readonly string[];
  agents: readonly AgentInfo[];
  start?: number;
  agent?: AgentRef;
}): Promise<View> {
  const store = timelineStore(options.agent !== undefined ? { agent: options.agent } : {});
  store.dispatch({ type: "agents/loaded", agents: [...options.agents] });
  const ws = new FakeTranscriptWs(store);
  const root = await mounted.mount(
    store,
    ws.handle,
    h(TimelineOf, { agent: options.agent ?? null }),
  );
  await ws.lastRead().answer(page(options.rows, options.start ?? 0));
  return { root, store, ws };
}

async function setAgents(view: View, agents: readonly AgentInfo[]): Promise<void> {
  await act(() => view.store.dispatch({ type: "agents/loaded", agents: [...agents] }));
}

function lines(root: HTMLElement): HTMLElement {
  return instanceOf(root.querySelector(".tl-lines"), HTMLElement, ".tl-lines");
}

/** What the mark of a start at `ts` says. */
function startWords(ts: string, version: string | null = "2.1.310"): string {
  return `プロセス起動 ${formatClockTime(ts)}${version !== null ? ` · claude v${version}` : ""}`;
}

/** The children of `.tl-lines` shown on the whole Timeline, as words: the mark
 * of the process start as `start: <its words>`, a day band as `day`, an item
 * with a position as its uuid. */
function sequence(root: HTMLElement): string[] {
  return [...lines(root).children].flatMap((child): string[] => {
    if (!(child instanceof HTMLElement)) return [];
    const views = child.dataset.tlViews?.split(" ");
    if (views !== undefined && !views.includes("all")) return [];
    const marker = child.dataset.tlMarker;
    if (marker === "process-start") return [`start: ${child.getAttribute("aria-label") ?? ""}`];
    if (marker === "day") return ["day"];
    const uuid = child.dataset.timelineUuid;
    return uuid !== undefined ? [uuid] : [];
  });
}

function marks(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("[data-tl-marker='process-start']")];
}

const ROWS = [...exchangeAt(1, at(0)), ...exchangeAt(2, at(10)), ...exchangeAt(3, at(20))];

describe("the mark of the process start", () => {
  // kawaz (2026-12-11): a new process of a new session is at the top, under
  // the band of its day (the mark is the first item of the day).
  test("is at the top for a new session", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(-1))] });
    expect(sequence(view.root)).toEqual([
      "day",
      `start: ${startWords(at(-1))}`,
      uuidOf("u", 1),
      uuidOf("a", 1),
      uuidOf("u", 2),
      uuidOf("a", 2),
      uuidOf("u", 3),
      uuidOf("a", 3),
    ]);
  });

  // A session that has gone on since its process started: one mark, between
  // the rows before and after the start.
  test("is between the rows of a session gone on since", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(5))] });
    expect(sequence(view.root)).toEqual([
      "day",
      uuidOf("u", 1),
      uuidOf("a", 1),
      `start: ${startWords(at(5))}`,
      uuidOf("u", 2),
      uuidOf("a", 2),
      uuidOf("u", 3),
      uuidOf("a", 3),
    ]);
    expect(marks(view.root)).toHaveLength(1);
  });

  // Right after a restart or a resume, before the new process has written a
  // row: at the bottom.
  test("is at the bottom right after a restart or a resume", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(30))] });
    expect(sequence(view.root).at(-1)).toBe(`start: ${startWords(at(30))}`);
    expect(marks(view.root)).toHaveLength(1);
  });

  // kawaz (2026-12-11): on a restart the mark leaves the old process's place
  // and moves to the new process's, the bottom at that moment. It is the same
  // mark that moves, not a second one.
  test("moves from the old place to the bottom on a restart", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(5))] });
    const before = marks(view.root);
    expect(before).toHaveLength(1);

    await setAgents(view, [agentRow(at(30), { pid: 5151, version: "2.1.311" })]);
    expect(sequence(view.root)).toEqual([
      "day",
      uuidOf("u", 1),
      uuidOf("a", 1),
      uuidOf("u", 2),
      uuidOf("a", 2),
      uuidOf("u", 3),
      uuidOf("a", 3),
      `start: ${startWords(at(30), "2.1.311")}`,
    ]);
    expect(marks(view.root)).toHaveLength(1);
  });

  // 統括の判断 (2026-12-11): two processes on the session id, the later one.
  test("marks the process started later of two on the session", async () => {
    const view = await open({
      rows: ROWS,
      agents: [agentRow(at(15), { pid: 2 }), agentRow(at(5), { pid: 1 })],
    });
    expect(marks(view.root).map((mark) => mark.getAttribute("aria-label"))).toEqual([
      startWords(at(15)),
    ]);
    expect(sequence(view.root).indexOf(`start: ${startWords(at(15))}`)).toBe(
      sequence(view.root).indexOf(uuidOf("u", 3)) - 1,
    );
  });

  // 統括の判断 (2026-12-11): a start older than the loaded window, while older
  // rows are unread, is not drawn at the window's top; reading the older page
  // in brings it in at its place.
  test("is not in the window when it is older than it, and comes in with the older rows", async () => {
    const older = [...exchangeAt(1, at(0)), ...exchangeAt(2, at(10))];
    const newer = exchangeAt(3, at(20));
    const view = await open({
      rows: newer,
      start: endOf(older, 0),
      agents: [agentRow(at(5))],
    });
    expect(marks(view.root)).toHaveLength(0);

    const button = instanceOf(
      view.root.querySelector('.tl-load-older button[data-placement="above"]'),
      HTMLButtonElement,
      "過去分を上に読み込む",
    );
    await act(() => button.click());
    await view.ws.lastRead().answer(page(older, 0));
    expect(sequence(view.root)).toEqual([
      "day",
      uuidOf("u", 1),
      uuidOf("a", 1),
      `start: ${startWords(at(5))}`,
      uuidOf("u", 2),
      uuidOf("a", 2),
      uuidOf("u", 3),
      uuidOf("a", 3),
    ]);
  });

  test("says no version when the process's record names none", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(5), { version: undefined })] });
    expect(marks(view.root).map((mark) => mark.getAttribute("aria-label"))).toEqual([
      startWords(at(5), null),
    ]);
  });

  // The mark is a mark, not a row of the conversation (DR-0054 §5): no
  // position, no kind of bubble (so every filter hides it, app.css), no view
  // list (it is the whole Timeline's only), and words drawn from `data-label`.
  test("is a mark of the whole Timeline, not a row", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(5))] });
    const [mark] = marks(view.root);
    const el = instanceOf(mark, HTMLElement, "the mark");
    expect(el.parentElement).toBe(lines(view.root));
    expect(el.getAttribute("role")).toBe("separator");
    expect(el.dataset.timelineUuid).toBeUndefined();
    expect(el.dataset.notif).toBeUndefined();
    expect(el.dataset.tlViews).toBeUndefined();
    expect(el.textContent).toBe("");
    expect(el.querySelector("[data-label]")?.getAttribute("data-label")).toBe(startWords(at(5)));
  });

  test("is not drawn when the session has no live process", async () => {
    const view = await open({
      rows: ROWS,
      agents: [agentRow(at(5), { sessionId: "aaaaaaaa-0000-4000-8000-000000000002" })],
    });
    expect(marks(view.root)).toHaveLength(0);
  });

  // An agent's Timeline is the agent's transcript, not the session's process.
  test("is not drawn on an agent's Timeline", async () => {
    const view = await open({
      rows: ROWS,
      agents: [agentRow(at(5))],
      agent: { agentId: "a1b2c3" },
    });
    expect(marks(view.root)).toHaveLength(0);
  });
});

describe("under a filter", () => {
  async function filterTo(store: Store, filter: TimelineFilter): Promise<void> {
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, position: "head", filter },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
  }

  // The filter shows one kind of bubble; the day marks it decides over leave
  // the process start out (it is in the whole Timeline's marks only).
  test("puts no band of its own day for the mark", async () => {
    const view = await open({ rows: ROWS, agents: [agentRow(at(-60 * 24))] });
    await filterTo(view.store, "prompt");
    const promptBands = [...lines(view.root).children].filter(
      (child) =>
        child instanceof HTMLElement &&
        child.dataset.tlMarker === "day" &&
        child.dataset.tlViews?.split(" ").includes("prompt") === true,
    );
    expect(promptBands).toHaveLength(1);
  });
});
