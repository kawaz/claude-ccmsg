// Files ツリーの symlink の行を固定する (DR-0008 §3)。fs_list の `FsEntry.target` で
// 描き分ける。
// - target が dir: dir と同じく ▸/▾ で開閉でき、開くとその link の path で fs_list を
//   飛ばし、中のファイルが開ける。symlink の印 (.tree-symlink と symlink の glyph) が付く
// - target が file: 今まで通りファイルとして開ける (リンクの行)
// - target が無い (root の外・壊れた) / other: リンクにしない行 (開けない) で、symlink の
//   印は付く。dir 扱いにはしない
// - お気に入りの節でも、dir を指す symlink は dir の行として出る
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { FsEntry, PeerInfo } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { fileHref } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { favoritesStorageKey } from "../src/client/utils.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import { defined, instanceOf, stubGlobal, peerLocation } from "./helpers.ts";
import { withDom } from "./dom.ts";

withDom();

const SID = "sess-symlink";
const CWD = "/repo/main";
const PEER: PeerInfo = { sid: SID, ...peerLocation("owner/repo", "main"), cwd: CWD };

let container: HTMLElement | null = null;
let restoreGlobals: Array<() => void> = [];
/** Every path fs_list was asked for, in order. */
let listed: string[] = [];

beforeEach(() => {
  listed = [];
  localStorage.clear();
  restoreGlobals = [stubGlobal("navigation", { currentEntry: null })];
});

afterEach(async () => {
  for (const restore of restoreGlobals.reverse()) restore();
  restoreGlobals = [];
  localStorage.clear();
  const root = container;
  container = null;
  if (root === null) return;
  await act(() => render(null, root));
  root.remove();
});

const ROOT_ENTRIES: FsEntry[] = [
  { name: "real_dir", type: "dir" },
  { name: "link_dir", type: "symlink", target: "dir" },
  { name: "link_file", type: "symlink", target: "file" },
  { name: "link_out", type: "symlink" },
  { name: "link_fifo", type: "symlink", target: "other" },
];

function wsAnswering(entries: (path: string) => FsEntry[]): WsHandle {
  const real = createWsClient(() => {});
  return {
    ...real,
    fsList: (sid, path = "") => {
      listed.push(path);
      return Promise.resolve({ ok: true, sid, path, entries: entries(path) });
    },
  };
}

function newStore(): Store {
  const store = createStore(initialState());
  store.dispatch({
    type: "locator/changed",
    locator: { view: "session", sid: SID, path: null },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({ type: "conn/status", status: "connected" });
  return store;
}

async function draw(store: Store, ws: WsHandle, root: HTMLElement): Promise<void> {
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
}

async function mount(store: Store, ws: WsHandle): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.append(root);
  container = root;
  await draw(store, ws, root);
  return root;
}

/** The row whose visible name is `name` (caret stripped), in `scope`. */
function rowNamed(scope: ParentNode, selector: string, name: string): HTMLElement {
  const rows = [...scope.querySelectorAll(selector)].filter(
    (el) => (el.textContent ?? "").replace(/^[▾▸]/, "").trim() === name,
  );
  return instanceOf(rows[0], HTMLElement, `${selector} ${name}`);
}

async function openRoot(store: Store, ws: WsHandle, root: HTMLElement): Promise<void> {
  await act(() => rowNamed(root, ".tree-dir", "PROJECT_ROOT").click());
  await draw(store, ws, root);
}

describe("Files tree symlink rows", () => {
  test("a symlink to a directory folds like a directory and lists through its own path", async () => {
    const store = newStore();
    const ws = wsAnswering((path) =>
      path === "link_dir" ? [{ name: "hello.txt", type: "file" }] : ROOT_ENTRIES,
    );
    const root = await mount(store, ws);
    await openRoot(store, ws, root);

    const link = rowNamed(root, ".tree-dir", "link_dir");
    expect(link.classList.contains("tree-symlink")).toBe(true);
    expect(link.querySelector(".tree-icon-symlink")).not.toBeNull();
    expect(link.getAttribute("aria-expanded")).toBe("false");
    // dir と同じ組に並ぶ (dir が先、名前順)。
    const dirNames = [
      ...root.querySelectorAll(".tree-children > li > .tree-row-line > .tree-dir"),
    ].map((el) => (el.textContent ?? "").replace(/^[▾▸]/, "").trim());
    expect(dirNames).toEqual(["link_dir", "real_dir"]);

    await act(() => link.click());
    await draw(store, ws, root);
    expect(listed).toEqual(["", "link_dir"]);
    expect(rowNamed(root, ".tree-dir", "link_dir").getAttribute("aria-expanded")).toBe("true");
    const child = rowNamed(root, "a.tree-file", "hello.txt");
    expect(child.getAttribute("href")).toBe(fileHref(SID, "link_dir/hello.txt", { section: null }));
  });

  test("a symlink to a file stays a file link; one that cannot be opened is not a link", async () => {
    const store = newStore();
    const ws = wsAnswering(() => ROOT_ENTRIES);
    const root = await mount(store, ws);
    await openRoot(store, ws, root);

    const file = rowNamed(root, "a.tree-file", "link_file");
    expect(file.classList.contains("tree-symlink")).toBe(true);
    expect(file.getAttribute("href")).toBe(fileHref(SID, "link_file", { section: null }));

    for (const name of ["link_out", "link_fifo"]) {
      const row = rowNamed(root, ".tree-row", name);
      expect(row.tagName).toBe("SPAN");
      expect(row.classList.contains("tree-other")).toBe(true);
      expect(row.classList.contains("tree-symlink")).toBe(true);
      expect(row.querySelector(".tree-icon-symlink")).not.toBeNull();
      expect(row.classList.contains("tree-dir")).toBe(false);
    }
  });

  test("a favorited symlink to a directory is a directory row in お気に入り", async () => {
    localStorage.setItem(favoritesStorageKey(CWD), JSON.stringify([`${CWD}/link_dir`]));
    const store = newStore();
    store.dispatch({ type: "fs/dir-loaded", sid: SID, path: "", entries: ROOT_ENTRIES });
    const ws = wsAnswering((path) =>
      path === "link_dir" ? [{ name: "hello.txt", type: "file" }] : ROOT_ENTRIES,
    );
    const root = await mount(store, ws);
    await draw(store, ws, root);

    const favorites = instanceOf(root.querySelector(".tree-favorites"), HTMLElement, "favorites");
    const link = rowNamed(favorites, ".tree-dir", "link_dir");
    expect(link.classList.contains("tree-symlink")).toBe(true);
    await act(() => link.click());
    await draw(store, ws, root);
    expect(listed).toContain("link_dir");
    rowNamed(favorites, "a.tree-file", "hello.txt");
  });

  // fs_delete は名前そのものが symlink なら拒むので、選んだ symlink の行には × を出さない。
  // 普通のファイルの行には今まで通り出る (対照)。
  test("a selected file symlink row has no delete button; a selected plain file has one", async () => {
    const entries: FsEntry[] = [
      { name: "link_file", type: "symlink", target: "file" },
      { name: "plain.txt", type: "file" },
    ];
    for (const [name, expected] of [
      ["link_file", false],
      ["plain.txt", true],
    ] as const) {
      const store = newStore();
      store.dispatch({
        type: "locator/changed",
        locator: { view: "session", sid: SID, path: name },
        sidebar: EMPTY_SIDEBAR_URL,
      });
      const ws = wsAnswering(() => entries);
      const root = await mount(store, ws);
      await draw(store, ws, root);
      const row = rowNamed(root, "a.tree-file", name);
      expect(row.classList.contains("tree-selected")).toBe(true);
      const line = instanceOf(row.parentElement, HTMLElement, "row line");
      expect({ name, hasDelete: line.querySelector(".tree-delete-toggle") !== null }).toEqual({
        name,
        hasDelete: expected,
      });
      await act(() => render(null, root));
      root.remove();
      container = null;
    }
  });
});
