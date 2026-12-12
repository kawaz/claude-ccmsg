// The FAB's panel closed by a click outside it (useFabPopup), mounted.
// 保証内容:
//   - 開いたパネルの外の click で閉じ、中の click では閉じない
//   - 文字を選び終えた click (選択範囲が残っていて、押した先がリンクやボタンでない) では
//     閉じない: 開いたパネルの comment のタブに、その引用を差し出すため (DR-0062 §3)。
//     選択範囲が残っていても、リンクやボタンを押した click では閉じる。選択には触れない
//   - このパネルを開く操作 (`aria-controls` がパネルの id を指す要素とその中) の click では
//     閉じない。別の id を指す要素の click では閉じる
//   - 閉じた時に onClose を呼ぶ
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import { useFabPopup, type FabPopup } from "../src/client/useFabPopup.ts";
import { defined } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { renderHook, type RenderedHook } from "./render-hook.ts";

withDom();

const PANEL_ID = "session-input-panel-s1";

let outside: HTMLElement;
let rendered: RenderedHook<null, FabPopup> | null = null;
let closes = 0;

beforeEach(() => {
  closes = 0;
  outside = document.createElement("div");
  outside.innerHTML = `
    <p id="text">起動手順を終えました。</p>
    <a id="link" href="#x">リンク</a>
    <button id="button" type="button">ボタン</button>
    <button id="opener" type="button" aria-controls="${PANEL_ID}"><span id="opener-inside">返信</span></button>
    <button id="other-opener" type="button" aria-controls="another-panel">別のパネル</button>`;
  document.body.append(outside);
});

afterEach(async () => {
  await rendered?.unmount();
  rendered = null;
  document.getSelection()?.removeAllRanges();
  outside.remove();
});

/** The click's listeners are put on the document a task after the panel
 * opens (not in the click that opened it): that task has run. */
const attached = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The panel, open, with its outside-click listeners on. */
async function openPanel(): Promise<RenderedHook<null, FabPopup>> {
  const hook = await renderHook(
    () =>
      useFabPopup(false, () => {
        closes += 1;
      }),
    null,
    {
      extra: (popup) =>
        popup.open
          ? h("div", { id: PANEL_ID, ref: popup.panelRef }, h("textarea", { id: "inside" }))
          : null,
    },
  );
  rendered = hook;
  await act(() => hook.current().openPanel());
  await act(attached);
  expect(hook.current().open).toBe(true);
  return hook;
}

const el = (id: string): HTMLElement => defined(document.getElementById(id), `#${id}`);

/** A press and its click on `target`, as a pointer makes them. */
async function click(target: HTMLElement): Promise<void> {
  await act(() => {
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

/** Chooses the first `length` characters of #text. */
function chooseText(length: number): Range {
  const text = el("text").firstChild;
  if (!(text instanceof Text)) throw new Error("expected the text");
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, length);
  const selection = defined(document.getSelection(), "the selection");
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

describe("a click outside the open panel", () => {
  test("closes it, and says so", async () => {
    const hook = await openPanel();
    await click(el("text"));
    expect(hook.current().open).toBe(false);
    expect(closes).toBe(1);
  });

  test("a click inside leaves it open", async () => {
    const hook = await openPanel();
    await click(el("inside"));
    expect(hook.current().open).toBe(true);
    expect(closes).toBe(0);
  });

  // 何を保証するか (DR-0062 §3): パネルを開いたまま本文の文字をドラッグで選ぶと、その終わりの
  // click はパネルの外だが、パネルは閉じない (comment のタブにその引用が差し出される)。
  test("a click that ends a choice of text leaves it open, and the choice as it is", async () => {
    const hook = await openPanel();
    const range = chooseText(4);
    await click(el("text"));
    expect(hook.current().open).toBe(true);
    expect(closes).toBe(0);
    const selection = defined(document.getSelection(), "the selection");
    expect(selection.getRangeAt(0)).toBe(range);
    expect(selection.toString()).toBe("起動手順");
  });

  test("with text still chosen, a click on a link or a button closes it", async () => {
    for (const id of ["link", "button"]) {
      const hook = await openPanel();
      chooseText(4);
      await click(el(id));
      expect(hook.current().open).toBe(false);
      await hook.unmount();
      rendered = null;
    }
  });

  test("a caret (nothing chosen) is no choice: the click closes it", async () => {
    const hook = await openPanel();
    chooseText(0);
    expect(document.getSelection()?.isCollapsed).toBe(true);
    await click(el("text"));
    expect(hook.current().open).toBe(false);
  });

  // 何を保証するか: 吹き出しの「返信」のようにこのパネルを開く操作は、パネルが開いている間に
  // 押しても外側の click として閉じない (頼まれた中身に切り替わって開いたまま)。
  test("a click on what opens this panel (its aria-controls names it), or inside it, leaves it open", async () => {
    const hook = await openPanel();
    await click(el("opener"));
    expect(hook.current().open).toBe(true);
    await click(el("opener-inside"));
    expect(hook.current().open).toBe(true);
    expect(closes).toBe(0);
  });

  test("a click on what opens another panel closes it", async () => {
    const hook = await openPanel();
    await click(el("other-opener"));
    expect(hook.current().open).toBe(false);
    expect(closes).toBe(1);
  });
});
