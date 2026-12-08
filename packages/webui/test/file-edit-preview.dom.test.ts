// The preview of a markdown file while it is edited in the Files tab
// (DR-0051 §8), mounted.
// 保証内容:
//   - md ファイル編集時 (TextFileEditor) にも閲覧時と同じ「コード | プレビュー」タブを
//     合体ボタン (joined-buttons) で表示し、初期選択はコード (非 md 編集では出さない)
//   - 閲覧プレビュー中も「編集」ボタンを表示し、押下でコード編集から開始する
//   - プレビューは未保存の編集内容を描画し、エディタ要素は非表示のまま保持して内容を失わない
//   - コードへ戻すと、プレビュー側でテキスト選択していても切替前の選択範囲 (向き含む)・
//     スクロール位置・フォーカスをエディタへ復元する
//   - プレビュー中に保存を押すと編集中の内容を fs_edit に渡す
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { ReplyOf } from "@ccmsg/protocol";
import { FileViewer } from "../src/client/components/FileViewer.tsx";
import { resetFileEditDrafts } from "../src/client/file-edit-drafts.ts";
import { fileHref } from "../src/client/locator.ts";
import { setupNavigation } from "../src/client/navigation.ts";
import { useApp } from "../src/client/context.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { defined, instanceOf, MemStorage, stubGlobal } from "./helpers.ts";
import { installFakeNavigation } from "./fake-navigation.ts";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, SID, timelineStore } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  document.getSelection()?.removeAllRanges();
  resetFileEditDrafts();
});

const SOURCE = ["# 見出し", "", "本文の段落。", ""].join("\n");
const MTIME = "2030-01-01T00:00:00.000Z";

interface Edit {
  path: string;
  content: string;
  expectedMtime: string;
  expectedSize: number;
}

/** The Files tab as the store has it, the way FilesPanes hands it to the
 * viewer. */
function Viewer() {
  const { store } = useApp();
  const tree = useStoreState(store, (st) => st.sessionTrees.get(SID));
  return tree === undefined
    ? null
    : h(FileViewer, { sid: SID, tree, peer: undefined, workspaceFolders: [] });
}

/** The Files tab on `path` (holding `content`), as it is seen. */
async function openViewer(
  path: string,
  content = SOURCE,
): Promise<{ root: HTMLElement; edits: Edit[] }> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  // happy-dom has no Navigation API: the stand-in of fake-navigation.ts, with
  // the webui's navigation on it (編集 is a navigation to the 編集 URL).
  const installed = installFakeNavigation(fileHref(SID, path));
  restores.push(installed.restore);
  const store = timelineStore();
  const read: ReplyOf<"fs_read"> = {
    ok: true,
    sid: SID,
    path,
    size: content.length,
    truncated: false,
    binary: false,
    content,
    mtime: MTIME,
  };
  const edits: Edit[] = [];
  const ws = new FakeTranscriptWs(store);
  const handle = {
    ...ws.handle,
    fsRead: () => Promise.resolve(read),
    fsEdit: (
      _sid: string,
      editPath: string,
      _kind: string,
      editContent: string,
      expectedMtime: string,
      expectedSize: number,
    ): Promise<ReplyOf<"fs_edit">> => {
      edits.push({ path: editPath, content: editContent, expectedMtime, expectedSize });
      return Promise.resolve({ ok: true, sid: SID, path: editPath, size: 0, mtime: MTIME });
    },
  };
  setupNavigation(store, handle);
  store.dispatch({ type: "fs/file-loading", sid: SID, path, generation: 1 });
  store.dispatch({ type: "fs/file-loaded", sid: SID, path, generation: 1, response: read });
  const root = await mounted.mount(store, handle, h(Viewer, null));
  return { root, edits };
}

function editButton(root: HTMLElement): HTMLButtonElement {
  return instanceOf(
    root.querySelector('button[aria-label="ファイルを編集"]'),
    HTMLButtonElement,
    "the 編集 button",
  );
}

/** The Files tab on `path` (holding `content`), in its 編集 mode. */
async function openEditing(
  path: string,
  content = SOURCE,
): Promise<{ root: HTMLElement; edits: Edit[] }> {
  const opened = await openViewer(path, content);
  await act(() => editButton(opened.root).click());
  return opened;
}

function editor(root: HTMLElement): HTMLElement {
  return instanceOf(
    root.querySelector('[role="textbox"][aria-label="ファイル本文"]'),
    HTMLElement,
    "the 編集 area",
  );
}

function tab(root: HTMLElement, label: "コード" | "プレビュー"): HTMLButtonElement {
  const found = [...root.querySelectorAll(".file-editor .viewer-mode-btn")].find(
    (el) => el.textContent === label,
  );
  return instanceOf(found, HTMLButtonElement, `the ${label} tab`);
}

/** Writes `words` at `offset` of the area's first text node, as typing does. */
async function typeAt(area: HTMLElement, offset: number, words: string): Promise<Text> {
  const text = instanceOf(area.firstChild, Text, "the area's text");
  await act(() => {
    text.insertData(offset, words);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return text;
}

describe("the 編集 of a markdown file", () => {
  test("has the コード | プレビュー tabs of the viewer, on コード", async () => {
    const { root } = await openEditing("docs/NOTE.md");
    const tabs = defined(root.querySelector(".file-editor .viewer-mode-toggle"), "the tabs");
    expect(tabs.getAttribute("role")).toBe("tablist");
    expect(tabs.getAttribute("aria-label")).toBe("表示モード");
    expect(tabs.classList.contains("joined-buttons")).toBe(true);
    expect([...tabs.querySelectorAll(".viewer-mode-btn")].map((el) => el.textContent)).toEqual([
      "コード",
      "プレビュー",
    ]);
    expect(tab(root, "コード").getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector(".file-editor .viewer-preview")).toBeNull();
  });

  test("プレビュー draws what is being edited, the area kept hidden as it is", async () => {
    const { root } = await openEditing("docs/NOTE.md");
    const area = editor(root);
    await typeAt(area, "# 見出し".length, "を足した");
    await act(() => tab(root, "プレビュー").click());
    const preview = defined(root.querySelector(".file-editor .viewer-preview"), "the preview");
    expect(preview.querySelector("h1")?.textContent).toContain("見出しを足した");
    expect(editor(root)).toBe(area);
    expect(area.closest(".file-editor-body-wrap")?.hasAttribute("hidden")).toBe(true);
    expect(area.textContent).toBe(`# 見出しを足した\n\n本文の段落。\n\n`);
    expect(tab(root, "プレビュー").getAttribute("aria-selected")).toBe("true");
  });

  test("コード brings back the choice (backward), the scroll and the focus as they were", async () => {
    const { root } = await openEditing("docs/NOTE.md");
    const area = editor(root);
    const text = await typeAt(area, 0, "");
    await act(() => {
      area.focus();
      // Backward: from after 「本文」 back into 「見出し」 (between 見 and 出).
      document.getSelection()?.setBaseAndExtent(text, 9, text, 3);
      area.scrollTop = 40;
    });
    await act(() => tab(root, "プレビュー").click());
    // A choice in the preview takes the document's selection.
    const preview = defined(root.querySelector(".file-editor .viewer-preview"), "the preview");
    await act(() => {
      const range = document.createRange();
      range.selectNodeContents(preview);
      document.getSelection()?.removeAllRanges();
      document.getSelection()?.addRange(range);
      area.scrollTop = 0;
    });
    await act(() => tab(root, "コード").click());
    expect(root.querySelector(".file-editor .viewer-preview")).toBeNull();
    expect(area.closest(".file-editor-body-wrap")?.hasAttribute("hidden")).toBe(false);
    expect(document.activeElement).toBe(area);
    const selection = defined(document.getSelection(), "the selection");
    expect([
      selection.anchorNode,
      selection.anchorOffset,
      selection.focusNode,
      selection.focusOffset,
    ]).toEqual([text, 9, text, 3]);
    expect(area.scrollTop).toBe(40);
    expect(area.textContent).toBe(`${SOURCE}\n`);
  });

  test("保存 in the preview saves what is being edited", async () => {
    const { root, edits } = await openEditing("docs/NOTE.md");
    await typeAt(editor(root), SOURCE.indexOf("本文"), "新しい");
    await act(() => tab(root, "プレビュー").click());
    const save = instanceOf(
      root.querySelector('.file-editor button[type="submit"]'),
      HTMLButtonElement,
      "保存",
    );
    await act(async () => {
      save.click();
      await Promise.resolve();
    });
    expect(edits).toEqual([
      {
        path: "docs/NOTE.md",
        content: SOURCE.replace("本文", "新しい本文"),
        expectedMtime: MTIME,
        expectedSize: SOURCE.length,
      },
    ]);
  });
});

describe("the コード | プレビュー tabs of a markdown file as it is seen", () => {
  test("are one joined button", async () => {
    const { root } = await openViewer("docs/NOTE.md");
    const tabs = defined(root.querySelector(".viewer-mode-toggle"), "the tabs");
    expect(tabs.classList.contains("joined-buttons")).toBe(true);
    expect(tabs.getAttribute("role")).toBe("tablist");
    expect([...tabs.querySelectorAll(".viewer-mode-btn")].map((el) => el.textContent)).toEqual([
      "コード",
      "プレビュー",
    ]);
  });
});

describe("the 編集 button of a markdown file as it is seen", () => {
  test("is there on the preview too, and 編集 from it starts on コード", async () => {
    const { root } = await openViewer("docs/NOTE.md");
    expect(editButton(root).textContent).toBe("編集");
    const preview = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (el) => el.textContent === "プレビュー",
    );
    await act(() => instanceOf(preview, HTMLButtonElement, "the プレビュー tab").click());
    expect(root.querySelector(".viewer-preview")).not.toBeNull();
    await act(() => editButton(root).click());
    expect(root.querySelector(".file-editor")).not.toBeNull();
    expect(tab(root, "コード").getAttribute("aria-selected")).toBe("true");
    expect(editor(root).closest(".file-editor-body-wrap")?.hasAttribute("hidden")).toBe(false);
  });
});

describe("the 編集 of a file with no preview", () => {
  test("has no コード | プレビュー tabs", async () => {
    const { root } = await openEditing("src/main.ts", "const x = 1;\n");
    expect(root.querySelector(".file-editor")).not.toBeNull();
    expect(root.querySelector(".viewer-mode-toggle")).toBeNull();
  });
});
