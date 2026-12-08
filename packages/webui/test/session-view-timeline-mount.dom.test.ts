// SessionView's Timeline tab keeps one Timeline mounted while the session's
// agent tree comes and goes. The status snapshot arrives after the Timeline
// has mounted (and is cleared whenever the session is left), so a Timeline
// that moved into another layout when the tree arrived would be torn down and
// mounted again: its arrival read and live-tail subscription would run twice,
// and its scroll and fold state would start over. The agent list beside it is
// there all along (kawaz 2026-11-22), the main row alone until the tree
// arrives.
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { SessionView } from "../src/client/components/SessionView.tsx";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import type { WsHandle } from "../src/client/ws.ts";
import { defined, stubProperty, peerLocation } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { fullSessionStatusSnapshot } from "./session-status-fixture.ts";
import { exchange, FakeTranscriptWs, Mounted, page, SID } from "./timeline-harness.ts";

withDom();

const PEER: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: "/work/.claude/projects/repo/session.jsonl",
};

const mounted = new Mounted();
afterEach(() => mounted.unmount());

function connectedStore(): Store {
  const store = createStore(initialState());
  store.dispatch({ type: "peers/loaded", peers: [PEER] });
  store.dispatch({ type: "conn/status", status: "connected" });
  return store;
}

/** The transcript requests are recorded; the status subscription is answered
 * by the test dispatching the snapshot itself. */
function wsFor(store: Store): { fake: FakeTranscriptWs; ws: WsHandle } {
  const fake = new FakeTranscriptWs(store);
  const ws: WsHandle = {
    ...fake.handle,
    sessionStatusSubscribe: () => new Promise(() => {}),
    sessionStatusUnsubscribe: (sid) => Promise.resolve({ ok: true, sid }),
  };
  return { fake, ws };
}

describe("SessionView Timeline tab", () => {
  test("the agent list is there before, with and after the agent tree, and the Timeline is not mounted again", async () => {
    const store = connectedStore();
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(exchange(1)));
    expect(fake.reads).toHaveLength(1);
    expect(fake.subscribes).toEqual([SID]);
    const tree = defined(root.querySelector(".timeline-pane-tree"), "the agent list");
    expect(tree.querySelector(".agent-tree-row .agent-tree-label")?.textContent).toBe("main");
    expect(tree.querySelector(".agent-tree-header")).toBeNull();

    await act(() =>
      store.dispatch({
        type: "session-status/loaded",
        sid: SID,
        snapshot: fullSessionStatusSnapshot(),
      }),
    );
    expect(root.querySelector(".timeline-pane-tree")).toBe(tree);
    expect(tree.querySelector(".agent-tree-header")).not.toBeNull();
    await act(() => store.dispatch({ type: "session-status/cleared", sid: SID }));
    expect(root.querySelector(".timeline-pane-tree")).toBe(tree);
    expect(tree.querySelector(".agent-tree-header")).toBeNull();

    expect(fake.reads).toHaveLength(1);
    expect(fake.subscribes).toEqual([SID]);
    expect(fake.unsubscribes).toEqual([]);
    expect(root.textContent).toContain("question 1");
  });
});

// エージェントツリーの main の行は、peers と agents の行の両方が届き、どちらにも
// セッションが居ない場合のみ終了した行にする (DR-0072 の「実装で仮に決めた点」)。
// peers が未着の間に終了した行として表示し、届いた後に戻ると、動作中のセッションを
// 開くたびに main の行が一瞬灰色になる。
describe("the main row of the agent list while the peers are on their way", () => {
  /** The session's Timeline is opened from its bookmark (its transcript file),
   * before the peers and the agents rows have come. */
  function bookmarkedStore(): Store {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    store.dispatch({
      type: "session-bookmarks/added",
      bookmark: {
        sid: SID,
        cwd: "/work/repo",
        repo: null,
        ws: null,
        title: null,
        file: "/work/.claude/projects/repo/session.jsonl",
        updated_at: "2026-12-08T00:00:00.000Z",
      },
    });
    return store;
  }

  const mainRowClasses = (root: Element): string[] => {
    const row = defined(root.querySelector(".agent-tree-root > li > .agent-tree-row"), "main");
    return [...row.classList].toSorted();
  };

  test("is not ended before the peers come, and stays as it is when they name the session", async () => {
    const store = bookmarkedStore();
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(exchange(1)));
    const before = mainRowClasses(root);
    expect(before).not.toContain("agent-tree-row-ended");
    await act(() => store.dispatch({ type: "peers/loaded", peers: [PEER] }));
    await act(() => store.dispatch({ type: "agents/loaded", agents: [] }));
    expect(mainRowClasses(root)).toEqual(before);
  });

  test("is ended once the peers and the agents rows have come without the session", async () => {
    const store = bookmarkedStore();
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(exchange(1)));
    await act(() => store.dispatch({ type: "peers/loaded", peers: [] }));
    expect(mainRowClasses(root)).not.toContain("agent-tree-row-ended");
    await act(() => store.dispatch({ type: "agents/loaded", agents: [] }));
    expect(mainRowClasses(root)).toContain("agent-tree-row-ended");
  });
});

// storage.ts「レイアウト寸法」: a window that has not moved the splitter writes
// nothing, and keeps reading the last value any window used (or the default).
describe("the Timeline tab's pane ratio", () => {
  const KEY = "ccmsg.timelinePaneRatio";

  test("is not written on mount, only when the splitter is moved", async () => {
    localStorage.removeItem(KEY);
    sessionStorage.removeItem(KEY);
    const store = connectedStore();
    const { fake, ws } = wsFor(store);
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
    );
    await fake.lastRead().answer(page(exchange(1)));
    await act(() =>
      store.dispatch({
        type: "session-status/loaded",
        sid: SID,
        snapshot: fullSessionStatusSnapshot(),
      }),
    );
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem(KEY)).toBeNull();

    const panes = defined(root.querySelector(".session-panes"), "the Timeline tab's panes");
    const restore = stubProperty(panes, "getBoundingClientRect", {
      value: () => new DOMRect(0, 0, 1000, 600),
    });
    try {
      const splitter = defined(root.querySelector(".session-splitter"), "the splitter");
      await act(() => {
        splitter.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
        splitter.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 400 }),
        );
        splitter.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      });
    } finally {
      restore();
    }
    expect(localStorage.getItem(KEY)).toBe("0.4");
    expect(sessionStorage.getItem(KEY)).toBe("0.4");
  });
});
