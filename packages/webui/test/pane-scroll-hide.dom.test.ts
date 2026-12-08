// DR-0069: スマホ幅で sessions が非表示の間、`.session-panes` は左ペインと本文をスナップ点とする
// 横スクロールコンテナになり、本文側スナップ点 (右端、1px 誤差許容) でスクロール停止した時に
// 隠すボタンと同じ状態・永続化で左ペインを閉じる。右端以外や横スクロール不能時は何もしない。
// 非表示化時に scrollLeft を左端 (0) へ戻し、スワイプ途中の位置を残さない。
// スナップやスワイプ実挙動は CSS/ブラウザ依存のため e2e/pane-swipe.e2e.ts で検証し、
// ここでは `.session-panes` の寸法をスタブして scrollend を直接発火する。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import { scrolledToEnd } from "../src/client/layout-mode.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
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

  // scrollLeft を右端のまま残して非表示にすると、コンテナが横スクロール対象外になっても
  // ブラウザが位置を記憶し続け、次回 ☰ で左ペインを開いた際に左画面外から始まってしまう。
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
