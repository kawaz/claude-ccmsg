// The input box's textarea keeps the person's focus and caret across the
// box's own controls (DR-0062 §3, §15, kawaz 2026-11-24), mounted with the
// parts the FAB's box and the comment form share.
// 保証内容:
//   - textarea にフォーカスがある間、btw・後で・送る の 3 分割ボタンの区画 (選択・実行とも)・
//     添付の ×・📎 の押下開始時は既定動作を止め (フォーカスとキャレットを動かさない)、押下した操作
//     (click) はそのまま実行される
//   - textarea にフォーカスが無い場合 (ボタンにフォーカスして押下した等) は止めない (フォーカスを
//     textarea に移さない)
//   - 添付の × の後も、textarea のキャレットは本文の同じ位置 (削除した [FILE<N>] の分だけ前) に留まる
//   - ファイル選択が閉じた場合 (選択時もキャンセル時も)、開く前に textarea にフォーカスがあったなら
//     textarea にフォーカスと元のキャレット範囲が戻る。選択したファイルはその戻ったキャレット位置に
//     挿入される (onFiles が呼ばれる時点で既に戻っている)。開く前にフォーカスが無かったなら戻さない
//   - 3 分割ボタンのキーボード操作は roving tabindex (kawaz 2026-11-30): Tab が止まるのは選択中の
//     区画のみ (tabIndex 0、他は -1)。← / → は隣の区画を選択し (端ではそこに留まり、反対の端へは循環しない)、
//     フォーカスもそこへ移し、実行しない。Enter / Space はボタンの既定動作のまま (押下と同じく、
//     選択中の区画を実行する)。「送る」のみの場合は 1 つのボタンで、← / → は何もしない
import { afterEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import {
  AttachFileButton,
  ComposerAttachments,
} from "../src/client/components/ComposerAttachments.tsx";
import { ComposeTextareaContext } from "../src/client/components/compose-focus.ts";
import { SendSplitButton, type SendMode } from "../src/client/components/SendSplitButton.tsx";
import {
  useAttachmentBox,
  useAttachmentInput,
} from "../src/client/components/useAttachmentInput.ts";
import type { ComposerAttachment } from "../src/client/components/composer-attachments.ts";
import { useRef, useState } from "preact/hooks";
import { withDom } from "./dom.ts";
import { instanceOf } from "./helpers.ts";

withDom();

const roots: HTMLElement[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(() => render(null, root));
    root.remove();
  }
});

const FILE1: ComposerAttachment = {
  n: 1,
  name: "a.txt",
  status: "done",
  progress: 100,
  path: "/tmp/a.txt",
};

interface Seen {
  modes: SendMode[];
  runs: SendMode[];
  files: Array<{ names: string[]; active: boolean; caret: number }>;
}

/** An input box as the FAB's and the comment form are: its textarea, the
 * chips, the 📎 and the split button, under the textarea's context. */
function Box({
  seen,
  onFiles,
  offered = true,
  runnable = true,
}: {
  seen: Seen;
  onFiles?: (files: readonly File[]) => void;
  offered?: boolean;
  runnable?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const box = useAttachmentBox(() => ({ text: "ab[FILE1]cdef", attachments: [FILE1] }));
  const attach = useAttachmentInput({
    textareaRef,
    content: box.content,
    edit: box.edit,
    locked: () => false,
    text: box.text,
  });
  const [mode, setMode] = useState<SendMode>("now");
  return h(
    ComposeTextareaContext.Provider,
    { value: textareaRef },
    h("textarea", {
      ref: textareaRef,
      value: box.text,
      onInput: (event: Event) => {
        const target = event.currentTarget;
        if (target instanceof HTMLTextAreaElement) {
          box.edit({ text: target.value, attachments: box.content.current.attachments });
        }
      },
    }),
    h(ComposerAttachments, { attachments: box.attachments, onRemove: attach.removeAttachment }),
    h(AttachFileButton, {
      onFiles:
        onFiles ??
        ((files: readonly File[]) => {
          const el = textareaRef.current;
          seen.files.push({
            names: files.map((file) => file.name),
            active: el !== null && document.activeElement === el,
            caret: el?.selectionStart ?? -1,
          });
        }),
      disabled: false,
    }),
    h(SendSplitButton, {
      chosen: mode,
      offered,
      runnable,
      busy: false,
      onChoose: (next: SendMode) => {
        seen.modes.push(next);
        setMode(next);
      },
      onRun: () => {
        seen.runs.push(mode);
      },
    }),
  );
}

async function mount(
  offered: boolean | { runnable: boolean } = true,
): Promise<{ root: HTMLElement; seen: Seen; textarea: HTMLTextAreaElement }> {
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  const seen: Seen = { modes: [], runs: [], files: [] };
  const props =
    typeof offered === "boolean"
      ? { seen, offered }
      : { seen, offered: true, runnable: offered.runnable };
  await act(() => render(h(Box, props), root));
  return {
    root,
    seen,
    textarea: instanceOf(root.querySelector("textarea"), HTMLTextAreaElement, "the textarea"),
  };
}

function button(root: HTMLElement, selector: string): HTMLButtonElement {
  return instanceOf(root.querySelector(selector), HTMLButtonElement, selector);
}

/** A press of `el` by a pointer: its pointerdown (whether its default was
 * taken), then its click. */
async function press(el: HTMLElement): Promise<boolean> {
  const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
  el.dispatchEvent(down);
  await act(() => el.click());
  return down.defaultPrevented;
}

describe("the box's controls keep the textarea's focus", () => {
  test("in the textarea, a press of a side (choosing or running) / × / 📎 takes no default, and does what it does", async () => {
    const { root, seen, textarea } = await mount();
    textarea.focus();
    textarea.setSelectionRange(1, 1);
    expect(await press(button(root, ".send-split-later"))).toBe(true);
    expect(await press(button(root, ".send-split-btw"))).toBe(true);
    expect(seen.modes).toEqual(["later", "btw"]);
    expect(await press(button(root, ".send-split-btw"))).toBe(true);
    expect(seen.runs).toEqual(["btw"]);
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 1]);
    expect(await press(button(root, ".composer-attach-btn"))).toBe(true);
    expect(await press(button(root, ".composer-attachment-remove"))).toBe(true);
    expect(textarea.value).toBe("abcdef");
    expect(document.activeElement).toBe(textarea);
  });

  test("not in the textarea, a press takes its default (the focus is not brought to the textarea)", async () => {
    const { root } = await mount();
    const later = button(root, ".send-split-later");
    later.focus();
    expect(await press(later)).toBe(false);
    expect(document.activeElement).not.toBe(root.querySelector("textarea"));
  });

  test("a × leaves the caret where it was in the text, before the [FILE<N>] taken out", async () => {
    const { root, textarea } = await mount();
    textarea.focus();
    // After "ab[FILE1]c": 10.
    textarea.setSelectionRange(10, 10);
    await press(button(root, ".composer-attachment-remove"));
    expect(textarea.value).toBe("abcdef");
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 3]);
  });
});

describe("the file choice gives the textarea its focus and caret back", () => {
  function fileInput(root: HTMLElement): HTMLInputElement {
    return instanceOf(root.querySelector("input[type=file]"), HTMLInputElement, "the file input");
  }

  test("closed with a choice: back before the files go in, at the caret it had", async () => {
    const { root, seen, textarea } = await mount();
    textarea.focus();
    textarea.setSelectionRange(4, 6);
    await press(button(root, ".composer-attach-btn"));
    // The system's screen takes the focus.
    textarea.blur();
    const input = fileInput(root);
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["x"], "b.txt")],
    });
    await act(() => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(seen.files).toEqual([{ names: ["b.txt"], active: true, caret: 4 }]);
    expect(document.activeElement).toBe(textarea);
  });

  test("closed with none (cancel): back with the range it had", async () => {
    const { root, textarea } = await mount();
    textarea.focus();
    textarea.setSelectionRange(1, 3);
    await press(button(root, ".composer-attach-btn"));
    textarea.blur();
    await act(() => {
      fileInput(root).dispatchEvent(new Event("cancel"));
    });
    expect(document.activeElement).toBe(textarea);
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 3]);
  });

  test("opened from outside the textarea: nothing is given back", async () => {
    const { root, textarea } = await mount();
    const attachButton = button(root, ".composer-attach-btn");
    attachButton.focus();
    await press(attachButton);
    await act(() => {
      fileInput(root).dispatchEvent(new Event("cancel"));
    });
    expect(document.activeElement).not.toBe(textarea);
  });
});

describe("the split button from the keyboard (roving tabindex)", () => {
  const SIDES = [".send-split-btw", ".send-split-later", ".send-split-now"];

  function tabIndexes(root: HTMLElement): number[] {
    return SIDES.map((selector) => button(root, selector).tabIndex);
  }

  /** A keydown of `key` on what has the focus; whether its default was taken. */
  async function key(name: string): Promise<boolean> {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement)) throw new Error("nothing has the focus");
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    await act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  test("Tab stops at the chosen side alone", async () => {
    const { root } = await mount();
    expect(tabIndexes(root)).toEqual([-1, -1, 0]);
    await press(button(root, ".send-split-btw"));
    expect(tabIndexes(root)).toEqual([0, -1, -1]);
  });

  // At either end it stays, not going round to the other end (kawaz
  // 2026-12-01: going round chooses a side the person did not look for).
  test("← / → choose the side beside, staying at the ends, the focus with it, running nothing", async () => {
    const { root, seen } = await mount();
    button(root, ".send-split-now").focus();
    expect(await key("ArrowRight")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-now"));
    expect(await key("ArrowLeft")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-later"));
    expect(tabIndexes(root)).toEqual([-1, 0, -1]);
    expect(await key("ArrowLeft")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-btw"));
    expect(await key("ArrowLeft")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-btw"));
    expect(await key("ArrowRight")).toBe(true);
    expect(await key("ArrowRight")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-now"));
    expect(seen.modes).toEqual(["later", "btw", "later", "now"]);
    expect(seen.runs).toEqual([]);
  });

  // With no text to send, the chosen side cannot run but keeps the focus and
  // the Tab stop (kawaz 2026-12-01: 未入力の時に tab でフォーカスできない、
  // 左右の連続入力が 1 回分しか移動しない): ← / → go on from it.
  test("with nothing to send, the chosen side holds the focus and ← / → go on", async () => {
    const { root, seen } = await mount({ runnable: false });
    const now = button(root, ".send-split-now");
    expect(now.disabled).toBe(false);
    expect(now.getAttribute("aria-disabled")).toBe("true");
    expect(tabIndexes(root)).toEqual([-1, -1, 0]);
    now.focus();
    expect(await key("ArrowLeft")).toBe(true);
    expect(await key("ArrowLeft")).toBe(true);
    expect(document.activeElement).toBe(button(root, ".send-split-btw"));
    expect(seen.modes).toEqual(["later", "btw"]);
    await press(button(root, ".send-split-btw"));
    expect(seen.runs).toEqual([]);
  });

  test("Enter / Space are the button's own (its press runs the chosen side)", async () => {
    const { root, seen } = await mount();
    const later = button(root, ".send-split-later");
    later.focus();
    await key("ArrowRight");
    const now = button(root, ".send-split-now");
    expect(document.activeElement).toBe(now);
    expect(await key("Enter")).toBe(false);
    expect(await key(" ")).toBe(false);
    await act(() => now.click());
    expect(seen.runs).toEqual(["now"]);
  });

  test("送る alone: one Tab stop, and ← / → do nothing", async () => {
    const { root, seen } = await mount(false);
    const now = button(root, ".send-split-now");
    expect(root.querySelectorAll(".send-split > button").length).toBe(1);
    expect(now.tabIndex).toBe(0);
    now.focus();
    expect(await key("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(now);
    expect(seen.modes).toEqual([]);
  });
});
