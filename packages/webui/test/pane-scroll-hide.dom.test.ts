// 何を保証するか (DR-0069、kawaz 2026-11-30): スマホの幅で sessions が隠れている間、
// セッションの画面 (.session-panes) は左ペインと本文をスナップ点にした横スクロールの
// 箱になり、本文のスナップ点 (右端) でスクロールが止まった時に、隠すボタンと同じ
// 状態・同じ覚え方で左ペインが隠れる。右端でない所で止まった時、箱でない (横に
// スクロールしない) 時は何もしない。右端は 1px のずれまで右端とみなす。隠した時は
// 箱の位置を左端 (左ペインのスナップ点) に戻し、指の動きの跡を残さない。
// 箱になるか・指で動くか・スナップは CSS とブラウザのもので e2e (pane-swipe.e2e.ts)。
// ここは .session-panes の寸法を差し替え、scrollend を直に送る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import { scrolledToEnd } from "../src/client/layout-mode.ts";
import { CLOSED_SIDEBAR } from "../src/client/sidebar-url.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { defined, peerLocation, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { SID } from "./timeline-harness.ts";

withDom();

const FILES_KEY = "ccmsg.filesTreeOpen";
/** 390px の窓で、左ペイン 109px とスプリッター 4px の分だけ横にスクロールできる。 */
const MAX_SCROLL = 113;

const PEER: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: "/work/.claude/projects/repo/session.jsonl",
};

describe("scrolledToEnd", () => {
  test("at the right end, or within 1px of it, is the end", () => {
    expect(scrolledToEnd(331, 331)).toBe(true);
    expect(scrolledToEnd(330, 331)).toBe(true);
    expect(scrolledToEnd(330.4, 331.4)).toBe(true);
  });

  test("short of it, or at the left end, is not", () => {
    expect(scrolledToEnd(329.9, 331)).toBe(false);
    expect(scrolledToEnd(165, 331)).toBe(false);
    expect(scrolledToEnd(0, 331)).toBe(false);
  });

  test("with nothing to scroll sideways, there is no end", () => {
    expect(scrolledToEnd(0, 0)).toBe(false);
    expect(scrolledToEnd(0, -1)).toBe(false);
  });
});

describe("the Files panes' scroll stopping", () => {
  let container: HTMLElement | null = null;
  let restoreGlobals: Array<() => void> = [];
  let store: Store = createStore(initialState());

  beforeEach(() => {
    sessionStorage.removeItem(FILES_KEY);
    restoreGlobals = [stubGlobal("navigation", { currentEntry: null })];
    // Preact listens for `onScrollEnd` as "scrollend" where the element has the
    // `onscrollend` property, as the browsers do; happy-dom does not have it.
    if (!("onscrollend" in HTMLElement.prototype)) {
      Object.defineProperty(HTMLElement.prototype, "onscrollend", {
        configurable: true,
        writable: true,
        value: null,
      });
      restoreGlobals.push(() => {
        Reflect.deleteProperty(HTMLElement.prototype, "onscrollend");
      });
    }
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

  async function open(): Promise<{ panes: HTMLElement; pane: HTMLElement }> {
    store = createStore(initialState());
    store.dispatch({
      type: "locator/changed",
      locator: { view: "session", sid: SID, path: null },
      sidebar: CLOSED_SIDEBAR,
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
    return {
      panes: defined(root.querySelector<HTMLElement>(".session-panes"), "the panes"),
      pane: defined(root.querySelector<HTMLElement>(".session-pane-tree"), "the tree pane"),
    };
  }

  /** `.session-panes` の横スクロールを `left` で止める (寸法は差し替え)。 */
  function stopAt(panes: HTMLElement, left: number, max: number): void {
    Object.defineProperty(panes, "clientWidth", { configurable: true, value: 390 });
    Object.defineProperty(panes, "scrollWidth", { configurable: true, value: 390 + max });
    Object.defineProperty(panes, "scrollLeft", { configurable: true, writable: true, value: left });
    panes.dispatchEvent(new Event("scrollend"));
  }

  test("stopped at the viewer (the right end), hides the tree as the hide button does", async () => {
    const { panes, pane } = await open();
    await act(() => stopAt(panes, MAX_SCROLL, MAX_SCROLL));
    expect(pane.hidden).toBe(true);
    expect(store.getState().paneTreesOpen.files).toBe(false);
    expect(sessionStorage.getItem(FILES_KEY)).toBe("0");
  });

  // 箱の位置は指の動きの途中の値で、左ペインが在るかは store だけが持つ。隠した
  // 時に右端のまま残すと、ブラウザは箱でなくなった間もその位置を覚えていて、次に
  // ☰ で出した左ペインが画面の左の外から始まる (kawaz 2026-12-03)。
  test("stopped at the viewer, puts the panes back at the tree's snap point as it hides the tree", async () => {
    const { panes, pane } = await open();
    await act(() => stopAt(panes, MAX_SCROLL, MAX_SCROLL));
    expect(pane.hidden).toBe(true);
    expect(panes.scrollLeft).toBe(0);
  });

  test("stopped a rounded pixel short of the right end, hides the tree", async () => {
    const { panes, pane } = await open();
    await act(() => stopAt(panes, MAX_SCROLL - 1, MAX_SCROLL));
    expect(pane.hidden).toBe(true);
  });

  test("stopped back at the tree, or on the way, leaves it", async () => {
    const { panes, pane } = await open();
    await act(() => stopAt(panes, 0, MAX_SCROLL));
    await act(() => stopAt(panes, MAX_SCROLL / 2, MAX_SCROLL));
    expect(pane.hidden).toBe(false);
    expect(panes.scrollLeft).toBe(MAX_SCROLL / 2);
    expect(sessionStorage.getItem(FILES_KEY)).toBeNull();
  });

  test("not scrolling sideways (the sessions in sight, a wide window), leaves it", async () => {
    const { panes, pane } = await open();
    await act(() => stopAt(panes, 0, 0));
    expect(pane.hidden).toBe(false);
  });
});
