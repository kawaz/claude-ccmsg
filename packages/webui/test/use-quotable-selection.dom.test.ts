// What the page's selection chooses that a comment can be made on (DR-0062
// §3), watched by useQuotableSelection, mounted.
// 保証内容:
//   - 引用できる要素 (`.quotable`) 1 つの中の文字を選ぶと、その要素と選択の範囲の複製を返す。
//     選択が要素をはみ出す・要素の外・空白だけ・読まない部分 (`data-comment-skip`) だけ・
//     見る範囲 (`within`) の外なら null
//   - 選択の変化 (`selectionchange`) は、落ち着いてから (SELECTION_SETTLE_MS の間変わらなかったら)
//     1 回だけ読む。続けて変わる間は読まない
//   - 監視を始めた時に既にある選択は、その場で読む
//   - `on` が false の間は何も監視せず null。false にすると待ちも捨てる
//   - document に登録するのは `selectionchange` だけで、window には何も登録しない。イベントの
//     既定の動作を止めず、伝播も止めず、選択そのものを書き換えない
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "preact/test-utils";
import { useQuotableSelection } from "../src/client/useQuotableSelection.ts";
import { defined, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { renderHook, type RenderedHook } from "./render-hook.ts";
import { holdSelectionSettle, type SelectionSettle } from "./selection-settle.ts";

withDom();

let settle: SelectionSettle;
let page: HTMLElement;
let rendered: RenderedHook<{ on: boolean }, ReturnType<typeof useQuotableSelection>> | null = null;
const restores: Array<() => void> = [];

beforeEach(() => {
  settle = holdSelectionSettle();
  page = document.createElement("div");
  // A bubble with its head (not quotable), its text and a part of the text
  // that is not read; and a text of another bubble.
  page.innerHTML = `
    <div id="screen">
      <p id="head">応答の見出し</p>
      <div class="quotable" id="text" data-quote-kind="message" data-quote-uuid="u1" data-quote-start="起動手順">
        <p id="first">起動手順を終えました。</p>
        <p id="second">次は   状態ファイルを書き直す。</p>
        <nav data-comment-skip=""><span id="skipped">目次</span></nav>
      </div>
    </div>
    <div class="quotable" id="elsewhere" data-quote-kind="comment" data-quote-cid="c1"><p>別の画面の文</p></div>`;
  document.body.append(page);
});

afterEach(async () => {
  await rendered?.unmount();
  rendered = null;
  for (const restore of restores.splice(0)) restore();
  document.getSelection()?.removeAllRanges();
  page.remove();
  settle.restore();
});

const screen = (): Element => defined(document.getElementById("screen"), "the screen");

/** The text node of the element `id`. */
function textOf(id: string): Text {
  const node = document.getElementById(id)?.firstChild;
  if (!(node instanceof Text)) throw new Error(`expected the text of #${id}`);
  return node;
}

/** Selects from (`from`, `start`) to (`to`, `end`), without the page hearing
 * of it yet. */
function select(from: Text, start: number, to: Text, end: number): Range {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  const selection = defined(document.getSelection(), "the selection");
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

/** The page hears the selection changed. */
async function changed(): Promise<void> {
  await act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

/** The selection has stayed as it is long enough. */
async function settled(): Promise<void> {
  await act(() => settle.settle());
}

async function watch(on = true): Promise<NonNullable<typeof rendered>> {
  rendered = await renderHook(({ on }: { on: boolean }) => useQuotableSelection(on, screen), {
    on,
  });
  return rendered;
}

describe("what the selection chooses", () => {
  test("text inside one quotable element: the element, and a copy of the selection's range", async () => {
    const hook = await watch();
    expect(hook.current()).toBeNull();
    const range = select(textOf("first"), 0, textOf("first"), 4);
    await changed();
    await settled();
    const choice = defined(hook.current(), "the choice");
    expect(choice.quotable).toBe(defined(document.getElementById("text"), "the text"));
    expect(choice.range.toString()).toBe("起動手順");
    // A copy: the selection's own range is left to the selection.
    expect(choice.range).not.toBe(range);
  });

  test("across two blocks of the same element", async () => {
    const hook = await watch();
    select(textOf("first"), 4, textOf("second"), 2);
    await changed();
    await settled();
    expect(hook.current()?.quotable.id).toBe("text");
  });

  // 何を保証するか (DR-0062 §3): 選択が引用できる要素をはみ出していれば、その要素の中の分だけを
  // 引用にはしない。要素の外だけの選択も同じ。
  test("a selection that goes out of the element, or is outside any, chooses nothing", async () => {
    const hook = await watch();
    select(textOf("head"), 0, textOf("first"), 4);
    await changed();
    await settled();
    expect(document.getSelection()?.isCollapsed).toBe(false);
    expect(hook.current()).toBeNull();
    select(textOf("head"), 0, textOf("head"), 3);
    await changed();
    await settled();
    expect(hook.current()).toBeNull();
  });

  test("spaces alone, or what is not read alone, chooses nothing", async () => {
    const hook = await watch();
    const second = textOf("second");
    const gap = second.data.indexOf("   ");
    select(second, gap, second, gap + 3);
    await changed();
    await settled();
    expect(document.getSelection()?.toString()).toBe("   ");
    expect(hook.current()).toBeNull();
    select(textOf("skipped"), 0, textOf("skipped"), 2);
    await changed();
    await settled();
    expect(hook.current()).toBeNull();
  });

  test("a quotable element outside what is watched chooses nothing", async () => {
    const hook = await watch();
    const elsewhere = defined(document.querySelector("#elsewhere p")?.firstChild, "the text");
    if (!(elsewhere instanceof Text)) throw new Error("expected a text");
    select(elsewhere, 0, elsewhere, 2);
    await changed();
    await settled();
    expect(hook.current()).toBeNull();
  });

  test("no selection, or a caret, chooses nothing", async () => {
    const hook = await watch();
    select(textOf("first"), 0, textOf("first"), 4);
    await changed();
    await settled();
    expect(hook.current()).not.toBeNull();
    select(textOf("first"), 2, textOf("first"), 2);
    await changed();
    await settled();
    expect(hook.current()).toBeNull();
  });
});

describe("when the selection is read", () => {
  // 何を保証するか (DR-0062 §3): 選んでいる途中 (selectionchange が続く間) は読まず、落ち着いて
  // から 1 回だけ読む。
  test("a change is read once the selection has settled, not before", async () => {
    const hook = await watch();
    select(textOf("first"), 0, textOf("first"), 2);
    await changed();
    expect(hook.current()).toBeNull();
    expect(settle.pending()).toBe(1);
    await settled();
    expect(hook.current()?.range.toString()).toBe("起動");
  });

  test("changes in a row are read once, as the selection stands at the end", async () => {
    const hook = await watch();
    const before = hook.renders();
    for (const end of [1, 2, 3, 4]) {
      select(textOf("first"), 0, textOf("first"), end);
      await changed();
    }
    // Each change starts the wait again: one is held, and nothing was read.
    expect(settle.pending()).toBe(1);
    expect(hook.renders()).toBe(before);
    await settled();
    expect(hook.current()?.range.toString()).toBe("起動手順");
    expect(settle.pending()).toBe(0);
  });

  test("the selection already made when the watch starts is read at once", async () => {
    select(textOf("first"), 0, textOf("first"), 4);
    const hook = await watch();
    expect(settle.pending()).toBe(0);
    expect(hook.current()?.range.toString()).toBe("起動手順");
  });

  test("while off, nothing is watched and nothing is chosen; turned on, the selection is read", async () => {
    select(textOf("first"), 0, textOf("first"), 4);
    const hook = await watch(false);
    expect(hook.current()).toBeNull();
    await changed();
    expect(settle.pending()).toBe(0);
    await hook.rerender({ on: true });
    expect(hook.current()?.range.toString()).toBe("起動手順");
    // Turned off with a wait held: the wait goes, and the choice with it.
    select(textOf("first"), 0, textOf("first"), 2);
    await changed();
    expect(settle.pending()).toBe(1);
    await hook.rerender({ on: false });
    expect(settle.pending()).toBe(0);
    expect(hook.current()).toBeNull();
  });
});

describe("what the watch does to the page", () => {
  /** The event types listened for on `target` from now on. */
  function listened(target: EventTarget): string[] {
    const types: string[] = [];
    const add = target.addEventListener.bind(target);
    restores.push(
      stubProperty(target, "addEventListener", {
        configurable: true,
        writable: true,
        value: (...args: Parameters<EventTarget["addEventListener"]>) => {
          types.push(args[0]);
          add(...args);
        },
      }),
    );
    return types;
  }

  // 何を保証するか (DR-0062 §3): 選択の監視が document に置くのは selectionchange だけ
  // (pointerdown / pointerup / pointercancel / scroll は置かない)。
  test("it listens for selectionchange on the document, and for nothing else", async () => {
    const onDocument = listened(document);
    const onWindow = listened(window);
    await watch();
    select(textOf("first"), 0, textOf("first"), 4);
    await changed();
    await settled();
    expect(onDocument).toEqual(["selectionchange"]);
    expect(onWindow).toEqual([]);
  });

  test("it takes no default of the event, stops it nowhere, and leaves the selection as it is", async () => {
    await watch();
    const range = select(textOf("first"), 0, textOf("first"), 4);
    const event = new Event("selectionchange", { bubbles: true, cancelable: true });
    let stopped = false;
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      restores.push(
        stubProperty(event, name, {
          configurable: true,
          value: () => {
            stopped = true;
          },
        }),
      );
    }
    await act(() => {
      document.dispatchEvent(event);
    });
    await settled();
    expect(event.defaultPrevented).toBe(false);
    expect(stopped).toBe(false);
    const selection = defined(document.getSelection(), "the selection");
    expect(selection.rangeCount).toBe(1);
    expect(selection.getRangeAt(0)).toBe(range);
    expect(selection.toString()).toBe("起動手順");
  });
});
