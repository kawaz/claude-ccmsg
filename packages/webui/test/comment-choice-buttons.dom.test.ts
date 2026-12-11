// The 💬 by a choice (ChoiceButtons, DR-0062 §3), mounted alone.
// 保証内容:
//   - 💬 を出すかは今の選択で決まり、マウントの時点で既にある選択も読む (選択を残したまま Files と
//     Timeline のタブを行き来して戻った側に 💬 が出る)
import { afterEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChoiceButtons } from "../src/client/components/timeline/comment-quotes.tsx";
import { withDom } from "./dom.ts";

withDom();

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  document.getSelection()?.removeAllRanges();
});

/** A text that can be chosen, and its ChoiceButtons mounted in a root of
 * their own (unmounted by `unmount`, as a tab left does). */
function region(text: string): HTMLElement {
  const el = document.createElement("p");
  el.textContent = text;
  document.body.appendChild(el);
  cleanups.push(async () => {
    el.remove();
    await Promise.resolve();
  });
  return el;
}

async function mount(scope: HTMLElement): Promise<() => Promise<void>> {
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(() =>
    render(
      h(ChoiceButtons<{ range: Range }>, {
        formKey: null,
        read: () => {
          const selection = document.getSelection();
          if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
            return null;
          }
          const range = selection.getRangeAt(0);
          return scope.contains(range.commonAncestorContainer)
            ? { range: range.cloneRange() }
            : null;
        },
        place: () => ({ start: { left: 0, top: 0 }, end: { left: 0, top: 0 } }),
        press: () => "k",
      }),
      root,
    ),
  );
  const unmount = async () => {
    await act(() => render(null, root));
    root.remove();
  };
  cleanups.push(unmount);
  return unmount;
}

function choiceButtons(): Element[] {
  return [...document.querySelectorAll(".tl-comment-choice")];
}

describe("the 💬 by a choice made before they mount (DR-0062 §3)", () => {
  // 何を保証するか (DR-0062 §3): 選択を残したままタブを離れて戻ると (💬 が外れて付き直る)、
  // 選択の変化が無くても、付いた時に今の選択を読んで 💬 を 2 つ出す。
  test("mounted with a choice already made in their region: out at once, again after a tab away and back", async () => {
    const text = region("起動の順を決める。片付けの時機も決める。");
    const node = text.firstChild;
    if (node === null) throw new Error("no text");
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 4);
    document.getSelection()?.addRange(range);

    const unmount = await mount(text);
    expect(choiceButtons()).toHaveLength(2);
    await unmount();
    expect(choiceButtons()).toHaveLength(0);
    await mount(text);
    expect(choiceButtons()).toHaveLength(2);
  });

  test("mounted with no choice, or one outside their region: none", async () => {
    const text = region("起動の順を決める。");
    const other = region("ほかの段落");
    await mount(text);
    expect(choiceButtons()).toHaveLength(0);
    const node = other.firstChild;
    if (node === null) throw new Error("no text");
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 3);
    document.getSelection()?.addRange(range);
    await mount(text);
    expect(choiceButtons()).toHaveLength(0);
  });
});
