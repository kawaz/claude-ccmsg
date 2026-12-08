// The 編集 of a file in the Files tab and its unsaved text (DR-0051 §9,
// DR-0075), mounted.
// 何を保証するか:
//   - 編集は URL を持つ (`?edit=true`): 編集のボタンはその URL を push する。編集の URL を
//     直接開くと編集の画面で開き、編集できないファイル (先頭のみ読めたもの) は見る画面
//   - 保存・キャンセルで編集を終える: 直前のエントリが同じファイルを見る画面なら
//     back、そうでなければ (編集の URL を直接開いた) 見る画面の URL に replace
//   - 編集中に「戻る」や別のファイルで離れても、未保存の中身は残る: 「進む」で編集の
//     エントリに戻るか、編集のボタンを押すと、未保存の中身の編集の状態で開く。プレビュー
//     で離れたらプレビューのまま。続きを打てて、保存は編集を始めた時に読んだ mtime /
//     size を楽観ロックに渡す (戻った時の読み直しの値ではない)
//   - 保存とキャンセルで、そのファイルの未保存の編集が消える
//   - 未保存の編集はセッションとパスごとに別々 (別のファイル・別のセッションの同じ
//     パスに混ざらない)
//   - 未保存の変更がある間は編集の画面の枠の色が変わり、見出しに「未保存」が出る。
//     保存するか元の中身に戻すと消える
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { ReplyOf } from "@ccmsg/protocol";
import { FileViewer } from "../src/client/components/FileViewer.tsx";
import { useApp } from "../src/client/context.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { loadFileEditDraft, resetFileEditDrafts } from "../src/client/file-edit-drafts.ts";
import { saveFilesView } from "../src/client/files-view-store.ts";
import { fileHref } from "../src/client/locator.ts";
import { setupNavigation } from "../src/client/navigation.ts";
import type { Store } from "../src/client/useStore.ts";
import { defined, instanceOf, MemStorage, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, SID, timelineStore } from "./timeline-harness.ts";
import { installFakeNavigation, type FakeNavigation } from "./fake-navigation.ts";

withDom();

const SID2 = "aaaaaaaa-0000-4000-8000-000000000002";
const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  document.getSelection()?.removeAllRanges();
  resetFileEditDrafts();
  history.replaceState(null, "", "/");
});

const FILES: Record<string, string> = {
  "A.md": "# A\n\n[B](B.md)\n",
  "B.md": "# B\n\nbody\n",
  "big.md": "# big\n",
};

interface Edit {
  path: string;
  content: string;
  expectedMtime: string;
}

/** The Files tab of session `sid` as the store has it, the way FilesPanes
 * hands it to the viewer. */
function Viewer({ sid }: { sid: string }) {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(sid));
  return tree === undefined
    ? null
    : h(FileViewer, { sid, tree, peer: undefined, workspaceFolders: [] });
}

interface Tab {
  root: HTMLElement;
  store: Store;
  navigation: FakeNavigation;
  edits: Edit[];
  /** The mtime the daemon reads the files with from now on. */
  setMtime: (mtime: string) => void;
  /** Holds fs_edit's answers until `release` (a slow save). */
  holdSaves: () => { release: () => void };
}

/** The Files tab of `sid` opened on `url`, the files read from FILES
 * (`big.md` read only in part). The Navigation API is the stand-in of
 * fake-navigation.ts, with the webui's navigation on it. */
async function open(sid: string, url: string): Promise<Tab> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  // The files are seen in their source: markdown opens in the preview when the
  // session has no choice remembered.
  saveFilesView(sid, { path: "A.md", viewMode: "code" });
  const installed = installFakeNavigation(url);
  restores.push(installed.restore);
  const store = timelineStore();
  let mtime = "2030-01-01T00:00:00.000Z";
  const edits: Edit[] = [];
  let held: Promise<void> | null = null;
  const ws = new FakeTranscriptWs(store);
  const handle = {
    ...ws.handle,
    fsRead: (readSid: string, readPath: string): Promise<ReplyOf<"fs_read">> => {
      const content = defined(FILES[readPath], readPath);
      return Promise.resolve({
        ok: true,
        sid: readSid,
        path: readPath,
        size: content.length,
        truncated: readPath === "big.md",
        binary: false,
        content,
        mtime,
      });
    },
    fsEdit: (
      editSid: string,
      editPath: string,
      _kind: string,
      content: string,
      expectedMtime: string,
    ): Promise<ReplyOf<"fs_edit">> => {
      edits.push({ path: editPath, content, expectedMtime });
      const reply: ReplyOf<"fs_edit"> = { ok: true, sid: editSid, path: editPath, size: 0, mtime };
      if (held === null) return Promise.resolve(reply);
      const gate = held;
      return gate.then(() => reply);
    },
  };
  setupNavigation(store, handle);
  const root = await mounted.mount(store, handle, h(Viewer, { sid }));
  await settled();
  return {
    root,
    store,
    navigation: installed.navigation,
    edits,
    setMtime: (next: string) => {
      mtime = next;
    },
    holdSaves: () => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return { release: () => gate.resolve() };
    },
  };
}

/** Lets the read and what it sets off run, a navigation.back() included
 * (it goes in a later task). */
async function settled(): Promise<void> {
  await act(() => Promise.resolve());
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  await act(() => Promise.resolve());
}

/** Goes to `path` of `sid` as a link or the tree does (a push), and lets it load. */
async function go(tab: Tab, sid: string, path: string): Promise<void> {
  await act(() => tab.navigation.navigate(fileHref(sid, path), { history: "push" }));
  await settled();
}

/** 戻る / 進む to `url`. */
async function traverse(tab: Tab, url: string): Promise<void> {
  await act(() => tab.navigation.traverse(url));
  await settled();
}

function button(root: HTMLElement, selector: string, what: string): HTMLButtonElement {
  return instanceOf(root.querySelector(selector), HTMLButtonElement, what);
}

function editor(root: HTMLElement): HTMLElement | null {
  const found = root.querySelector('[role="textbox"][aria-label="ファイル本文"]');
  return found instanceof HTMLElement ? found : null;
}

async function startEdit(tab: Tab): Promise<HTMLElement> {
  await act(() =>
    button(tab.root, 'button[aria-label="ファイルを編集"]', "the 編集 button").click(),
  );
  await settled();
  return defined(editor(tab.root), "the 編集 area");
}

/** Types `words` at the start of the area, as typing does. */
async function type(area: HTMLElement, words: string): Promise<void> {
  const text = instanceOf(area.firstChild, Text, "the area's text");
  await act(() => {
    text.insertData(0, words);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Takes `count` characters off the start of the area, as deleting does. */
async function deleteStart(area: HTMLElement, count: number): Promise<void> {
  const text = instanceOf(area.firstChild, Text, "the area's text");
  await act(() => {
    text.deleteData(0, count);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function save(tab: Tab): Promise<void> {
  await act(async () => {
    button(tab.root, '.file-editor button[type="submit"]', "保存").click();
    await Promise.resolve();
  });
  await settled();
}

async function cancel(tab: Tab): Promise<void> {
  await act(() => button(tab.root, ".file-editor-actions button", "キャンセル").click());
  await settled();
}

function editorTab(root: HTMLElement, label: "コード" | "プレビュー"): HTMLButtonElement {
  const found = [...root.querySelectorAll(".file-editor .viewer-mode-btn")].find(
    (el) => el.textContent === label,
  );
  return instanceOf(found, HTMLButtonElement, `the ${label} tab`);
}

const SEEN_A = fileHref(SID, "A.md");
const EDIT_A = fileHref(SID, "A.md", { edit: true });

// The file's whole text is copied from its header (kawaz 2026-12-01「Files で
// コードのコピーボタンが欲しい」).
describe("the file's copy button", () => {
  test("copies the whole text the file was read with", async () => {
    const copied: string[] = [];
    restores.push(
      stubProperty(navigator, "clipboard", {
        value: {
          writeText: (text: string) => {
            copied.push(text);
            return Promise.resolve();
          },
        },
        configurable: true,
      }),
    );
    const tab = await open(SID, fileHref(SID, "B.md"));
    await act(async () => {
      button(tab.root, 'button[aria-label="ファイルの本文 をコピー"]', "the copy button").click();
      await Promise.resolve();
    });
    expect(copied).toEqual([defined(FILES["B.md"], "B.md")]);
  });
});

describe("the 編集's URL", () => {
  test("編集 pushes the 編集 URL of the file, which opens the 編集", async () => {
    const tab = await open(SID, SEEN_A);
    const area = await startEdit(tab);
    expect(tab.navigation.committed).toEqual([`push ${EDIT_A}`]);
    expect(area.textContent).toBe(`${FILES["A.md"]}\n`);
  });

  test("保存 goes back to the file seen when the 編集 was opened from it", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await save(tab);
    expect(tab.navigation.committed).toEqual([`push ${EDIT_A}`, `traverse ${SEEN_A}`]);
    expect(tab.navigation.currentEntry?.index).toBe(0);
    expect(editor(tab.root)).toBeNull();
    expect(tab.edits.map((edit) => edit.content)).toEqual([`XYZ${FILES["A.md"]}`]);
  });

  test("キャンセル goes back to the file seen when the 編集 was opened from it", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await cancel(tab);
    expect(tab.navigation.committed).toEqual([`push ${EDIT_A}`, `traverse ${SEEN_A}`]);
    expect(editor(tab.root)).toBeNull();
    expect(tab.edits).toEqual([]);
  });

  // N1: what 保存 / キャンセル forgot is not made again while the 編集's URL
  // is still the one shown (back() goes in a later task).
  test("保存 and キャンセル leave no unsaved 編集 behind: the next 編集 begins from the file", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await cancel(tab);
    expect(loadFileEditDraft(SID, "A.md")).toBeNull();
    await type(await startEdit(tab), "XYZ");
    await save(tab);
    expect(loadFileEditDraft(SID, "A.md")).toBeNull();
  });

  test("opening the 編集 without a change makes no unsaved 編集", async () => {
    const tab = await open(SID, SEEN_A);
    await startEdit(tab);
    expect(loadFileEditDraft(SID, "A.md")).toBeNull();
    await type(defined(editor(tab.root), "the 編集 area"), "X");
    expect(loadFileEditDraft(SID, "A.md")?.text).toBe(`X${FILES["A.md"]}`);
  });

  // N2: a save answered after the user went to another file ends the 編集
  // without taking the screen back.
  test("a save answered after another file was opened does not pull the screen back", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    const slow = tab.holdSaves();
    await act(() => button(tab.root, '.file-editor button[type="submit"]', "保存").click());
    await go(tab, SID, "B.md");
    const before = [...tab.navigation.committed];
    await act(() => slow.release());
    await settled();
    expect(tab.navigation.committed).toEqual(before);
    expect(location.search).toBe("?path=B.md");
    expect(tab.edits.map((edit) => edit.content)).toEqual([`XYZ${FILES["A.md"]}`]);
    expect(loadFileEditDraft(SID, "A.md")).toBeNull();
  });

  test("the 編集 URL opened directly opens the 編集, and 保存 replaces it with the file seen", async () => {
    const tab = await open(SID, EDIT_A);
    const area = defined(editor(tab.root), "the 編集 area");
    expect(area.textContent).toBe(`${FILES["A.md"]}\n`);
    await type(area, "XYZ");
    await save(tab);
    expect(tab.navigation.committed).toEqual([`replace ${SEEN_A}`]);
    expect(tab.navigation.entries().length).toBe(1);
    expect(editor(tab.root)).toBeNull();
  });

  test("キャンセル of the 編集 URL opened directly replaces it with the file seen", async () => {
    const tab = await open(SID, EDIT_A);
    await cancel(tab);
    expect(tab.navigation.committed).toEqual([`replace ${SEEN_A}`]);
    expect(editor(tab.root)).toBeNull();
  });

  test("a file read only in part is seen on its 編集 URL", async () => {
    const tab = await open(SID, fileHref(SID, "big.md", { edit: true }));
    expect(editor(tab.root)).toBeNull();
    expect(tab.root.querySelector(".viewer-body")?.textContent).toContain("# big");
  });
});

describe("an unsaved 編集", () => {
  test("is taken up again by 戻る and 進む: 進む to the 編集 opens it as it was left", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await traverse(tab, SEEN_A);
    expect(editor(tab.root)).toBeNull();
    await traverse(tab, EDIT_A);
    expect(defined(editor(tab.root), "the 編集 area again").textContent).toBe(
      `XYZ${FILES["A.md"]}\n`,
    );
  });

  test("is there again after another file: 戻る to the 編集, typing goes on, saved on the first read's lock", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await go(tab, SID, "B.md");
    expect(editor(tab.root)).toBeNull();
    expect(tab.root.querySelector(".viewer-body")?.textContent).toContain("body");

    // The file changes on disk meanwhile: the 編集 keeps its own text and the
    // lock of the read it began on.
    tab.setMtime("2030-01-02T00:00:00.000Z");
    await traverse(tab, EDIT_A);
    const area = defined(editor(tab.root), "the 編集 area again");
    expect(area.textContent).toBe(`XYZ${FILES["A.md"]}\n`);
    await type(area, "!");
    await save(tab);
    expect(tab.edits).toEqual([
      { path: "A.md", content: `!XYZ${FILES["A.md"]}`, expectedMtime: "2030-01-01T00:00:00.000Z" },
    ]);
  });

  test("is taken up again by 編集 when the file is seen again", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await go(tab, SID, "B.md");
    await go(tab, SID, "A.md");
    expect(editor(tab.root)).toBeNull();
    expect((await startEdit(tab)).textContent).toBe(`XYZ${FILES["A.md"]}\n`);
  });

  test("left on プレビュー comes back on プレビュー, drawing what was typed", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await act(() => editorTab(tab.root, "プレビュー").click());
    await go(tab, SID, "B.md");
    await traverse(tab, EDIT_A);
    expect(editorTab(tab.root, "プレビュー").getAttribute("aria-selected")).toBe("true");
    const preview = defined(tab.root.querySelector(".file-editor .viewer-preview"), "the preview");
    expect(preview.textContent).toContain("XYZ# A");
    await act(() => editorTab(tab.root, "コード").click());
    expect(defined(editor(tab.root), "the 編集 area").textContent).toBe(`XYZ${FILES["A.md"]}\n`);
  });

  test("is forgotten on 保存: the 編集 begins again from the file", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await save(tab);
    await go(tab, SID, "B.md");
    await go(tab, SID, "A.md");
    expect(editor(tab.root)).toBeNull();
    expect((await startEdit(tab)).textContent).toBe(`${FILES["A.md"]}\n`);
  });

  test("is forgotten on キャンセル: the 編集 begins again from the file", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    await cancel(tab);
    await go(tab, SID, "B.md");
    await go(tab, SID, "A.md");
    expect(editor(tab.root)).toBeNull();
    expect((await startEdit(tab)).textContent).toBe(`${FILES["A.md"]}\n`);
  });

  test("is kept by session and by path", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "in A ");
    // Another file of the session is not being edited, and its own 編集 is
    // its own.
    await go(tab, SID, "B.md");
    expect(editor(tab.root)).toBeNull();
    await type(await startEdit(tab), "in B ");
    await go(tab, SID, "A.md");
    expect((await startEdit(tab)).textContent).toBe(`in A ${FILES["A.md"]}\n`);
    await go(tab, SID, "B.md");
    expect((await startEdit(tab)).textContent).toBe(`in B ${FILES["B.md"]}\n`);
    await mounted.unmount();

    // The same path in another session is not being edited.
    const other = await open(SID2, fileHref(SID2, "A.md", { edit: true }));
    expect(defined(editor(other.root), "the other session's 編集").textContent).toBe(
      `${FILES["A.md"]}\n`,
    );
  });
});

describe("編集 of a file with an unsaved 編集", () => {
  function editButton(root: HTMLElement): HTMLButtonElement {
    return button(root, 'button[aria-label="ファイルを編集"]', "the 編集 button");
  }

  test("says so on the file seen, and takes it up", async () => {
    const tab = await open(SID, SEEN_A);
    expect(editButton(tab.root).hasAttribute("data-draft")).toBe(false);
    expect(editButton(tab.root).title).toBe("ファイルを編集");
    await type(await startEdit(tab), "XYZ");
    await go(tab, SID, "B.md");
    expect(editButton(tab.root).hasAttribute("data-draft")).toBe(false);
    await go(tab, SID, "A.md");
    expect(editButton(tab.root).hasAttribute("data-draft")).toBe(true);
    expect(editButton(tab.root).title).toBe("ファイルを編集 (未保存の編集があります)");
    expect((await startEdit(tab)).textContent).toBe(`XYZ${FILES["A.md"]}\n`);
  });
});

describe("the frame of a 編集 with unsaved changes", () => {
  function unsaved(root: HTMLElement): { frame: boolean; label: string | null } {
    const form = defined(root.querySelector(".file-editor"), "the 編集");
    return {
      frame: form.hasAttribute("data-unsaved"),
      label: root.querySelector(".file-editor-unsaved")?.textContent ?? null,
    };
  }

  test("changes as the text is changed, and comes back when it is as saved again", async () => {
    const tab = await open(SID, SEEN_A);
    const area = await startEdit(tab);
    expect(unsaved(tab.root)).toEqual({ frame: false, label: null });
    await type(area, "XYZ");
    expect(unsaved(tab.root)).toEqual({ frame: true, label: "未保存" });
    await deleteStart(area, 3);
    expect(unsaved(tab.root)).toEqual({ frame: false, label: null });
  });

  test("is gone with the 編集 on 保存", async () => {
    const tab = await open(SID, SEEN_A);
    await type(await startEdit(tab), "XYZ");
    expect(unsaved(tab.root).frame).toBe(true);
    await save(tab);
    expect(tab.root.querySelector(".file-editor")).toBeNull();
  });
});
