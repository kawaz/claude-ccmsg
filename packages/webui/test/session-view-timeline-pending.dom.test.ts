// 何を保証するか (kawaz 2026-12-08): prompt なしで起動したセッション (hooks module は起動時に名乗って peers に居るが、transcript はまだ無く transcript_path を名乗らない) の Timeline タブは、NO_TRANSCRIPT_MESSAGE を表示せずに空の Timeline を表示し、Status など別のタブへ移った後も無効にならない。
// 最初の prompt で transcript が作られ、daemon が peers の行に transcript_path を載せて配信すると、リロードなしで読み込みと購読を始めて内容を表示する。
// transcript が既にあるセッションは最初から内容を表示する。
// 何も名指さない sid (peers にも agents の行にも栞・検索のヒットにも無い) だけが、今のエラー文を表示しタブを無効にする。
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { NO_TRANSCRIPT_MESSAGE, SessionView } from "../src/client/components/SessionView.tsx";
import { timelineHref, type SessionTab } from "../src/client/locator.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import type { WsHandle } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { peerLocation } from "./helpers.ts";
import { exchange, FakeTranscriptWs, Mounted, page, SID } from "./timeline-harness.ts";

withDom();

/** A session its hooks module named as it started, before any prompt: no
 * transcript_path on its peers row. */
const STARTED: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
};

/** The same session once the first prompt made its transcript. */
const WITH_TRANSCRIPT: PeerInfo = {
  ...STARTED,
  transcript_path: "/work/.claude/projects/repo/session.jsonl",
};

const mounted = new Mounted();
afterEach(() => mounted.unmount());

function connectedStore(peers: readonly PeerInfo[]): Store {
  const store = createStore(initialState());
  store.dispatch({ type: "peers/loaded", peers: [...peers] });
  store.dispatch({ type: "conn/status", status: "connected" });
  return store;
}

/** The transcript requests are recorded; the status subscription is never
 * answered (the Status tab's values are not what is looked at here). */
function wsFor(store: Store): { fake: FakeTranscriptWs; ws: WsHandle } {
  const fake = new FakeTranscriptWs(store);
  const ws: WsHandle = {
    ...fake.handle,
    sessionStatusSubscribe: () => new Promise(() => {}),
    sessionStatusUnsubscribe: (sid) => Promise.resolve({ ok: true, sid }),
  };
  return { fake, ws };
}

function view(tab: SessionTab) {
  return h(SessionView, { sid: SID, tab, agent: null, active: true });
}

/** The Timeline tab in the tab row. */
function timelineTab(root: HTMLElement): Element {
  const found = [...root.querySelectorAll(".session-tabs-list .session-tab")].find(
    (tab) => tab.textContent === "Timeline",
  );
  if (found === undefined) throw new Error("expected the Timeline tab, found none");
  return found;
}

function timelinePanel(root: HTMLElement): Element | null {
  return root.querySelector('[data-session-tab="timeline"]');
}

describe("the Timeline of a session started without a prompt", () => {
  test("an empty Timeline, without the error text, and nothing read yet", async () => {
    const store = connectedStore([STARTED]);
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(store, ws, view("timeline"));

    expect(root.textContent).not.toContain(NO_TRANSCRIPT_MESSAGE);
    const panel = timelinePanel(root);
    expect(panel?.querySelector("[data-timeline-pending]")).not.toBeNull();
    expect(panel?.querySelector(".tl-loading")).toBeNull();
    expect(timelineTab(root).tagName).toBe("A");
    expect(timelineTab(root).getAttribute("aria-disabled")).toBeNull();
    expect(fake.reads).toHaveLength(0);
    expect(fake.subscribes).toEqual([]);
  });

  test("after moving to Status, the Timeline tab can still be chosen", async () => {
    const store = connectedStore([STARTED]);
    const { ws } = wsFor(store);
    const root = await mounted.mount(store, ws, view("timeline"));
    await mounted.rerender(store, ws, view("status"));

    const tab = timelineTab(root);
    expect(tab.tagName).toBe("A");
    expect(tab.getAttribute("aria-disabled")).toBeNull();
    expect(tab.classList.contains("disabled")).toBe(false);
    expect(tab.getAttribute("href")).toBe(timelineHref(SID));
    expect(root.textContent).not.toContain(NO_TRANSCRIPT_MESSAGE);

    await mounted.rerender(store, ws, view("timeline"));
    expect(timelinePanel(root)?.querySelector("[data-timeline-pending]")).not.toBeNull();
  });

  // The peers row the daemon pushes once the transcript is made is the event
  // the Timeline waits for; no reload, no polling.
  test("once the peers row names the transcript, it is read, followed and shown", async () => {
    const store = connectedStore([STARTED]);
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(store, ws, view("timeline"));
    expect(fake.reads).toHaveLength(0);

    await act(() => store.dispatch({ type: "peers/loaded", peers: [WITH_TRANSCRIPT] }));
    expect(fake.reads).toHaveLength(1);
    await fake.lastRead().answer(page(exchange(1)));
    expect(fake.subscribes).toEqual([SID]);
    expect(timelinePanel(root)?.querySelector("[data-timeline-pending]")).toBeNull();
    expect(root.textContent).toContain("question 1");
    expect(root.textContent).not.toContain(NO_TRANSCRIPT_MESSAGE);
  });
});

describe("the Timeline of a session whose transcript is there", () => {
  test("its transcript is read and shown from the start", async () => {
    const store = connectedStore([WITH_TRANSCRIPT]);
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(store, ws, view("timeline"));
    expect(fake.reads).toHaveLength(1);
    await fake.lastRead().answer(page(exchange(2)));
    expect(root.textContent).toContain("question 2");
    expect(timelinePanel(root)?.querySelector("[data-timeline-pending]")).toBeNull();
  });
});

describe("the Timeline of a sid nothing names", () => {
  test("says NO_TRANSCRIPT_MESSAGE, its tab disabled, and reads nothing", async () => {
    const store = connectedStore([]);
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(store, ws, view("timeline"));

    expect(timelinePanel(root)?.textContent).toBe(NO_TRANSCRIPT_MESSAGE);
    const tab = timelineTab(root);
    expect(tab.tagName).toBe("SPAN");
    expect(tab.getAttribute("aria-disabled")).toBe("true");
    expect(tab.getAttribute("title")).toBe(NO_TRANSCRIPT_MESSAGE);
    expect(fake.reads).toHaveLength(0);
  });
});
