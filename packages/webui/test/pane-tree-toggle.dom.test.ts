// セッションタブの左ペイン (Timeline のエージェント一覧、Files のツリー) を
// 開閉する ☰ トグルの検証 (DR-0025)。
// - ☰ はセッションヘッダ (タブバー) 左端に 1 つ配置し、表示中タブの左ペインを開閉する
//   (TL ツールバーや Files プレビューヘッダには置かない)。左ペインのない Status タブでは無効
// - 押すと左ペインが hidden になりスプリッタも消え、再押下で同一 DOM 要素のまま復帰する
// - aria-pressed と title の扱い方はグローバルヘッダのハンバーガーと統一
// - 開閉状態はタブ単位 (sessionStorage) に保持し localStorage には書かない
// - 初期表示は sessionStorage を参照し、未保存・不正値なら表示状態。ただしスマホ幅
//   (app.css の 720px ブレークポイント未満) では Timeline のエージェント一覧のみ既定で非表示
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import { SessionView } from "../src/client/components/SessionView.tsx";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { defined, instanceOf, peerLocation, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { exchange, FakeTranscriptWs, Mounted, page, SID } from "./timeline-harness.ts";

withDom();

const TIMELINE_KEY = "ccmsg.timelineTreeOpen";
const FILES_KEY = "ccmsg.filesTreeOpen";

const PEER: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: "/work/.claude/projects/repo/session.jsonl",
};

function clearKeys(): void {
  for (const key of [TIMELINE_KEY, FILES_KEY]) {
    sessionStorage.removeItem(key);
    localStorage.removeItem(key);
  }
}

beforeEach(clearKeys);

function toggleIn(scope: Element): HTMLButtonElement {
  return instanceOf(scope.querySelector(".pane-tree-toggle"), HTMLButtonElement, "the ☰");
}

describe("the ☰ in the session's header", () => {
  const mounted = new Mounted();
  let restoreNavigation: (() => void) | null = null;
  beforeEach(() => {
    restoreNavigation = stubGlobal("navigation", { currentEntry: null });
  });
  afterEach(async () => {
    await mounted.unmount();
    restoreNavigation?.();
    restoreNavigation = null;
  });
  let store: Store = createStore(initialState());

  async function open(tab: "timeline" | "files" | "status"): Promise<HTMLElement> {
    store = createStore(initialState());
    store.dispatch({ type: "peers/loaded", peers: [PEER] });
    store.dispatch({ type: "conn/status", status: "connected" });
    const fake = new FakeTranscriptWs(store);
    const ws: WsHandle = {
      ...fake.handle,
      sessionStatusSubscribe: () => new Promise(() => {}),
      sessionStatusUnsubscribe: (sid) => Promise.resolve({ ok: true, sid }),
      fsList: (sid, path = "") => Promise.resolve({ ok: true, sid, path, entries: [] }),
    };
    const root = await mounted.mount(
      store,
      ws,
      h(SessionView, { sid: SID, tab, agent: null, active: true }),
    );
    if (tab === "timeline") await fake.lastRead().answer(page(exchange(1)));
    return root;
  }

  function header(root: HTMLElement): Element {
    return defined(root.querySelector(".session-tabs"), "the session's header");
  }

  test("stands first in the header on the Timeline tab, and not in the toolbar", async () => {
    const root = await open("timeline");
    const toggle = toggleIn(header(root));
    expect(header(root).firstElementChild).toBe(toggle);
    expect(toggle.textContent).toBe("☰");
    expect(toggle.getAttribute("aria-label")).toBe("agent list");
    expect(toggle.disabled).toBe(false);
    expect(root.querySelector(".tl-toolbar .pane-tree-toggle")).toBeNull();
  });

  test("stands first in the header on the Files tab for the tree, and not in the viewer's header", async () => {
    const root = await open("files");
    const toggle = toggleIn(header(root));
    expect(header(root).firstElementChild).toBe(toggle);
    expect(toggle.getAttribute("aria-label")).toBe("file tree");
    expect(toggle.disabled).toBe(false);
    expect(root.querySelector(".viewer-header .pane-tree-toggle")).toBeNull();
    expect(root.querySelector(".viewer-empty")?.textContent).toBe("ファイルを選んでください");
  });

  test("on the Files tab hides the tree and its splitter, and brings the same tree back", async () => {
    const root = await open("files");
    const tree = defined(root.querySelector<HTMLElement>(".session-pane-tree"), "the tree pane");
    const toggle = toggleIn(header(root));
    expect(toggle.title).toBe("ツリーを隠す");

    await act(() => toggle.click());
    expect(root.querySelector(".session-pane-tree")).toBe(tree);
    expect(tree.hidden).toBe(true);
    expect(root.querySelector(".session-splitter")).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.title).toBe("ツリーを出す");
    expect(store.getState().paneTreesOpen).toEqual({ timeline: true, files: false });
    expect(sessionStorage.getItem(FILES_KEY)).toBe("0");
    expect(localStorage.getItem(FILES_KEY)).toBeNull();

    await act(() => toggle.click());
    expect(tree.hidden).toBe(false);
    expect(root.querySelector(".session-splitter")).not.toBeNull();
  });

  test("stands first in the header on the Status tab, which has no pane, and cannot be pressed", async () => {
    const root = await open("status");
    const toggle = toggleIn(header(root));
    expect(header(root).firstElementChild).toBe(toggle);
    expect(toggle.textContent).toBe("☰");
    expect(toggle.disabled).toBe(true);
    expect(toggle.hasAttribute("aria-pressed")).toBe(false);
  });

  test("hides the list and its splitter, and brings the same list back", async () => {
    const root = await open("timeline");
    const tree = defined(root.querySelector<HTMLElement>(".timeline-pane-tree"), "the agent list");
    const toggle = toggleIn(header(root));
    expect(tree.hidden).toBe(false);
    expect(root.querySelector(".session-splitter")).not.toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.title).toBe("エージェントのリストを隠す");

    await act(() => toggle.click());
    expect(root.querySelector(".timeline-pane-tree")).toBe(tree);
    expect(tree.hidden).toBe(true);
    expect(root.querySelector(".session-splitter")).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.title).toBe("エージェントのリストを出す");
    expect(sessionStorage.getItem(TIMELINE_KEY)).toBe("0");
    expect(localStorage.getItem(TIMELINE_KEY)).toBeNull();

    await act(() => toggle.click());
    expect(root.querySelector(".timeline-pane-tree")).toBe(tree);
    expect(tree.hidden).toBe(false);
    expect(root.querySelector(".session-splitter")).not.toBeNull();
    expect(sessionStorage.getItem(TIMELINE_KEY)).toBe("1");
  });
});

// DR-0025 §6: 左ペイン下部の「隠す」ボタンは ☰ による非表示と同じ状態・永続化を行う
// (再表示機能は持たない)。配置レイアウトは CSS 依存のため e2e/pane-hide.e2e.ts で検証する。
describe("the hide button at the foot of a left pane", () => {
  function hideIn(scope: Element): HTMLButtonElement {
    return instanceOf(scope.querySelector(".pane-hide-button"), HTMLButtonElement, "hide");
  }

  describe("in the Timeline", () => {
    const mounted = new Mounted();
    afterEach(() => mounted.unmount());

    test("sits after the agent list and hides it as the ☰ does", async () => {
      const store = createStore(initialState());
      store.dispatch({ type: "peers/loaded", peers: [PEER] });
      store.dispatch({ type: "conn/status", status: "connected" });
      const fake = new FakeTranscriptWs(store);
      const ws: WsHandle = {
        ...fake.handle,
        sessionStatusSubscribe: () => new Promise(() => {}),
        sessionStatusUnsubscribe: (sid) => Promise.resolve({ ok: true, sid }),
      };
      const root = await mounted.mount(
        store,
        ws,
        h(SessionView, { sid: SID, tab: "timeline", agent: null, active: true }),
      );
      await fake.lastRead().answer(page(exchange(1)));
      const tree = defined(root.querySelector<HTMLElement>(".timeline-pane-tree"), "the list");
      const hide = hideIn(tree);
      expect(tree.lastElementChild?.contains(hide)).toBe(true);
      expect(tree.querySelector(".agent-tree-panel")).not.toBeNull();
      expect(hide.getAttribute("aria-label")).toBe("エージェントのリストを隠す");
      expect(hide.textContent).toBe("<< 隠す <<");

      await act(() => hide.click());
      expect(tree.hidden).toBe(true);
      expect(root.querySelector(".session-splitter")).toBeNull();
      expect(store.getState().paneTreesOpen.timeline).toBe(false);
      expect(sessionStorage.getItem(TIMELINE_KEY)).toBe("0");
    });
  });

  describe("in Files", () => {
    let container: HTMLElement | null = null;
    let restoreGlobals: Array<() => void> = [];
    beforeEach(() => {
      restoreGlobals = [stubGlobal("navigation", { currentEntry: null })];
    });
    afterEach(async () => {
      for (const restore of restoreGlobals.reverse()) restore();
      restoreGlobals = [];
      const root = container;
      container = null;
      if (root === null) return;
      await act(() => render(null, root));
      root.remove();
    });

    test("sits after the tree and hides it as the ☰ does", async () => {
      const store = createStore(initialState());
      store.dispatch({
        type: "locator/changed",
        locator: { view: "session", sid: SID, path: null },
        sidebar: EMPTY_SIDEBAR_URL,
      });
      store.dispatch({ type: "conn/status", status: "connected" });
      const real = createWsClient(() => {});
      const ws: WsHandle = {
        ...real,
        fsList: (sid, path = "") => Promise.resolve({ ok: true, sid, path, entries: [] }),
      };
      const root = document.createElement("div");
      document.body.append(root);
      container = root;
      const tree = defined(store.getState().sessionTrees.get(SID), "session tree");
      await act(() =>
        render(
          h(
            AppContext.Provider,
            { value: { store, ws } },
            h(FilesPanes, { sid: SID, tree, peer: PEER, touchedFiles: [], workspaceFolders: [] }),
          ),
          root,
        ),
      );
      const pane = defined(root.querySelector<HTMLElement>(".session-pane-tree"), "the pane");
      const hide = hideIn(pane);
      expect(pane.lastElementChild?.contains(hide)).toBe(true);
      expect(hide.getAttribute("aria-label")).toBe("ツリーを隠す");

      await act(() => hide.click());
      expect(pane.hidden).toBe(true);
      expect(store.getState().paneTreesOpen.files).toBe(false);
      expect(sessionStorage.getItem(FILES_KEY)).toBe("0");
    });
  });
});

describe("a window's first look at the panes", () => {
  test("is what this window stored, and both present otherwise", () => {
    expect(initialState().paneTreesOpen).toEqual({ timeline: true, files: true });
    sessionStorage.setItem(TIMELINE_KEY, "0");
    sessionStorage.setItem(FILES_KEY, "1");
    expect(initialState().paneTreesOpen).toEqual({ timeline: false, files: true });
    sessionStorage.setItem(TIMELINE_KEY, "garbage");
    sessionStorage.setItem(FILES_KEY, "0");
    expect(initialState().paneTreesOpen).toEqual({ timeline: true, files: false });
  });

  test("does not read another window's localStorage", () => {
    localStorage.setItem(TIMELINE_KEY, "0");
    localStorage.setItem(FILES_KEY, "0");
    expect(initialState().paneTreesOpen).toEqual({ timeline: true, files: true });
  });
});

// DR-0025: 広い画面幅 (このファイルは 1024px) では app.css 適用後も両方とも既定で表示。
// スマホ幅の既定値は pane-tree-narrow.dom.test.ts (ウィンドウ幅を変えて開くため別ファイル) で検証。
describe("a window opened at a wide width, with app.css", () => {
  let style: HTMLStyleElement | null = null;
  beforeEach(async () => {
    style = document.createElement("style");
    style.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(style);
  });
  afterEach(() => {
    style?.remove();
    style = null;
  });

  test("keeps the agent list and the Files tree", () => {
    expect(window.innerWidth).toBeGreaterThan(720);
    expect(initialState().paneTreesOpen).toEqual({ timeline: true, files: true });
  });
});
