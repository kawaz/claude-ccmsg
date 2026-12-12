// A comment on a quote in a file the Files tab shows (DR-0062 §2, §3, §7,
// §12, §13, P20, P26), mounted.
// 保証内容:
//   - Files のソース表示でテキスト選択すると 💬 ボタンが選択の両方の端に 1 つずつ (2 つ) 出、どちらの
//     クリックでも同じパス・行番号・引用付きフォームが開く。
//     保存時の comment_add は cwd 相対パス・source・引用・前後コンテキスト・行/列・行テキストの file アンカー
//   - 💬 は今の選択で決まり、選択の両方の端が本文の中にある間は出す。ただしマウスのボタンや指を押している間
//     (pointerdown から pointerup / pointercancel まで) は出さず、離すと出す (💬 そのものの上で押した時は
//     隠さず、クリックでフォームが開く)。キーボードの選択は選んでいる途中も出す。💬 から開いた
//     フォームが開いている間はその選択に出さず、閉じたら残っている選択にすぐ出す
//   - 行番号のみの選択ではボタンを出さない (対象は本文テキストのみ)
//   - md プレビュー選択時は preview アンカーとなり、行範囲は対応する md ブロックの開始〜終了行 (列なし)
//   - 対象ファイルのコメントは現在内容からテキスト再探索した位置の末尾に 💬 マーカーを表示する (行ずれにも対応)。
//     💬 は本文を変更しない層に置き、💬 フィルタへのリンクになる (記憶した TL 位置があればフィルタ付きで復元)
//   - 再探索に失敗したコメントは 💬 フィルタで「元の場所が無くなった」を表示する (見つかったものは出さない)
//   - 範囲選択からフォームを開くと、フォーカス移動で選択が消えても開いている間は `ccmsg-comment` で
//     ハイライトを維持し (💬 は付けない)、✕ 閉じで解除する
import { afterEach, describe, expect, test } from "bun:test";
import { resetCommentFormDrafts } from "../src/client/components/timeline/comment-form-drafts.ts";
import { h, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import type { CommentRecord, FileAnchor, QueueSendItem, UserComment } from "@ccmsg/protocol";
import { FileViewer } from "../src/client/components/FileViewer.tsx";
import { FileCommentFormFloat } from "../src/client/components/FileComments.tsx";
import { useSessionCommentsState } from "../src/client/components/session-comments.ts";
import { SessionCommentsContext } from "../src/client/components/timeline/comment-context.ts";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { timelineHref } from "../src/client/locator.ts";
import { rememberTimelinePosition } from "../src/client/navigation.ts";
import { saveFilesView } from "../src/client/files-view-store.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import type { SessionTreeState } from "../src/client/store.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import { MemStorage, stubGlobal } from "./helpers.ts";
import { stubHighlights } from "./fake-highlights.ts";
import { withDom } from "./dom.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  resetCommentFormDrafts();
  document.getSelection()?.removeAllRanges();
});

const ROOT = "/r";
const FILE = "docs/Q.md";
const SOURCE = [
  "# 問い",
  "",
  "## 裁定待ち",
  "",
  "起動の順を決める。",
  "片付けの時機も決める。",
  "",
  "## 確認待ち",
  "",
].join("\n");

function comment(cid: string, anchor: FileAnchor): UserComment {
  return {
    kind: "comment",
    author: "user",
    cid,
    session_id: SID,
    anchor,
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z" },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
  };
}

/** The session's screen as far as comments go: the one host, its Files'
 * viewer of `FILE` (the tree as it stood once the file loaded), the form
 * floating over it, and its Timeline. */
function Screen({
  tree,
  filesLater = false,
  children,
}: {
  tree: SessionTreeState;
  /** The Files tab comes up only once the locator is on it (as it does when
   * the 💬 filter's 「コメントした場所へ」 is followed from the Timeline). */
  filesLater?: boolean;
  children?: ComponentChildren;
}) {
  const host = useSessionCommentsState(ROOT, ROOT);
  const { store } = useApp();
  const timelineTree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  const onFiles = useStoreState(store, (s) => s.view === "session");
  return h(
    SessionCommentsContext.Provider,
    { value: host },
    !filesLater || onFiles
      ? h(FileViewer, { sid: SID, tree, peer: undefined, workspaceFolders: [] })
      : null,
    h(FileCommentFormFloat, { sid: SID }),
    timelineTree === undefined
      ? null
      : h(Timeline, {
          key: SID,
          sid: SID,
          timeline: timelineTree.timeline,
          search: timelineTree.timelineSearch,
          sessionStatus: undefined,
          agent: null,
          active: true,
          visible: true,
        }),
    children,
  );
}

interface Opened {
  root: HTMLElement;
  store: Store;
  adds: Array<Parameters<FakeTranscriptWs["handle"]["commentAdd"]>[1]>;
}

/** The file loaded in the Files tab, the Timeline under the 💬 filter, and
 * `records` the session's comments. */
async function open(
  records: readonly CommentRecord[] = [],
  options: { before?: () => void; filesLater?: boolean } = {},
): Promise<Opened> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  // The file is seen in its source unless `before` says otherwise: markdown
  // opens in the preview when the session has no choice remembered.
  (options.before ?? (() => saveFilesView(SID, { path: FILE, viewMode: "code" })))();
  // happy-dom has no Navigation API: no entry (nothing to restore) and no
  // change of it.
  restores.push(
    stubGlobal("navigation", {
      currentEntry: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  );
  const store = timelineStore();
  store.dispatch({
    type: "locator/changed",
    locator: { view: "session", sid: SID, path: FILE },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({ type: "fs/file-loading", sid: SID, path: FILE, generation: 1 });
  store.dispatch({
    type: "fs/file-loaded",
    sid: SID,
    path: FILE,
    generation: 1,
    response: {
      ok: true,
      sid: SID,
      path: FILE,
      size: SOURCE.length,
      truncated: false,
      binary: false,
      content: SOURCE,
      mtime: "2030-01-01T00:00:00.000Z",
    },
  });
  const tree = store.getState().sessionTrees.get(SID);
  if (tree === undefined) throw new Error("expected the session's tree");
  store.dispatch({
    type: "locator/changed",
    locator: { view: "timeline", sid: SID, filter: "comment" },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({
    type: "comments/loaded",
    readMarks: [],
    sid: SID,
    comments: [...records],
    threads: [],
    drafts: [],
  });
  const ws = new FakeTranscriptWs(store);
  const adds: Opened["adds"] = [];
  const handle = {
    ...ws.handle,
    commentAdd: (_sid: string, input: Opened["adds"][number]) => {
      adds.push(input);
      return Promise.resolve({
        ok: true as const,
        comment: comment("c9999", {
          kind: "file",
          path: FILE,
          view: "source",
          text: "x",
          before: "",
          after: "",
          line: 1,
          line_text: "x",
        }),
      });
    },
    // 送るは保存の後に溜めた分ごと送る (§11): 送れたと答え、フォームが閉じる。
    queueSend: (_sid: string, items: readonly QueueSendItem[]) =>
      Promise.resolve({
        ok: true as const,
        results: items.map((item) =>
          item.kind === "comment"
            ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
            : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
        ),
      }),
  };
  const root = await mounted.mount(
    store,
    handle,
    h(Screen, { tree, filesLater: options.filesLater ?? false }),
  );
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page(exchange(1)));
  return { root, store, adds };
}

/** Chooses `words` in the text below `scope`, as a person's drag does. */
async function choose(scope: Element, words: string): Promise<void> {
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = node.nodeValue?.indexOf(words) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    await act(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    return;
  }
  throw new Error(`no ${words} below the scope`);
}

function choiceButton(): HTMLButtonElement | null {
  const found = document.querySelector(".tl-comment-choice");
  return found instanceof HTMLButtonElement ? found : null;
}

/** The 💬 by the choice, the one at its start then the one at its end. */
function choiceButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll(".tl-comment-choice")].filter(
    (found) => found instanceof HTMLButtonElement,
  );
}

function element(found: Element | null, what: string): HTMLElement {
  if (!(found instanceof HTMLElement)) throw new Error(`expected ${what}`);
  return found;
}

/** Writes `body` in the form open and presses the chosen side (送る). */
async function save(body: string): Promise<void> {
  const form = element(document.querySelector(".tl-comment-float"), "the comment form");
  const input = form.querySelector("textarea");
  if (!(input instanceof HTMLTextAreaElement)) throw new Error("expected the text");
  await act(() => {
    input.value = body;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = form.querySelector('.send-split > [aria-current="true"]');
  if (!(send instanceof HTMLButtonElement)) throw new Error("expected the chosen side");
  await act(async () => {
    send.click();
    await Promise.resolve();
  });
}

describe("a comment on a quote in a file's source", () => {
  test("choose → 💬 → the form with the file, its line and the text → a file anchor", async () => {
    const { root, adds } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    const button = choiceButton();
    expect(button).not.toBeNull();
    await act(() => button?.click());
    const head = element(document.querySelector(".tl-comment-float-header"), "the form's head");
    expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:5`);
    expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("順を決める");
    await save("ここは?");
    expect(adds).toHaveLength(1);
    expect(adds[0]?.anchor).toEqual({
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "# 問い ## 裁定待ち 起動の",
      after: "。 片付けの時機も決める。 ## 確認待ち",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
  });

  // 何を保証するか (DR-0062 §3): 💬 は選択の両方の端に 1 つずつ出、どちらを押しても同じ引用の
  // フォームを開き、同じ file アンカーのコメントになる。
  test("a 💬 at each end of the choice: either opens the same form, a comment on the same quote", async () => {
    const { root, adds } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    for (const which of [0, 1]) {
      await choose(body, "順を決める");
      const buttons = choiceButtons();
      expect(buttons).toHaveLength(2);
      await act(() => buttons[which]?.click());
      const head = element(document.querySelector(".tl-comment-float-header"), "the form's head");
      expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:5`);
      expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("順を決める");
      await save(`ここは? ${String(which)}`);
    }
    expect(adds).toHaveLength(2);
    expect(adds[1]?.anchor).toEqual(adds[0]?.anchor);
    expect(adds[0]?.anchor).toMatchObject({
      kind: "file",
      view: "source",
      text: "順を決める",
      line: 5,
    });
  });

  test("the line numbers alone chosen make no 💬", async () => {
    const { root } = await open();
    const lineNo = element(root.querySelector(".viewer-line .viewer-lineno"), "a line number");
    await choose(lineNo, "1");
    expect(choiceButton()).toBeNull();
  });

  // 何を保証するか (DR-0062 §3): マウスのボタンや指を押している間 (pointerdown から pointerup /
  // pointercancel まで) は、選択が本文の中にあっても 💬 を出さない (ドラッグで選んでいる途中の
  // 邪魔になるため)。離すと、その時の選択に 2 つ出す。押す前から出ていた 💬 も、押すと消える。
  for (const release of ["pointerup", "pointercancel"] as const) {
    test(`none while a pointer is pressed on the page, out once it is released (${release})`, async () => {
      const { root } = await open();
      const body = element(root.querySelector(".viewer-body"), "the source");
      await act(() => {
        body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      await choose(body, "順を決める");
      expect(choiceButtons()).toHaveLength(0);
      await choose(body, "起動の順を決める");
      expect(choiceButtons()).toHaveLength(0);
      await act(() => {
        body.dispatchEvent(new PointerEvent(release, { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons()).toHaveLength(2);

      await act(() => {
        body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons()).toHaveLength(0);
      await act(() => {
        body.dispatchEvent(new PointerEvent(release, { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons()).toHaveLength(2);
    });
  }

  // 何を保証するか (DR-0062 §3): キーボードの選択 (Shift + 矢印等) はポインタを押していないので、
  // 選んでいる途中も選択の変化で出し、選択が変われば付いて出たまま。選択が無くなれば消える。
  test("a choice made by keys: the 💬 are out while it is being made, and go with it", async () => {
    const { root } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await act(() => {
      body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }),
      );
    });
    await choose(body, "順を決める");
    expect(choiceButtons()).toHaveLength(2);
    await choose(body, "起動の順を決める");
    expect(choiceButtons()).toHaveLength(2);
    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(choiceButtons()).toHaveLength(0);
  });

  // 何を保証するか (DR-0062 §3): 💬 そのものの上で押した時は隠さない (隠すとクリックにならない)。
  // 押している間に選択が解かれても (モバイルのタップ) 消えず、離してクリックすると選んだ時の引用で
  // フォームが開く。
  test("pressed on a 💬 itself: it stays, and the click opens the form on the choice", async () => {
    const { root } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    const button = choiceButtons()[1];
    if (button === undefined) throw new Error("no 💬");
    await act(() => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    expect(choiceButtons()).toHaveLength(2);
    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(choiceButtons()).toHaveLength(2);
    await act(() => {
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
    });
    expect(choiceButtons()).toHaveLength(2);
    await act(() => button.click());
    const head = element(document.querySelector(".tl-comment-float-header"), "the form's head");
    expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("順を決める");
  });

  test("a comment is found again by its text after lines moved, with a 💬 in a layer of its own", async () => {
    // Kept when 「起動の順を決める。」 was line 3.
    const moved = comment("c1111", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "## 裁定待ち 起動の",
      after: "。 片付けの",
      line: 3,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root } = await open([moved]);
    const body = element(root.querySelector(".viewer-body"), "the source");
    const marks = body.querySelectorAll(".tl-comment-quote-marks .tl-comment-quote-mark");
    expect(marks).toHaveLength(1);
    const mark = element(marks[0] ?? null, "the 💬");
    expect(mark.getAttribute("href")).toContain("filter=comment");
    // The source's lines draw what they drew.
    expect([...body.querySelectorAll(".viewer-text")].map((t) => t.textContent)).toEqual(
      SOURCE.split("\n").slice(0, -1),
    );
    // Found: the 💬 filter says nothing of its place.
    expect(root.textContent).not.toContain("元の場所が無くなった");
  });

  test("the 💬 goes to the 💬 filter at the position the Timeline last stood at", async () => {
    rememberTimelinePosition(SID, "u-42");
    restores.push(() => rememberTimelinePosition(SID, "head"));
    const found = comment("c1112", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "## 裁定待ち 起動の",
      after: "。 片付けの",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root } = await open([found]);
    const mark = element(root.querySelector(".viewer-body .tl-comment-quote-mark"), "the 💬");
    expect(mark.getAttribute("href")).toBe(timelineHref(SID, "u-42", "comment"));
  });

  test("a comment whose text is gone from the file is said gone in the 💬 filter", async () => {
    const gone = comment("c2222", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "(なし)",
      before: "## 裁定待ち",
      after: "## 確認待ち",
      line: 5,
      col: 1,
      line_text: "(なし)",
    });
    const { root } = await open([gone]);
    expect(root.querySelector(".viewer-body .tl-comment-quote-mark")).toBeNull();
    const lost = [...root.querySelectorAll(".tl-comment-lost")].map((el) => el.textContent);
    expect(lost).toEqual(["元の場所が無くなった"]);
    // The way back to the file stays.
    const place = [...root.querySelectorAll("a.tl-comment-place")].map((el) =>
      el.getAttribute("href"),
    );
    expect(place).toHaveLength(1);
    expect(place[0]).toContain(`path=${encodeURIComponent(FILE)}`);
  });

  // 何を保証するか (DR-0062 §13「元の場所へ」): 「コメントした場所へ」はファイルを付けた表示
  // (ここではソース) で開く。Files が前にプレビューで開かれていて、その記憶から開き直す時も。
  test("「コメントした場所へ」 opens the file in the view it was made in, over the view Files last had", async () => {
    const here = comment("c3333", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "起動の",
      after: "。",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root, store } = await open([here], {
      before: () => saveFilesView(SID, { path: FILE, viewMode: "preview" }),
      filesLater: true,
    });
    const place = element(root.querySelector("a.tl-comment-place"), "コメントした場所へ");
    await act(() => {
      place.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "session", sid: SID, path: FILE },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(root.querySelector(".viewer-preview")).toBeNull();
    const body = element(root.querySelector(".viewer-body"), "the source");
    expect(body.querySelector(".tl-comment-quote-mark")).not.toBeNull();
  });
});

describe("a comment on a quote in a file's markdown preview", () => {
  test("a choice is on the lines of the markdown block it is in, with no column", async () => {
    const { root, adds } = await open();
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await choose(preview, "片付け");
    await act(() => choiceButton()?.click());
    const head = element(document.querySelector(".tl-comment-float-header"), "the form's head");
    // The paragraph of lines 5-6.
    expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:5-6`);
    await save("ここは?");
    expect(adds[0]?.anchor).toMatchObject({
      kind: "file",
      path: FILE,
      view: "preview",
      text: "片付け",
      line: 5,
      end_line: 6,
      line_text: "起動の順を決める。",
    });
    expect(adds[0]?.anchor).not.toHaveProperty("col");
  });

  // 何を保証するか (DR-0062 §3): 💬 を出すかは今の選択で決まる。選択の両方の端がプレビューの中に
  // あれば出す (押している間は出さず、離すと出す)。プレビューとその外 (表示の切り替えのタブ) に
  // またがる選択、プレビューの外だけの選択には出さない。
  test("the 💬 are out once the choice is made in the preview; none from it out of it", async () => {
    const { root } = await open();
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    if (!(previewTab instanceof HTMLElement)) throw new Error("no プレビュー");
    await act(() => previewTab.click());
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await act(() => {
      preview.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    await choose(preview, "片付け");
    expect(choiceButtons()).toHaveLength(0);
    await act(() => {
      preview.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
    });
    expect(choiceButtons()).toHaveLength(2);

    await choose(previewTab, "プレビュー");
    expect(choiceButtons()).toHaveLength(0);

    const tabText = previewTab.firstChild;
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
    let inside: Node | null = null;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.nodeValue?.includes("片付け") === true) inside = node;
    }
    if (tabText === null || inside === null) throw new Error("no text to choose");
    const range = document.createRange();
    range.setStart(tabText, 0);
    range.setEnd(inside, (inside.nodeValue ?? "").indexOf("片付け") + 3);
    await act(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.getSelection()?.isCollapsed).toBe(false);
    expect(choiceButtons()).toHaveLength(0);
  });
});

describe("the quote the comment form is open on (DR-0062 §3)", () => {
  /** Lets the highlight's registration (once per turn of the event loop) run. */
  async function painted(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
  }

  async function cancel(): Promise<void> {
    const form = element(document.querySelector(".tl-comment-float"), "the comment form");
    const button = form.querySelector(".composer-panel-close");
    if (!(button instanceof HTMLButtonElement)) throw new Error("no ✕");
    await act(() => button.click());
  }

  // 何を保証するか (DR-0062 §3): 💬 を押してフォームを開いたら、選択が残っていても 💬 を 2 つとも
  // 出さない (選択が同じまま読み直されても)。フォームを閉じたら (✕・保存)、選び直さなくても残って
  // いる選択に 2 つともすぐ出す。ソースとプレビューの両方で。
  for (const view of ["source", "preview"] as const) {
    test(`in the ${view}: the 💬 go while the form they opened is open, and come back once it closes`, async () => {
      const { root } = await open();
      if (view === "preview") {
        const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
          (tab) => tab.textContent === "プレビュー",
        );
        await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
      }
      const scope = element(
        root.querySelector(view === "source" ? ".viewer-body" : ".viewer-preview"),
        `the ${view}`,
      );
      await choose(scope, "片付け");
      await act(() => choiceButtons()[0]?.click());
      expect(document.querySelector(".tl-comment-float")).not.toBeNull();
      expect(choiceButtons()).toHaveLength(0);
      await act(() => {
        document.dispatchEvent(new Event("selectionchange"));
      });
      expect(choiceButtons()).toHaveLength(0);
      await cancel();
      expect(document.querySelector(".tl-comment-float")).toBeNull();
      expect(choiceButtons()).toHaveLength(2);

      await act(() => choiceButtons()[1]?.click());
      expect(choiceButtons()).toHaveLength(0);
      await save("ここは?");
      expect(document.querySelector(".tl-comment-float")).toBeNull();
      expect(choiceButtons()).toHaveLength(2);
    });
  }

  // 何を保証するか (DR-0062 §3): フォームが開いている間でも、別の範囲を選び直せばその選択に
  // 💬 を 2 つ出す。
  test("in the source: another choice made while the form is open brings its 💬 out", async () => {
    const { root } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    await act(() => choiceButtons()[0]?.click());
    expect(choiceButtons()).toHaveLength(0);
    await choose(body, "片付け");
    expect(document.querySelector(".tl-comment-float")).not.toBeNull();
    expect(choiceButtons()).toHaveLength(2);
  });

  test("in the source: painted while the form is open after the choice is gone, until ✕", async () => {
    const { root } = await open();
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    await act(() => choiceButton()?.click());
    // The form takes the focus, and the choice goes.
    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["順を決める"]);
    // It is no comment yet: no 💬 after it.
    expect(body.querySelector(".tl-comment-quote-mark")).toBeNull();
    await cancel();
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
  });

  test("in the markdown preview: painted while the form is open, until ✕", async () => {
    const { root } = await open();
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await choose(preview, "片付け");
    await act(() => choiceButton()?.click());
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["片付け"]);
    await cancel();
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
  });
});
