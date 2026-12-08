// The sidebar as a column of folds (DR-0043), mounted: it starts with only
// SESSIONS open; SESSIONS and ROOMS start there again on every load, while
// GLOBALS comes back as the window left it (sessionStorage); the buttons on SESSIONS' heading never open or close it because they sit beside
// the toggle rather than inside it, ROOMS fetches its list on the first open,
// and GLOBALS carries the endpoint, the daemon's version (which the Status tab
// no longer repeats), the host's Claude Code version and the userscript's
// line (DR-0057, whose own test is userscript-globals.dom.test.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type {
  AgentInfo,
  ErrorResponse,
  ReplyOf,
  SessionEnvResponse,
  SessionKillResponse,
  SessionRestartResponse,
  RequestOverrideResponse,
} from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { Sidebar } from "../src/client/components/Sidebar.tsx";
import { sidebarFoldStorageKey } from "../src/client/components/SidebarFold.tsx";
import { StatusPanel, useSessionRestart } from "../src/client/components/StatusPanel.tsx";
import {
  DRAWER_WIDTH_KEY,
  FORM_WIDTH_KEY,
  SIDEBAR_LIST_HEIGHT_KEY,
  SIDEBAR_WIDTH_KEY,
} from "../src/client/sidebar-panes.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { SIDEBAR_PANEL_KEY } from "../src/client/sidebar-panel.ts";
import { defined, instanceOf, stubProperty } from "./helpers.ts";

withDom();

const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const FOLDS = ["sidebar-sessions", "sidebar-rooms", "sidebar-globals"] as const;

let roots: HTMLElement[] = [];
let restores: (() => void)[] = [];
afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  for (const restore of restores) restore();
  restores = [];
  // GLOBALS' open state is the window's (sessionStorage): what one test left
  // is not the next one's.
  sessionStorage.removeItem(sidebarFoldStorageKey("sidebar-globals"));
  // The open form panel is the window's too (sidebar-panel.ts).
  sessionStorage.removeItem(SIDEBAR_PANEL_KEY);
});

/** What the mounted sidebar asked the daemon and the navigation for. Each
 * claude_update waits on its own entry of `updates` until the test answers. */
interface Calls {
  rooms: number;
  peers: number;
  navigations: string[];
  assigned: string[];
  updates: PromiseWithResolvers<ReplyOf<"claude_update">>[];
}

function agentRow(startedAt: number, version?: string): AgentInfo {
  return {
    pid: 1,
    cwd: "/w",
    kind: "interactive",
    startedAt,
    sessionId: SID,
    config_dir: "/c",
    ...(version !== undefined ? { version } : {}),
  };
}

async function mountSidebar(
  prepare: (store: Store) => void = () => {},
): Promise<{ root: HTMLElement; calls: Calls; store: Store }> {
  const calls: Calls = { rooms: 0, peers: 0, navigations: [], assigned: [], updates: [] };
  const store = createStore(initialState());
  store.dispatch({ type: "launch/availability", available: true });
  prepare(store);
  const ws: WsHandle = {
    ...createWsClient((action) => store.dispatch(action)),
    rooms: (): Promise<ReplyOf<"rooms">> => {
      calls.rooms++;
      return Promise.resolve({ ok: true, rooms: [] });
    },
    peers: (): Promise<ReplyOf<"peers">> => {
      calls.peers++;
      return Promise.resolve({ ok: true, peers: [] });
    },
    claudeUpdate: (): Promise<ReplyOf<"claude_update">> => {
      const reply = Promise.withResolvers<ReplyOf<"claude_update">>();
      calls.updates.push(reply);
      return reply.promise;
    },
  };
  // The panel toggles navigate (the URL is their state); the endpoint moves
  // the page. Neither is the fold's business, so both are only recorded.
  restores.push(
    stubProperty(window, "navigation", {
      value: { navigate: (url: string) => calls.navigations.push(url) },
      configurable: true,
    }),
    stubProperty(location, "assign", {
      value: (url: string) => calls.assigned.push(url),
      configurable: true,
    }),
  );
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  await act(() => render(h(AppContext.Provider, { value: { store, ws } }, h(Sidebar, null)), root));
  return { root, calls, store };
}

function toggleOf(root: HTMLElement, fold: string): HTMLButtonElement {
  return instanceOf(
    root.querySelector(`#${fold} > .sidebar-fold-head > h2 > button.sidebar-fold-toggle`),
    HTMLButtonElement,
    `the toggle of ${fold}`,
  );
}

function bodyOf(root: HTMLElement, fold: string): HTMLElement {
  return instanceOf(
    root.querySelector(`#${fold} > .sidebar-fold-body`),
    HTMLElement,
    `the body of ${fold}`,
  );
}

/** Which folds read open, both in what the toggle says and in what the body
 * shows — the two must never disagree. */
function openFolds(root: HTMLElement): string[] {
  return FOLDS.filter((fold) => {
    const expanded = toggleOf(root, fold).getAttribute("aria-expanded") === "true";
    const shown = !bodyOf(root, fold).hasAttribute("hidden");
    expect(shown).toBe(expanded);
    return expanded;
  });
}

/** Let a resolved reply run through its `.then` / `.finally` and the render
 * that follows. */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await act(() => Promise.resolve());
}

async function click(el: HTMLElement): Promise<void> {
  await act(() => {
    el.click();
  });
}

describe("the sidebar's folds", () => {
  test("start with only SESSIONS open, GLOBALS last in the column", async () => {
    const { root } = await mountSidebar();
    expect(openFolds(root)).toEqual(["sidebar-sessions"]);
    const column = defined(root.querySelector("#sidebar-lists"), "the column of folds");
    expect([...column.children].map((child) => child.id)).toEqual([...FOLDS]);
  });

  test("are a heading button naming a region it labels", async () => {
    const { root } = await mountSidebar();
    for (const fold of FOLDS) {
      const toggle = toggleOf(root, fold);
      const body = bodyOf(root, fold);
      expect(toggle.getAttribute("aria-controls")).toBe(body.id);
      expect(body.getAttribute("role")).toBe("region");
      expect(body.getAttribute("aria-labelledby")).toBe(toggle.id);
    }
    expect(toggleOf(root, "sidebar-sessions").textContent).toBe("Sessions");
    expect(toggleOf(root, "sidebar-rooms").textContent).toBe("Rooms (読み取り専用)");
    expect(toggleOf(root, "sidebar-globals").textContent).toBe("Globals");
  });

  test("open and close on their own, several at once", async () => {
    const { root } = await mountSidebar();
    await click(toggleOf(root, "sidebar-globals"));
    expect(openFolds(root)).toEqual(["sidebar-sessions", "sidebar-globals"]);
    await click(toggleOf(root, "sidebar-sessions"));
    expect(openFolds(root)).toEqual(["sidebar-globals"]);
    await click(toggleOf(root, "sidebar-rooms"));
    expect(openFolds(root)).toEqual(["sidebar-rooms", "sidebar-globals"]);
  });

  // SESSIONS and ROOMS are not kept: a reload starts them from the first
  // view whatever was left.
  test("SESSIONS and ROOMS start from the first view again on the next mount", async () => {
    const first = await mountSidebar();
    await click(toggleOf(first.root, "sidebar-sessions"));
    await click(toggleOf(first.root, "sidebar-rooms"));
    expect(openFolds(first.root)).toEqual(["sidebar-rooms"]);
    const second = await mountSidebar();
    expect(openFolds(second.root)).toEqual(["sidebar-sessions"]);
  });

  // GLOBALS is small enough to stay open on a desktop and is mostly closed on
  // a phone: each window keeps what it was left as, across reloads.
  test("GLOBALS comes back as this window left it, open or closed", async () => {
    const key = sidebarFoldStorageKey("sidebar-globals");
    const first = await mountSidebar();
    expect(sessionStorage.getItem(key)).toBeNull();
    await click(toggleOf(first.root, "sidebar-globals"));
    expect(sessionStorage.getItem(key)).toBe("open");
    const reloaded = await mountSidebar();
    expect(openFolds(reloaded.root)).toEqual(["sidebar-sessions", "sidebar-globals"]);
    await click(toggleOf(reloaded.root, "sidebar-globals"));
    expect(sessionStorage.getItem(key)).toBe("closed");
    const again = await mountSidebar();
    expect(openFolds(again.root)).toEqual(["sidebar-sessions"]);
  });

  test("a value it does not know under the key reads as never toggled", async () => {
    sessionStorage.setItem(sidebarFoldStorageKey("sidebar-globals"), "1");
    const { root } = await mountSidebar();
    expect(openFolds(root)).toEqual(["sidebar-sessions"]);
  });

  test("the buttons on SESSIONS' heading leave every fold as it was", async () => {
    const { root, calls, store } = await mountSidebar();
    const tools = defined(
      root.querySelector("#sidebar-sessions > .sidebar-fold-head > .sidebar-fold-tools"),
      "SESSIONS' tools",
    );
    const buttons = [...tools.querySelectorAll("button")];
    expect(buttons.map((b) => b.id)).toEqual([
      "session-creator-toggle",
      "session-search-toggle",
      "peers-sort",
      "peers-refresh",
    ]);
    for (const button of buttons) {
      await click(button);
      expect(openFolds(root)).toEqual(["sidebar-sessions"]);
    }
    // and each did its own job: the panel toggles open the form panel in the
    // store, outside the URL (DR-0075), the last one pressed staying open.
    expect(calls.navigations).toHaveLength(0);
    expect(store.getState().sidebarPanel).toBe("session-search");
    expect(calls.peers).toBe(1);
  });

  // The tools are the toggle's siblings: no interactive element inside
  // another, and nothing to stop a click on the way to the toggle.
  test("the toggle holds no button, link or field, and the tools are not inside it", async () => {
    const { root } = await mountSidebar();
    for (const fold of FOLDS) {
      const toggle = toggleOf(root, fold);
      expect(toggle.querySelectorAll("button, a, input, select, textarea")).toHaveLength(0);
    }
    const tools = defined(root.querySelector(".sidebar-fold-tools"), "SESSIONS' tools");
    expect(toggleOf(root, "sidebar-sessions").contains(tools)).toBe(false);
    expect(tools.parentElement?.className).toBe("sidebar-fold-head");
  });

  test("ROOMS fetches its list on the first open only", async () => {
    const { root, calls } = await mountSidebar();
    expect(calls.rooms).toBe(0);
    await click(toggleOf(root, "sidebar-rooms"));
    expect(calls.rooms).toBe(1);
    await click(toggleOf(root, "sidebar-rooms"));
    await click(toggleOf(root, "sidebar-rooms"));
    expect(calls.rooms).toBe(1);
  });

  // Find-in-page opens a closed body by itself and fires beforematch first;
  // the fold has to read open from then on, so closing it hides it again.
  test("a find-in-page match opens the fold it is in", async () => {
    const { root } = await mountSidebar();
    const body = bodyOf(root, "sidebar-globals");
    await act(() => {
      body.removeAttribute("hidden");
      body.dispatchEvent(new Event("beforematch"));
    });
    expect(openFolds(root)).toEqual(["sidebar-sessions", "sidebar-globals"]);
    await click(toggleOf(root, "sidebar-globals"));
    expect(openFolds(root)).toEqual(["sidebar-sessions"]);
  });
});

// storage.ts「レイアウト寸法」: a window that has not moved a splitter writes
// nothing, and keeps reading the last value any window used (or the default).
describe("the sidebar's pane sizes", () => {
  const SIZE_KEYS = [
    SIDEBAR_WIDTH_KEY,
    FORM_WIDTH_KEY,
    DRAWER_WIDTH_KEY,
    SIDEBAR_LIST_HEIGHT_KEY,
  ] as const;

  function stored(): Record<string, string | null> {
    return Object.fromEntries(
      SIZE_KEYS.flatMap((key) => [
        [`local ${key}`, localStorage.getItem(key)],
        [`session ${key}`, sessionStorage.getItem(key)],
      ]),
    );
  }

  test("are not written on mount, only when a splitter is moved", async () => {
    for (const key of SIZE_KEYS) {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    }
    const { root } = await mountSidebar();
    expect(Object.values(stored()).every((value) => value === null)).toBe(true);

    const splitter = defined(root.querySelector("#sidebar-splitter"), "the sidebar's splitter");
    await act(() => {
      splitter.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1 }));
      splitter.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 333 }),
      );
      splitter.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    });
    expect(localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("333");
    expect(sessionStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("333");
    // Only the size the drag moved.
    expect(localStorage.getItem(SIDEBAR_LIST_HEIGHT_KEY)).toBeNull();
    expect(localStorage.getItem(DRAWER_WIDTH_KEY)).toBeNull();
  });
});

describe("GLOBALS", () => {
  function rows(root: HTMLElement): string[] {
    return [...root.querySelectorAll("#sidebar-globals .sidebar-globals-row")].map(
      (row) => row.textContent ?? "",
    );
  }

  test("the daemon's version, and the Claude Code version of the session started last", async () => {
    const { root } = await mountSidebar((store) => {
      store.dispatch({ type: "daemon-info/loaded", version: "0.200.0" });
      store.dispatch({
        type: "agents/loaded",
        agents: [agentRow(300, "2.1.312"), agentRow(100, "2.1.400"), agentRow(400)],
      });
    });
    // The userscript's row follows (DR-0057 §3); its state has not come yet.
    expect(rows(root).slice(1)).toEqual([
      "daemon v0.200.0",
      "claude v2.1.312↻",
      "userscript: —edit",
    ]);
  });

  // kawaz 2026-11-06 (DR-0048 §5): each version opens its CHANGELOG entry in
  // a new tab, the hover text saying what it is and where it goes.
  test("each version is a link to its CHANGELOG entry", async () => {
    const { root } = await mountSidebar((store) => {
      store.dispatch({ type: "daemon-info/loaded", version: "0.214.1" });
      store.dispatch({ type: "agents/loaded", agents: [agentRow(100, "2.1.318")] });
    });
    const links = [...root.querySelectorAll("#sidebar-globals a")].map((a) => [
      a.textContent,
      a.getAttribute("href"),
      a.getAttribute("target"),
      a.getAttribute("rel"),
      a.getAttribute("title"),
    ]);
    const ccmsg = "https://github.com/kawaz/claude-ccmsg/blob/main/CHANGELOG.md#v0.214.1";
    const claude = "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21318";
    expect(links).toEqual([
      ["v0.214.1", ccmsg, "_blank", "noopener noreferrer", `ccmsg daemon v0.214.1\n${ccmsg}`],
      ["v2.1.318", claude, "_blank", "noopener noreferrer", `Claude Code v2.1.318\n${claude}`],
    ]);
  });

  test("a dash for a version nothing has told yet", async () => {
    const { root } = await mountSidebar();
    expect(rows(root).slice(1)).toEqual(["daemon —", "claude —↻", "userscript: —edit"]);
    // Nothing to open.
    expect(root.querySelectorAll("#sidebar-globals a")).toHaveLength(0);
  });

  test("the endpoint is plain text when there is nowhere else to go", async () => {
    const { root } = await mountSidebar((store) => {
      store.dispatch({ type: "daemon-info/loaded", version: "0.200.0", webuiUrls: [] });
    });
    expect(root.querySelector("#sidebar-globals select")).toBeNull();
    // The test page is at http://, so the scheme is written out.
    expect(rows(root)[0]).toBe(`endpoint: http://${location.host}`);
  });

  test("the endpoint offers the daemon's origins and moves the page to the one chosen", async () => {
    const { root, calls } = await mountSidebar((store) => {
      store.dispatch({
        type: "daemon-info/loaded",
        version: "0.200.0",
        webuiUrls: ["https://ccmsg.a.example.com", "https://ccmsg.v6.example.com"],
      });
    });
    const select = instanceOf(
      root.querySelector("#sidebar-globals select"),
      HTMLSelectElement,
      "the endpoint choice",
    );
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      [location.origin, `http://${location.host}`],
      ["https://ccmsg.a.example.com", "ccmsg.a.example.com"],
      ["https://ccmsg.v6.example.com", "ccmsg.v6.example.com"],
    ]);
    expect(select.value).toBe(location.origin);
    // Choosing where the page already is goes nowhere.
    await act(() => {
      select.dispatchEvent(new Event("change"));
    });
    expect(calls.assigned).toEqual([]);
    await act(() => {
      select.value = "https://ccmsg.v6.example.com";
      select.dispatchEvent(new Event("change"));
    });
    expect(calls.assigned).toEqual([
      `https://ccmsg.v6.example.com${location.pathname}${location.search}${location.hash}`,
    ]);
  });
});

describe("GLOBALS' Claude Code update", () => {
  function claudeRow(root: HTMLElement): string {
    const row = [...root.querySelectorAll("#sidebar-globals .sidebar-globals-row")].find((r) =>
      r.textContent?.startsWith("claude "),
    );
    return defined(row, "the claude line").textContent ?? "";
  }

  function updateButton(root: HTMLElement): HTMLButtonElement {
    return instanceOf(
      root.querySelector("#sidebar-globals button.sidebar-globals-claude-update"),
      HTMLButtonElement,
      "the update button",
    );
  }

  function failure(root: HTMLElement): string | null {
    return root.querySelector("#sidebar-globals .sidebar-globals-failure")?.textContent ?? null;
  }

  test("the button is held while the update runs, and the new version shows after", async () => {
    const { root, calls, store } = await mountSidebar((s) => {
      s.dispatch({ type: "agents/loaded", agents: [agentRow(300, "2.1.310")] });
    });
    expect(claudeRow(root)).toBe("claude v2.1.310↻");
    await click(updateButton(root));
    expect(calls.updates).toHaveLength(1);
    expect(updateButton(root).disabled).toBe(true);
    expect(claudeRow(root)).toContain("更新中…");
    // Pressing again while it runs asks nothing more.
    await click(updateButton(root));
    expect(calls.updates).toHaveLength(1);
    // The daemon pushes its reading to every tab, then answers this one.
    await act(() => {
      store.dispatch({
        type: "claude-version/observed",
        observed: { version: "2.1.312", at: 400 },
      });
      defined(calls.updates[0], "the update").resolve({
        ok: true,
        version: "2.1.312",
        exit_code: 0,
      });
    });
    await settle();
    expect(updateButton(root).disabled).toBe(false);
    expect(claudeRow(root)).toBe("claude v2.1.312↻");
    expect(failure(root)).toBeNull();
  });

  test("a failure's gist shows under the line until the next update succeeds", async () => {
    const { root, calls } = await mountSidebar();
    await click(updateButton(root));
    await act(() => {
      defined(calls.updates[0], "the first update").resolve({
        ok: false,
        error: {
          code: "claude_update_failed",
          msg: "claude update exited 1: Error: network unreachable",
        },
      });
    });
    await settle();
    expect(failure(root)).toBe("claude update exited 1: Error: network unreachable");
    expect(updateButton(root).disabled).toBe(false);
    await click(updateButton(root));
    await act(() => {
      defined(calls.updates[1], "the second update").resolve({
        ok: true,
        version: "2.1.312",
        exit_code: 0,
      });
    });
    await settle();
    expect(failure(root)).toBeNull();
  });

  // The update touches no running session, so it is not asked about.
  test("asks for no confirmation", async () => {
    const { root, calls } = await mountSidebar();
    const confirmed: string[] = [];
    restores.push(
      stubProperty(window, "confirm", {
        value: (text: string) => {
          confirmed.push(text);
          return true;
        },
        configurable: true,
      }),
    );
    await click(updateButton(root));
    expect(confirmed).toEqual([]);
    expect(calls.updates).toHaveLength(1);
  });

  test("shows whichever was seen later: the session started last, or the daemon's reading", async () => {
    const { root, store } = await mountSidebar((s) => {
      s.dispatch({ type: "agents/loaded", agents: [agentRow(300, "2.1.312")] });
    });
    await act(() => {
      store.dispatch({
        type: "claude-version/observed",
        observed: { version: "2.1.400", at: 200 },
      });
    });
    expect(claudeRow(root)).toBe("claude v2.1.312↻");
    await act(() => {
      store.dispatch({
        type: "claude-version/observed",
        observed: { version: "2.1.305", at: 500 },
      });
    });
    expect(claudeRow(root)).toBe("claude v2.1.305↻");
    await act(() => {
      store.dispatch({ type: "agents/loaded", agents: [agentRow(600, "2.1.313")] });
    });
    expect(claudeRow(root)).toBe("claude v2.1.313↻");
  });
});

describe("the Status tab", () => {
  // The daemon's version moved to GLOBALS; the Status tab holds only what
  // belongs to the session.
  test("no longer shows the daemon's version", async () => {
    const store = createStore(initialState());
    store.dispatch({ type: "daemon-info/loaded", version: "0.200.0" });
    const ws = createWsClient((action) => store.dispatch(action));
    const onRestart = (): Promise<SessionRestartResponse | ErrorResponse> => new Promise(() => {});
    const onKill = (): Promise<SessionKillResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, terminated: true });
    const onLoadEnv = (): Promise<SessionEnvResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, pid: 1, env: {} });
    const onOverride = (): Promise<RequestOverrideResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, delivery: "applied" });
    function Host() {
      const restart = useSessionRestart(SID, onRestart);
      return h(StatusPanel, {
        shown: true,
        snapshot: { todos: [], workflows: [], background: [] },
        loading: true,
        failure: null,
        sid: SID,
        onKill,
        restart,
        onLoadEnv,
        onOverride,
      });
    }
    const root = document.createElement("div");
    document.body.append(root);
    roots.push(root);
    await act(() => render(h(AppContext.Provider, { value: { store, ws } }, h(Host, null)), root));
    expect(root.textContent).not.toContain("0.200.0");
    expect(root.textContent).not.toContain("daemon v");
  });
});
