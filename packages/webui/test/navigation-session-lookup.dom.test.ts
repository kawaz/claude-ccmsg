// Opening a session's URL in the webui: whether the session exists is the
// daemon's to say (session_search by its sid, DR-0021), not what is live here.
//
// 何を保証するか (kawaz 2026-12-07):
//   - 終了済みのセッション (peers にも agents の行にも栞にも無いが transcript はある)
//     の URL は、webui の中の遷移でも full load でも 404 にならず、Timeline / Status が
//     開く (daemon の lookup のヒットが searchHit として store に入る)
//   - transcript の無い sid の URL は、遷移でも full load でも同じ 404
//     (missingTarget = { kind: "session", id }) になる。遷移の時は URL を入れず、元の
//     画面が残る
//   - 生きているセッションは daemon に聞かない。答えが来ない (接続していない) 時は 404
//     にせず通す
//
// The Navigation API is not in happy-dom: `window.navigation` is a stand-in
// that fires `navigate` the way the browser does for a same-document
// navigation (cancelable unless it is a traverse) and commits the URL with
// history.pushState / replaceState when a listener intercepts it.
import { afterEach, describe, expect, test } from "bun:test";
import type { PeerInfo, ReplyOf, SessionSearchHit } from "@ccmsg/protocol";
import { setupNavigation } from "../src/client/navigation.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { peerLocation, stubProperty } from "./helpers.ts";

withDom();

const ENDED = "aaaaaaaa-0000-4000-8000-0000000000e1";
const NOWHERE = "aaaaaaaa-0000-4000-8000-0000000000f0";
const LIVE = "aaaaaaaa-0000-4000-8000-0000000000a1";

const LIVE_PEER: PeerInfo = {
  sid: LIVE,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: "/work/.claude/projects/repo/live.jsonl",
};

const ENDED_HIT: SessionSearchHit = {
  sid: ENDED,
  config_dir: "/home/u/.claude",
  file: `/home/u/.claude/projects/-work-repo/${ENDED}.jsonl`,
  cwd: "/work/repo",
  repo: null,
  ws: null,
  latest_match_at: "2030-01-01T00:00:00.000Z",
  updated_at: "2030-01-01T00:10:00.000Z",
  size: 1234,
  matches: [],
  title: "repo 20300101T0000",
};

type NavigateOptions = { history?: "auto" | "push" | "replace"; info?: unknown };

/** The part of the Navigation API setupNavigation uses. The event is a plain
 * object with the members the listener reads: happy-dom has no NavigateEvent,
 * and its EventTarget is not the one this module was evaluated with. */
class FakeNavigation {
  private readonly listeners: Array<(event: FakeNavigateEvent) => void> = [];

  addEventListener(_type: "navigate", listener: (event: FakeNavigateEvent) => void): void {
    this.listeners.push(listener);
  }

  navigate(url: string, options: NavigateOptions = {}): void {
    this.fire(url, options.history === "replace" ? "replace" : "push", options.info);
  }

  /** A back / forward to `url`: not cancelable here (as in the browser
   * without a user activation). */
  traverse(url: string): void {
    this.fire(url, "traverse", undefined);
  }

  private fire(url: string, navigationType: string, info: unknown): void {
    const destination = new URL(url, location.href);
    const event: FakeNavigateEvent = {
      canIntercept: true,
      cancelable: navigationType !== "traverse",
      downloadRequest: null,
      hashChange: false,
      navigationType,
      destination: { url: destination.href },
      info,
      defaultPrevented: false,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      intercept(options) {
        this.handler = options.handler;
      },
    };
    for (const listener of this.listeners) listener(event);
    if (event.defaultPrevented) return;
    const path = `${destination.pathname}${destination.search}${destination.hash}`;
    if (navigationType === "replace") history.replaceState(null, "", path);
    else history.pushState(null, "", path);
    event.handler?.();
  }
}

type FakeNavigateEvent = {
  canIntercept: boolean;
  cancelable: boolean;
  downloadRequest: null;
  hashChange: boolean;
  navigationType: string;
  destination: { url: string };
  info: unknown;
  defaultPrevented: boolean;
  handler?: () => void;
  preventDefault(): void;
  intercept(options: { handler: () => void }): void;
};

/** A store with the live lists in (one live peer) and the socket connected. */
function hydratedStore(): Store {
  const store = createStore(initialState());
  store.dispatch({ type: "conn/status", status: "connected" });
  store.dispatch({ type: "peers/loaded", peers: [LIVE_PEER] });
  store.dispatch({ type: "agents/loaded", agents: [] });
  return store;
}

/** A ws whose session_search finds `ENDED`'s transcript and no other; with
 * `connected: false` it rejects the way a request on a closed socket does. */
function daemon(store: Store, { connected = true } = {}) {
  const searched: Array<string | undefined> = [];
  const base = createWsClient((action) => store.dispatch(action));
  const ws = {
    ...base,
    sessionSearch: (
      params: Parameters<typeof base.sessionSearch>[0],
    ): Promise<ReplyOf<"session_search">> => {
      searched.push(params.sid);
      if (!connected) return Promise.reject(new Error("not connected"));
      return Promise.resolve({
        ok: true,
        hits: params.sid === ENDED ? [ENDED_HIT] : [],
        files_total: 1,
        files_searched: 1,
        oldest_searched_mtime: null,
        ended_by: "all",
      });
    },
  };
  return { ws, searched };
}

let restoreNavigation = (): void => {};
afterEach(() => {
  restoreNavigation();
  history.replaceState(null, "", "/");
});

/** Starts the webui's navigation on `path` (the full load) with a fresh
 * stand-in `window.navigation`. */
function load(path: string, store: Store, ws: ReturnType<typeof daemon>["ws"]): FakeNavigation {
  history.replaceState(null, "", path);
  const navigation = new FakeNavigation();
  restoreNavigation = stubProperty(window, "navigation", {
    value: navigation,
    configurable: true,
    writable: true,
  });
  setupNavigation(store, ws);
  return navigation;
}

/** Lets the lookups' replies and what they set off run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("navigating in the webui to a session's URL", () => {
  test("an ended session with a transcript opens its Timeline, not the 404", async () => {
    const store = hydratedStore();
    const { ws, searched } = daemon(store);
    const navigation = load("/", store, ws);

    navigation.navigate(`/s/${ENDED}/timeline/head`, { history: "push" });
    await settle();

    expect(searched).toEqual([ENDED]);
    const state = store.getState();
    expect(state.missingTarget).toBeNull();
    expect(state.view).toBe("timeline");
    expect(state.currentSid).toBe(ENDED);
    expect(state.sessionTrees.get(ENDED)?.searchHit).toEqual(ENDED_HIT);
    expect(location.pathname).toBe(`/s/${ENDED}/timeline/head`);
  });

  test("its Status tab opens too", async () => {
    const store = hydratedStore();
    const { ws } = daemon(store);
    const navigation = load("/", store, ws);

    navigation.navigate(`/s/${ENDED}/status`, { history: "push" });
    await settle();

    expect(store.getState().missingTarget).toBeNull();
    expect(store.getState().currentTab).toBe("status");
    expect(location.pathname).toBe(`/s/${ENDED}/status`);
  });

  test("a sid with no transcript is the 404, and the screen it was left from stays", async () => {
    const store = hydratedStore();
    const { ws, searched } = daemon(store);
    const navigation = load(`/s/${LIVE}/timeline/head`, store, ws);

    navigation.navigate(`/s/${NOWHERE}/timeline/head`, { history: "push" });
    await settle();

    expect(searched).toEqual([NOWHERE]);
    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
    // The URL was not let in: 元の画面に戻る returns to where the user was.
    expect(location.pathname).toBe(`/s/${LIVE}/timeline/head`);
    expect(store.getState().currentSid).toBe(LIVE);
  });

  test("a back / forward to a sid with no transcript goes in, then shows the same 404", async () => {
    const store = hydratedStore();
    const { ws } = daemon(store);
    const navigation = load("/", store, ws);

    navigation.traverse(`/s/${NOWHERE}/timeline/head`);
    await settle();

    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
  });

  test("a live session is not asked of the daemon", async () => {
    const store = hydratedStore();
    const { ws, searched } = daemon(store);
    const navigation = load("/", store, ws);

    navigation.navigate(`/s/${LIVE}/timeline/head`, { history: "push" });
    await settle();

    expect(searched).toEqual([]);
    expect(store.getState().missingTarget).toBeNull();
    expect(store.getState().currentSid).toBe(LIVE);
  });

  test("no answer from the daemon lets the URL in rather than calling it missing", async () => {
    const store = hydratedStore();
    const { ws, searched } = daemon(store, { connected: false });
    const navigation = load("/", store, ws);

    navigation.navigate(`/s/${NOWHERE}/timeline/head`, { history: "push" });
    await settle();

    expect(searched).toEqual([NOWHERE]);
    expect(store.getState().missingTarget).toBeNull();
    expect(store.getState().currentSid).toBe(NOWHERE);
    expect(location.pathname).toBe(`/s/${NOWHERE}/timeline/head`);
  });

  test("an answer arriving after the user went on is dropped", async () => {
    const store = hydratedStore();
    const { ws } = daemon(store);
    const navigation = load("/", store, ws);

    navigation.navigate(`/s/${NOWHERE}/timeline/head`, { history: "push" });
    navigation.navigate(`/s/${LIVE}/timeline/head`, { history: "push" });
    await settle();

    expect(store.getState().missingTarget).toBeNull();
    expect(store.getState().currentSid).toBe(LIVE);
    expect(location.pathname).toBe(`/s/${LIVE}/timeline/head`);
  });
});

describe("loading a session's URL in full", () => {
  test("an ended session with a transcript opens, not the 404", async () => {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    const { ws } = daemon(store);
    load(`/s/${ENDED}/timeline/head`, store, ws);
    store.dispatch({ type: "peers/loaded", peers: [LIVE_PEER] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    await settle();

    expect(store.getState().missingTarget).toBeNull();
    expect(store.getState().currentSid).toBe(ENDED);
    expect(store.getState().sessionTrees.get(ENDED)?.searchHit).toEqual(ENDED_HIT);
  });

  test("a sid with no transcript is the same 404 a navigation gets", async () => {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    const { ws } = daemon(store);
    load(`/s/${NOWHERE}/timeline/head`, store, ws);
    // Nothing is decided before the live lists are in.
    await settle();
    expect(store.getState().missingTarget).toBeNull();

    store.dispatch({ type: "peers/loaded", peers: [LIVE_PEER] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    await settle();

    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
  });

  test("the session's root URL of a sid with no transcript is the 404 too", async () => {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    const { ws } = daemon(store);
    load(`/s/${NOWHERE}`, store, ws);
    store.dispatch({ type: "peers/loaded", peers: [LIVE_PEER] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    await settle();

    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
  });

  test("the session's root URL of an ended session goes on to its Timeline", async () => {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    const { ws } = daemon(store);
    load(`/s/${ENDED}`, store, ws);
    store.dispatch({ type: "peers/loaded", peers: [LIVE_PEER] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    await settle();

    expect(store.getState().missingTarget).toBeNull();
    expect(location.pathname).toBe(`/s/${ENDED}/timeline/head`);
    expect(store.getState().view).toBe("timeline");
  });
});
