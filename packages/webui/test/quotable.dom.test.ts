// The mark of an element a comment's quote can be chosen in (DR-0062 §3,
// quotable.ts): what a comment on a quote in it is on is written on the
// element (`data-quote-*`) and read back off it.
// 保証内容:
//   - メッセージ (行の uuid と本文の冒頭)・コメント (cid)・ファイル (パスと表示) のどれも、
//     付けた属性から同じ値が読める (冒頭が空のメッセージも)
//   - 属性が無い・種類が分からない・その種類に要る値が欠けている要素からは null
import { afterEach, describe, expect, test } from "bun:test";
import {
  QUOTABLE_CLASS,
  QUOTABLE_SELECTOR,
  quotableAttributes,
  quotableOnOf,
  type QuotableOn,
} from "../src/client/quotable.ts";
import { withDom } from "./dom.ts";

withDom();

const made: Element[] = [];

afterEach(() => {
  for (const el of made.splice(0)) el.remove();
});

/** An element carrying `attributes`. */
function elementWith(attributes: Record<string, string>): Element {
  const el = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  document.body.append(el);
  made.push(el);
  return el;
}

describe("what a quotable element says a comment on a quote in it is on", () => {
  const cases: Array<[string, QuotableOn]> = [
    [
      "a Timeline message",
      {
        kind: "message",
        uuid: "e2ec0000-0000-4000-8000-000000000002",
        msg_start_with: "起動手順を終えました…",
      },
    ],
    ["a message whose text is empty", { kind: "message", uuid: "u-empty", msg_start_with: "" }],
    ["a comment or reply", { kind: "comment", cid: "c7k2p" }],
    ["a file's source", { kind: "file", path: "docs/QUESTIONS.md", view: "source" }],
    ["a file's preview", { kind: "file", path: "/abs/outside/cwd.md", view: "preview" }],
  ];
  for (const [name, on] of cases) {
    test(`${name}: written on the element and read back the same`, () => {
      expect(quotableOnOf(elementWith(quotableAttributes(on)))).toEqual(on);
    });
  }

  test("the attributes are the element's data-quote-* ones", () => {
    expect(quotableAttributes({ kind: "message", uuid: "u1", msg_start_with: "冒頭" })).toEqual({
      "data-quote-kind": "message",
      "data-quote-uuid": "u1",
      "data-quote-start": "冒頭",
    });
    expect(quotableAttributes({ kind: "comment", cid: "c1" })).toEqual({
      "data-quote-kind": "comment",
      "data-quote-cid": "c1",
    });
    expect(quotableAttributes({ kind: "file", path: "a.md", view: "preview" })).toEqual({
      "data-quote-kind": "file",
      "data-quote-path": "a.md",
      "data-quote-view": "preview",
    });
  });

  test("an element that does not say reads as none", () => {
    // No attribute at all.
    expect(quotableOnOf(elementWith({}))).toBeNull();
    // A kind that is none of the three.
    expect(quotableOnOf(elementWith({ "data-quote-kind": "timing" }))).toBeNull();
    // A kind without what it needs.
    expect(
      quotableOnOf(elementWith({ "data-quote-kind": "message", "data-quote-uuid": "u1" })),
    ).toBeNull();
    expect(
      quotableOnOf(
        elementWith({
          "data-quote-kind": "message",
          "data-quote-uuid": "",
          "data-quote-start": "x",
        }),
      ),
    ).toBeNull();
    expect(quotableOnOf(elementWith({ "data-quote-kind": "comment" }))).toBeNull();
    expect(
      quotableOnOf(elementWith({ "data-quote-kind": "comment", "data-quote-cid": "" })),
    ).toBeNull();
    expect(
      quotableOnOf(elementWith({ "data-quote-kind": "file", "data-quote-path": "a.md" })),
    ).toBeNull();
    expect(
      quotableOnOf(
        elementWith({
          "data-quote-kind": "file",
          "data-quote-path": "a.md",
          "data-quote-view": "edit",
        }),
      ),
    ).toBeNull();
  });

  test("the class is the selector's", () => {
    const el = elementWith({ class: QUOTABLE_CLASS });
    expect(el.matches(QUOTABLE_SELECTOR)).toBe(true);
  });
});
