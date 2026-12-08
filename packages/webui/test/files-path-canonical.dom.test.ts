// Files がファイルのパスを正規の表記に直す (FilesPanes、DR-0075)。
//
// 何を保証するか (kawaz 2026-12-08):
//   - 新規に到達した Files の entry では、パスを正規の表記に replace で直す
//   - 戻る / 進む・リロードで到達した entry は書き換えない (表示は正規の表記で読む)
//   - URL がそのセッションの Files を指していない間 (同じセッションの別のタブ、別の
//     セッション) は、後から正規の表記が分かっても URL を書き換えない
//
// The Navigation API is the stand-in of fake-navigation.ts, with the webui's
// own navigation set up on it, so the URL reaches the store as it does in the
// browser.
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo } from "@ccmsg/protocol";
import { setupNavigation } from "../src/client/navigation.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { useApp } from "../src/client/context.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import { peerLocation } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { Mounted } from "./timeline-harness.ts";
import { installFakeNavigation, type FakeNavigation } from "./fake-navigation.ts";

withDom();

const SID = "aaaaaaaa-0000-4000-8000-0000000000c1";
const CWD = "/repo/main";
const PEER: PeerInfo = { sid: SID, ...peerLocation("owner/repo", "main"), cwd: CWD };
const FILES = `/s/${SID}/files`;
const ABSOLUTE = `${FILES}?path=${encodeURIComponent(`${CWD}/x.md`)}`;
const CANONICAL = `${FILES}?path=x.md`;
const HOME = `${FILES}?path=${encodeURIComponent("~/x.md")}`;

let restoreNavigation = (): void => {};
const mounted = new Mounted();

afterEach(async () => {
  await mounted.unmount();
  restoreNavigation();
  history.replaceState(null, "", "/");
});

/** FilesPanes as SessionView renders it: the session's tree from the store. */
function FilesOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(FilesPanes, { sid: SID, tree, peer: PEER, touchedFiles: [], workspaceFolders: [] });
}

function wsOf(store: Store): WsHandle {
  const real = createWsClient((action) => store.dispatch(action));
  return {
    ...real,
    fsList: (sid, path = "") => Promise.resolve({ ok: true, sid, path, entries: [] }),
  };
}

/** The webui opened on `path` (reached as `activation`), FilesPanes mounted. */
async function open(
  path: string,
  activation: NavigationType | null = null,
): Promise<{ navigation: FakeNavigation; store: Store }> {
  const store = createStore(initialState());
  store.dispatch({ type: "conn/status", status: "connected" });
  store.dispatch({ type: "peers/loaded", peers: [PEER] });
  store.dispatch({ type: "agents/loaded", agents: [] });
  const installed = installFakeNavigation(path, activation);
  restoreNavigation = installed.restore;
  const ws = wsOf(store);
  setupNavigation(store, ws);
  await mounted.mount(store, ws, h(FilesOf, null));
  return { navigation: installed.navigation, store };
}

describe("the canonical spelling of the file Files shows", () => {
  test("a new arrival replaces the entry with it", async () => {
    const { navigation } = await open(`/s/${SID}/status`);
    await act(() => navigation.navigate(ABSOLUTE, { history: "push" }));
    expect(navigation.committed).toEqual([`push ${ABSOLUTE}`, `replace ${CANONICAL}`]);
  });

  test("an entry reached by 戻る / 進む keeps the spelling it was stacked with", async () => {
    const { navigation } = await open(`/s/${SID}/status`);
    await act(() => navigation.traverse(ABSOLUTE));
    expect(navigation.committed).toEqual([`traverse ${ABSOLUTE}`]);
  });

  test("a reloaded entry keeps it too", async () => {
    const { navigation } = await open(ABSOLUTE, "reload");
    expect(navigation.committed).toEqual([]);
  });

  test("a spelling put right only after the URL left Files does not take the URL", async () => {
    const { navigation, store } = await open(`/s/${SID}/status`);
    // `~/` waits for the daemon's home: nothing to put right yet.
    await act(() => navigation.navigate(HOME, { history: "push" }));
    await act(() => navigation.navigate(`/s/${SID}/timeline/head`, { history: "push" }));
    await act(() => store.dispatch({ type: "daemon-info/loaded", version: "0.0.0", home: CWD }));
    expect(navigation.committed).toEqual([`push ${HOME}`, `push /s/${SID}/timeline/head`]);
    expect(location.pathname).toBe(`/s/${SID}/timeline/head`);
  });
});
