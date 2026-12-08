// A session whose process runs in another macOS login than the current one
// (DR-0074 §14・§15). The Status tab always shows the session's
// BOOTSESSIONUUID and ASID after PID (— when not known), and only while the
// session's login and the current login are both known and differ, marks the
// two values, says the warning under the table (and that the daemon is
// elsewhere too when it is). The session's own Timeline ends with one line of
// the same warning then, under Waiting...; a subagent's Timeline does not.
// Both follow the store: the current login's push puts it up and takes it
// down.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type {
  AgentInfo,
  CurrentLogin,
  ErrorResponse,
  LoginIdentity,
  PeerInfo,
  RequestOverrideResponse,
  SessionEnvResponse,
  SessionKillResponse,
  SessionRestartResponse,
} from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { StatusPanel, useSessionRestart } from "../src/client/components/StatusPanel.tsx";
import { SessionView } from "../src/client/components/SessionView.tsx";
import type { AgentRef } from "../src/client/locator.ts";
import type { DaemonLogins } from "../src/client/login-warning.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { instanceOf, peerLocation, stubGlobal } from "./helpers.ts";
import { exchange, FakeTranscriptWs, Mounted, page, SID } from "./timeline-harness.ts";

withDom();

const BOOT = "5E1A0C2B-0000-4000-8000-00000000B007";
const OLD: LoginIdentity = { bootsessionuuid: BOOT, asid: 100_004 };
const NOW: LoginIdentity = { bootsessionuuid: BOOT, asid: 100_017 };

const STATUS_TEXT =
  "このセッションのプロセスは、現在のログインとは別のログインで起動しています (現在のログインの asid は 100017)。ssh や認証の操作が失敗することがあります。プロセスを再起動すると回復します。";
const RESTART_GUIDE = "下の「セッション操作」の「再起動」から再起動できます。";
const DAEMON_TEXT =
  "daemon も現在のログインとは別のログインで動作しているため、このまま再起動しても同じログインで起動します。現在のログインの端末で ccmsg daemon restart を実行してから再起動してください。";
const TIMELINE_TEXT =
  "このセッションのプロセスは、現在のログインとは別のログインで起動しています。再起動してください。";

function peer(login?: LoginIdentity): PeerInfo {
  return {
    sid: SID,
    ...peerLocation("owner/repo", "main"),
    cwd: "/work/repo",
    transcript_path: "/work/.claude/projects/repo/session.jsonl",
    ...(login !== undefined ? { login } : {}),
  };
}

function agentRow(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    pid: 4242,
    cwd: "/work/repo",
    kind: "interactive",
    startedAt: 1,
    sessionId: SID,
    config_dir: "/c",
    turn: { state: "idle", since: "2026-12-08T00:00:00.000Z" },
    ...overrides,
  };
}

/** What a hello reply says of the daemon's login (`daemon`) and the current
 * login (`current`; left out when undefined). */
function logins(daemon: LoginIdentity | undefined, current?: CurrentLogin): DaemonLogins {
  return {
    ...(daemon !== undefined ? { login: daemon } : {}),
    ...(current !== undefined ? { current_login: current } : {}),
  };
}

function storeWith(session: LoginIdentity | undefined, daemon: DaemonLogins): Store {
  const store = createStore(initialState());
  store.dispatch({ type: "peers/loaded", peers: [peer(session)] });
  store.dispatch({ type: "agents/loaded", agents: [agentRow()] });
  store.dispatch({ type: "daemon-logins/loaded", logins: daemon });
  return store;
}

describe("the Status tab's login rows and warning", () => {
  let roots: HTMLElement[] = [];
  afterEach(async () => {
    for (const root of roots) {
      await act(() => render(null, root));
      root.remove();
    }
    roots = [];
  });

  async function mountStatus(store: Store): Promise<HTMLElement> {
    const ws = createWsClient((action) => store.dispatch(action));
    const onRestart = (): Promise<SessionRestartResponse | ErrorResponse> => new Promise(() => {});
    const onKill = (): Promise<SessionKillResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, terminated: true });
    const onLoadEnv = (): Promise<SessionEnvResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, pid: 4242, env: {} });
    const onOverride = (): Promise<RequestOverrideResponse | ErrorResponse> =>
      Promise.resolve({ ok: true, delivery: "applied" });
    function Host() {
      const restart = useSessionRestart(SID, onRestart);
      return h(StatusPanel, {
        shown: true,
        snapshot: { todos: [], workflows: [], background: [], subagents: [] },
        loading: false,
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
    return root;
  }

  function terms(root: HTMLElement): string[] {
    return [...root.querySelectorAll(".status-facts dt")].map((dt) => dt.textContent ?? "");
  }

  function cell(root: HTMLElement, term: string): HTMLElement {
    const dt = [...root.querySelectorAll(".status-facts dt")].find((d) => d.textContent === term);
    return instanceOf(dt?.nextElementSibling, HTMLElement, `the ${term} value`);
  }

  /** The value as shown, whether it is marked, its title and what its copy
   * button copies (by its label, there being one only with a value). */
  function row(root: HTMLElement, term: string) {
    const value = cell(root, term);
    return {
      text: value.querySelector(".status-scroll")?.textContent ?? null,
      marked: value.querySelector(".status-login-elsewhere") !== null,
      title: value.getAttribute("title"),
      copy: value.querySelector("button") !== null,
    };
  }

  /** The warning's paragraphs, and what comes before it, or null. */
  function warning(root: HTMLElement): { lines: string[]; after: string | null } | null {
    const box = root.querySelector(".status-login-warning");
    if (box === null) return null;
    return {
      lines: [...box.querySelectorAll("p")].map((p) => p.textContent ?? ""),
      after: box.previousElementSibling?.className ?? null,
    };
  }

  test("BOOTSESSIONUUID and ASID follow PID, and say — while the session's login is not known", async () => {
    const root = await mountStatus(storeWith(undefined, logins(NOW, NOW)));
    const all = terms(root);
    expect(all.slice(all.indexOf("PID"), all.indexOf("PID") + 3)).toEqual([
      "PID",
      "BOOTSESSIONUUID",
      "ASID",
    ]);
    expect(row(root, "BOOTSESSIONUUID")).toEqual({
      text: "—",
      marked: false,
      title: null,
      copy: false,
    });
    expect(row(root, "ASID")).toEqual({ text: "—", marked: false, title: null, copy: false });
    expect(warning(root)).toBeNull();
  });

  test("the session in the current login: its values, unmarked, and no warning", async () => {
    const root = await mountStatus(storeWith(NOW, logins(NOW, NOW)));
    expect(row(root, "BOOTSESSIONUUID")).toEqual({
      text: BOOT,
      marked: false,
      title: null,
      copy: true,
    });
    expect(row(root, "ASID")).toEqual({ text: "100017", marked: false, title: null, copy: true });
    expect(warning(root)).toBeNull();
  });

  test("the session in another login: marked values with the current login in the title, and the warning after the table", async () => {
    const root = await mountStatus(storeWith(OLD, logins(NOW, NOW)));
    const title = `現在のログイン: bootsessionuuid ${BOOT}, asid 100017`;
    expect(row(root, "BOOTSESSIONUUID")).toEqual({ text: BOOT, marked: true, title, copy: true });
    expect(row(root, "ASID")).toEqual({ text: "100004", marked: true, title, copy: true });
    // No 再起動 under セッション操作 here (the daemon cannot launch), so no
    // word of it.
    expect(warning(root)).toEqual({ lines: [STATUS_TEXT], after: "status-meta status-facts" });
  });

  test("points to セッション操作's 再起動 when the tab offers it", async () => {
    const store = storeWith(OLD, logins(NOW, NOW));
    store.dispatch({ type: "launch/availability", available: true });
    const root = await mountStatus(store);
    expect(warning(root)?.lines).toEqual([STATUS_TEXT, RESTART_GUIDE]);
    const restart = [...root.querySelectorAll(".status-session-actions button")].find(
      (b) => b.textContent === "再起動",
    );
    expect(restart).toBeDefined();
  });

  test("says the daemon is elsewhere too when its own login is not the current one", async () => {
    const store = storeWith(OLD, logins(OLD, NOW));
    store.dispatch({ type: "launch/availability", available: true });
    const root = await mountStatus(store);
    expect(warning(root)?.lines).toEqual([STATUS_TEXT, RESTART_GUIDE, DAEMON_TEXT]);
    expect(root.querySelector(".status-login-warning code")?.textContent).toBe(
      "ccmsg daemon restart",
    );
  });

  test("no warning while there is no GUI login, while the current login is not known, nor when the daemon says none", async () => {
    for (const daemon of [logins(NOW, null), logins(NOW), logins(undefined)]) {
      const root = await mountStatus(storeWith(OLD, daemon));
      expect(warning(root)).toBeNull();
      expect(row(root, "ASID")).toEqual({ text: "100004", marked: false, title: null, copy: true });
    }
  });

  test("the current login's push puts the warning up and takes it down", async () => {
    const store = storeWith(OLD, logins(OLD, OLD));
    const root = await mountStatus(store);
    expect(warning(root)).toBeNull();

    await act(() => store.dispatch({ type: "current-login/observed", current_login: NOW }));
    expect(warning(root)?.lines).toEqual([STATUS_TEXT, DAEMON_TEXT]);
    expect(row(root, "ASID").marked).toBe(true);

    await act(() => store.dispatch({ type: "current-login/observed", current_login: undefined }));
    expect(warning(root)).toBeNull();
    expect(row(root, "ASID").marked).toBe(false);
  });
});

describe("the end of the Timeline while the session is in another login", () => {
  const mounted = new Mounted();
  let restores: Array<() => void> = [];

  beforeEach(() => {
    restores = [stubGlobal("navigation", { navigate() {} })];
  });

  afterEach(async () => {
    await mounted.unmount();
    for (const restore of restores.reverse()) restore();
  });

  async function open(
    store: Store,
    agent: AgentRef | null = null,
  ): Promise<{ store: Store; root: HTMLElement }> {
    store.dispatch({ type: "conn/status", status: "connected" });
    const ws = new FakeTranscriptWs(store);
    const root = await mounted.mount(
      store,
      ws.handle,
      h(SessionView, { sid: SID, tab: "timeline", agent, active: true }),
    );
    await ws.lastRead().answer(page(exchange(1)));
    return { store, root };
  }

  /** The login line: its text, the row before it, and whether nothing shown
   * follows it (the buttons after the list stay there hidden). */
  function loginRow(
    root: HTMLElement,
  ): { text: string | null; before: string | null; last: boolean } | null {
    const row = root.querySelector(".tl-login-notice");
    if (row === null) return null;
    let last = true;
    for (let next = row.nextElementSibling; next !== null; next = next.nextElementSibling) {
      if (!(next instanceof HTMLElement) || !next.hidden) last = false;
    }
    return {
      text: row.textContent,
      before: row.previousElementSibling?.className ?? null,
      last,
    };
  }

  test("ends with the line while the logins differ, under Waiting...", async () => {
    const store = storeWith(OLD, logins(NOW, NOW));
    store.dispatch({
      type: "agents/loaded",
      agents: [agentRow({ status: "waiting", waitingFor: "dialog open", turn: undefined })],
    });
    const { root } = await open(store);
    expect(root.textContent).toContain("answer 1");
    expect(loginRow(root)).toEqual({
      text: TIMELINE_TEXT,
      before: "tl-line tl-waiting-notice",
      last: true,
    });
  });

  test("says the daemon is elsewhere too in the same line", async () => {
    const { root } = await open(storeWith(OLD, logins(OLD, NOW)));
    expect(loginRow(root)?.text).toBe(`${TIMELINE_TEXT}${DAEMON_TEXT}`);
    expect(loginRow(root)?.last).toBe(true);
  });

  test("has no line while the logins are the same, and none for a session whose login is not known", async () => {
    for (const session of [NOW, undefined]) {
      const { root } = await open(storeWith(session, logins(NOW, NOW)));
      expect(root.textContent).toContain("answer 1");
      expect(loginRow(root)).toBeNull();
      await mounted.unmount();
    }
  });

  test("the current login's push puts the line up and takes it down", async () => {
    const { store, root } = await open(storeWith(OLD, logins(OLD, OLD)));
    expect(loginRow(root)).toBeNull();

    await act(() => store.dispatch({ type: "current-login/observed", current_login: NOW }));
    expect(loginRow(root)?.last).toBe(true);

    await act(() => store.dispatch({ type: "current-login/observed", current_login: null }));
    expect(loginRow(root)).toBeNull();
  });

  test("a subagent's Timeline has no line", async () => {
    const { root } = await open(storeWith(OLD, logins(NOW, NOW)), { agentId: "a1234567" });
    expect(root.textContent).toContain("answer 1");
    expect(loginRow(root)).toBeNull();
  });
});
