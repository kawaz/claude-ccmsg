// The md | source of the boxes a body is written in (DR-0010 §15), mounted:
// the session's input (SessionInputComposer), its main tab and its comment
// tab.
// source (the textarea) is shown first; md draws the text as a response's
// markdown in a box laid over the textarea, which stays the same element, so
// source gives back the text, its selection, its scroll and the focus. A send
// (and a close, then an open) shows source again. The md side does not stop
// the send.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { CommentAddResponse, ErrorResponse, UserComment } from "@ccmsg/protocol";
import { ComposePreview } from "../src/client/components/ComposePreview.tsx";
import { SessionInputComposer } from "../src/client/components/SessionInputComposer.tsx";
import { SegmentView } from "../src/client/components/timeline/segments.tsx";
import {
  resetSessionInputPageState,
  saveDraft,
} from "../src/client/components/session-input-store.ts";
import { useSessionCommentsState } from "../src/client/components/session-comments.ts";
import { resetTabDrafts } from "../src/client/components/tab-drafts.ts";
import { SessionCommentsContext } from "../src/client/components/timeline/comment-context.ts";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, useStoreState } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { instanceOf, MemStorage, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
  uuidOf,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  resetSessionInputPageState();
  resetTabDrafts();
  restores = [stubGlobal("localStorage", new MemStorage())];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

/** Every promise a send chained has settled. */
const drained = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function tab(root: HTMLElement, name: "md" | "source"): HTMLButtonElement {
  const found = [...root.querySelectorAll('[role="tab"]')].find((el) => el.textContent === name);
  return instanceOf(found, HTMLButtonElement, `the ${name} tab`);
}

async function press(button: HTMLButtonElement): Promise<void> {
  await act(() => button.click());
}

async function write(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  await act(() => {
    textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const BODY = "## 見出し\n\n- **太字** と `code`\n\n| a | b |\n| - | - |\n| 1 | 2 |";

describe("the input box's md | source", () => {
  /** The input box, opened; user_prompt answers accepted and is counted. */
  async function openBox(): Promise<{ root: HTMLElement; prompts: string[] }> {
    const store = createStore(initialState());
    const prompts: string[] = [];
    const ws: WsHandle = {
      ...createWsClient((action) => store.dispatch(action)),
      userPrompt: async (_sid, text) => {
        prompts.push(text);
        return { ok: true, outcome: "accepted" };
      },
    };
    const root = await mounted.mount(store, ws, h(SessionInputComposer, { sid: SID }));
    await openFab(root);
    return { root, prompts };
  }

  async function openFab(root: HTMLElement): Promise<void> {
    const fab = instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
    await act(() => fab.click());
  }

  function textareaOf(root: HTMLElement): HTMLTextAreaElement {
    return instanceOf(
      root.querySelector(".session-input-textarea"),
      HTMLTextAreaElement,
      "the textarea",
    );
  }

  // 行の左から 📎、📋、md | source (kawaz 2026-11-25、DR-0010 §15)。
  test("the tabs stand after 📎 and 📋 at the left of the row, source chosen and no preview", async () => {
    const { root } = await openBox();
    const row = instanceOf(root.querySelector(".session-input-actions"), HTMLElement, "the row");
    expect(row.children[0]?.classList.contains("composer-attach-buttons")).toBe(true);
    expect(row.children[1]?.classList.contains("compose-paste")).toBe(true);
    expect(row.children[2]?.getAttribute("role")).toBe("tablist");
    expect(tab(root, "source").getAttribute("aria-selected")).toBe("true");
    expect(tab(root, "md").getAttribute("aria-selected")).toBe("false");
    expect(root.querySelector(".compose-preview")).toBeNull();
    expect(root.querySelector("[data-compose-view]")).toBeNull();
  });

  test("md draws the text as markdown over the textarea; source gives it back as it was", async () => {
    const { root } = await openBox();
    const textarea = textareaOf(root);
    await write(textarea, BODY);
    textarea.focus();
    textarea.setSelectionRange(14, 16);
    textarea.scrollTop = 7;

    await press(tab(root, "md"));
    const preview = instanceOf(root.querySelector(".compose-preview"), HTMLElement, "the preview");
    expect(preview.querySelector("h2")?.textContent?.trim()).toBe("見出し");
    expect(preview.querySelector("strong")?.textContent).toBe("太字");
    expect(preview.querySelector("table")).not.toBeNull();
    // Hidden, not made again: the same textarea, its text and selection kept.
    const frame = instanceOf(textarea.parentElement, HTMLElement, "the frame");
    expect(frame.getAttribute("data-compose-view")).toBe("md");
    expect(preview.parentElement).toBe(frame);
    expect(textareaOf(root)).toBe(textarea);
    expect(tab(root, "md").getAttribute("aria-selected")).toBe("true");

    await press(tab(root, "source"));
    expect(root.querySelector(".compose-preview")).toBeNull();
    expect(frame.hasAttribute("data-compose-view")).toBe(false);
    expect(textareaOf(root)).toBe(textarea);
    expect(textarea.value).toBe(BODY);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([14, 16]);
    expect(textarea.scrollTop).toBe(7);
    expect(document.activeElement).toBe(textarea);
  });

  test("an empty text is an empty box", async () => {
    const { root } = await openBox();
    await press(tab(root, "md"));
    const preview = instanceOf(root.querySelector(".compose-preview"), HTMLElement, "the preview");
    expect(preview.textContent).toBe("");
  });

  test("an attachment's [FILE<N>] is drawn as the link it is sent as", async () => {
    saveDraft(SID, "見て [FILE1] と [FILE2]", [
      {
        n: 1,
        name: "shot.png",
        status: "done",
        progress: 100,
        path: "/tmp/claude-ccmsg-501/attachment/0001.png",
      },
      { n: 2, name: "big.bin", status: "uploading", progress: 10 },
    ]);
    const { root } = await openBox();
    await press(tab(root, "md"));
    const preview = instanceOf(root.querySelector(".compose-preview"), HTMLElement, "the preview");
    const image = instanceOf(preview.querySelector("img"), HTMLImageElement, "the image");
    expect(image.getAttribute("src")).toBe("/attachment/0001.png");
    // Not uploaded yet: as typed.
    expect(preview.textContent).toContain("[FILE2]");
  });

  test("sent from md, the box opened again shows source", async () => {
    const { root, prompts } = await openBox();
    await write(textareaOf(root), "**送る**");
    await press(tab(root, "md"));
    const run = instanceOf(
      root.querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "送る",
    );
    await act(async () => {
      run.click();
      await drained();
    });
    expect(prompts).toEqual(["**送る**"]);
    expect(root.querySelector(".session-input-panel")).toBeNull();
    await openFab(root);
    expect(tab(root, "source").getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector(".compose-preview")).toBeNull();
  });

  test("closed in md, the box opened again shows source with the text", async () => {
    const { root } = await openBox();
    await write(textareaOf(root), "書きかけ");
    await press(tab(root, "md"));
    const close = instanceOf(
      root.querySelector(".composer-panel-close"),
      HTMLButtonElement,
      "閉じる",
    );
    await press(close);
    await openFab(root);
    expect(tab(root, "source").getAttribute("aria-selected")).toBe("true");
    expect(root.querySelector(".compose-preview")).toBeNull();
    expect(textareaOf(root).value).toBe("書きかけ");
  });
});

function TimelineOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent: null,
    active: true,
    visible: true,
  });
}

/** The session's screen as far as a comment goes: what it holds of the
 * session's comments, its Timeline and its input. */
function Screen() {
  const host = useSessionCommentsState(undefined, undefined, true);
  return h(
    SessionCommentsContext.Provider,
    { value: host },
    h(TimelineOf, {}),
    h(SessionInputComposer, { sid: SID }),
  );
}

describe("the comment tab's md | source", () => {
  /** The Timeline of one exchange with the input open on its comment tab,
   * writing on its answer (its 返信). comment_add answers `added` (refused
   * when false). */
  async function openTab(added = true): Promise<{ root: HTMLElement; adds: string[] }> {
    const store = timelineStore();
    store.dispatch({
      type: "comments/loaded",
      readMarks: [],
      sid: SID,
      comments: [],
      threads: [],
      drafts: [],
    });
    const ws = new FakeTranscriptWs(store);
    const adds: string[] = [];
    const handle: WsHandle = {
      ...ws.handle,
      commentAdd: (_sid, input) => {
        adds.push(input.body);
        const kept: UserComment = {
          kind: "comment",
          author: "user",
          cid: "c0001",
          session_id: SID,
          anchor: { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
          body: input.body,
          written: { at: "2030-01-01T00:00:00.000Z" },
          updated_at: "2030-01-01T00:00:00.000Z",
          btw: false,
          status: "draft",
        };
        const reply: CommentAddResponse | ErrorResponse = added
          ? { ok: true, comment: kept }
          : { ok: false, error: { code: "session_not_found", msg: "no session" } };
        return Promise.resolve(reply);
      },
      queueSend: (_sid, items) =>
        Promise.resolve({
          ok: true as const,
          results: items.map((item) =>
            item.kind === "comment"
              ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
              : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
          ),
        }),
    };
    const root = await mounted.mount(store, handle, h(Screen, {}));
    await ws.lastRead().answer(page([...exchange(1)]));
    const reply = instanceOf(
      root.querySelector(".tl-bubble-assistant .tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    await act(() => reply.click());
    return { root, adds };
  }

  function panelOf(root: HTMLElement): HTMLElement {
    return instanceOf(root.querySelector(".session-input-panel"), HTMLElement, "the panel");
  }

  function inputOf(root: HTMLElement): HTMLTextAreaElement {
    return instanceOf(
      panelOf(root).querySelector('textarea[aria-label="コメントの本文"]'),
      HTMLTextAreaElement,
      "the comment's text",
    );
  }

  test("the tabs stand after 📎 and 📋 at the left of the tab's row", async () => {
    const { root } = await openTab();
    const row = instanceOf(
      panelOf(root).querySelector(".session-input-actions"),
      HTMLElement,
      "the row",
    );
    expect(row.children[0]?.classList.contains("composer-attach-buttons")).toBe(true);
    expect(row.children[1]?.classList.contains("compose-paste")).toBe(true);
    expect(row.children[2]?.getAttribute("role")).toBe("tablist");
    expect(tab(row, "source").getAttribute("aria-selected")).toBe("true");
  });

  test("md draws the text; source gives back the same textarea, its text and selection", async () => {
    const { root } = await openTab();
    const input = inputOf(root);
    await write(input, BODY);
    input.setSelectionRange(3, 5);

    await press(tab(panelOf(root), "md"));
    const preview = instanceOf(
      panelOf(root).querySelector(".compose-preview"),
      HTMLElement,
      "the preview",
    );
    expect(preview.querySelector("strong")?.textContent).toBe("太字");
    expect(input.parentElement?.getAttribute("data-compose-view")).toBe("md");

    await press(tab(panelOf(root), "source"));
    expect(panelOf(root).querySelector(".compose-preview")).toBeNull();
    expect(inputOf(root)).toBe(input);
    expect(input.value).toBe(BODY);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
    expect(document.activeElement).toBe(input);
  });

  test("sent from md and refused, the tab stays on source with the text", async () => {
    const { root, adds } = await openTab(false);
    await write(inputOf(root), "**コメント**");
    await press(tab(panelOf(root), "md"));
    const run = instanceOf(
      panelOf(root).querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "送る",
    );
    await act(async () => {
      run.click();
      await drained();
    });
    expect(adds).toEqual(["**コメント**"]);
    expect(panelOf(root).querySelector(".compose-preview")).toBeNull();
    expect(tab(panelOf(root), "source").getAttribute("aria-selected")).toBe("true");
    expect(inputOf(root).value).toBe("**コメント**");
  });

  test("sent from md and kept, the panel closes", async () => {
    const { root, adds } = await openTab();
    await write(inputOf(root), "**コメント**");
    await press(tab(panelOf(root), "md"));
    const run = instanceOf(
      panelOf(root).querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "送る",
    );
    await act(async () => {
      run.click();
      await drained();
    });
    expect(adds).toEqual(["**コメント**"]);
    expect(root.querySelector(".session-input-panel")).toBeNull();
  });
});

// The preview shows what the bubble will show once sent (DR-0010 §6, §15): the
// same markdown for the same text, single line breaks kept as written.
describe("the preview and the user's bubble", () => {
  const unavailable: ErrorResponse = { ok: false, error: { code: "unavailable", msg: "test" } };
  test("draw the same markdown for the same text", async () => {
    const text = "## 見出し\n\n- 項目 **太字**\n1 行目\n2 行目\n\n```\na  *b*\n```";
    const preview = document.createElement("div");
    const bubble = document.createElement("div");
    document.body.append(preview, bubble);
    try {
      await act(() => {
        render(h(ComposePreview, { text }), preview);
        render(
          h(SegmentView, {
            segment: { kind: "text", role: "user", text },
            translationAvailability: {
              host: false,
              browser: false,
              hostRequest: async () => unavailable,
            },
            ts: null,
            foldGroupOpen: false,
            searchKey: "0-0",
            searchCtx: undefined,
            userView: { tab: "original", source: false },
          }),
          bubble,
        );
      });
      const drawn = (root: HTMLElement) => root.querySelector(".md")?.outerHTML;
      expect(drawn(preview)).toBeDefined();
      expect(drawn(preview)).toBe(drawn(bubble));
      expect(preview.querySelector("h2")).not.toBeNull();
      expect(preview.querySelector("p:last-of-type")?.textContent).toContain("1 行目\n2 行目");
    } finally {
      await act(() => {
        render(null, preview);
        render(null, bubble);
      });
      preview.remove();
      bubble.remove();
    }
  });
});
