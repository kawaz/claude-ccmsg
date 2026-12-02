// CountBadge (DR-0050 §3), mounted: what it holds sits in its box with the
// counter inside that box, after the content (laid over its bottom right by
// CSS); no counter at 0, the number from 1, and 99 past 99 (§9 U14) with no
// `+`. The styles the counter's place depends on are
// pinned here from app.css, and how the drawn picture is found in a canvas's
// pixels (count-badge-place.ts). Where the counter lands against the emoji's
// drawn picture (its right and bottom edges on the picture's, in Chromium and
// WebKit) is drawing and layout, which happy-dom does not do: that is
// e2e/count-badge-flush.e2e.ts
// (docs/findings/2026-12-02-count-badge-counter-flush.md).
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { CountBadge, countBadgeText } from "../src/client/components/CountBadge.tsx";
import { inkBounds, INK_MIN_ALPHA } from "../src/client/count-badge-place.ts";
import { withDom } from "./dom.ts";
import { defined } from "./helpers.ts";

withDom();

let sheet: HTMLStyleElement | null = null;
beforeAll(async () => {
  sheet = document.createElement("style");
  sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
  document.head.append(sheet);
});
afterAll(() => {
  sheet?.remove();
  sheet = null;
});

let roots: HTMLElement[] = [];
afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
});

/** A property of app.css's rule for `selector`, as written. */
function rule(selector: string, name: string): string | undefined {
  return [...(sheet?.sheet?.cssRules ?? [])]
    .find((r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText === selector)
    ?.style.getPropertyValue(name);
}

async function mount(count: number): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  await act(() => render(h(CountBadge, { count, children: "🔔" }), root));
  return root;
}

describe("CountBadge", () => {
  test("the counter is inside the content's box, after the content", async () => {
    const root = await mount(3);
    const box = root.firstElementChild;
    expect(box?.className).toBe("count-badge");
    expect([...(box?.childNodes ?? [])].map((node) => node.textContent)).toEqual(["🔔", "3"]);
    expect(box?.lastElementChild?.className).toBe("count-badge-counter");
    expect(box?.lastElementChild?.getAttribute("aria-hidden")).toBe("true");
  });

  test("no counter at 0, the box holding the content alone", async () => {
    const root = await mount(0);
    expect(root.querySelector(".count-badge-counter")).toBeNull();
    expect(root.querySelector(".count-badge")?.textContent).toBe("🔔");
  });

  test("the counter is the number from 1, and 99 past 99", async () => {
    expect((await mount(1)).textContent).toBe("🔔1");
    expect((await mount(99)).textContent).toBe("🔔99");
    expect((await mount(100)).textContent).toBe("🔔99");
    expect((await mount(12345)).textContent).toBe("🔔99");
    expect(countBadgeText(0)).toBeNull();
    expect(countBadgeText(-1)).toBeNull();
  });

  // 何を保証するか: 箱は inline-block (幅は中身を文字で書いた時と同じ字の
  // 送り) で、カウンターは absolute なので箱の大きさにも周りの位置にも
  // 効かない。カウンターの右端と下端は、ページで測った絵の右端と下端の位置
  // (箱の右端・下端から内へ、CSS 変数 --count-badge-right / -bottom) に置く。
  // 測れない時 (2D canvas が無い。happy-dom がそう) は変数を渡さず、箱の
  // 右下の角に置く (DR-0050 §3、findings 2026-12-02)。
  test("the counter sits over the box by absolute position, at the place the page measured", async () => {
    const root = await mount(1);
    const box = defined(root.querySelector<HTMLElement>(".count-badge"), "the box");
    const counter = defined(root.querySelector<HTMLElement>(".count-badge-counter"), "the counter");
    expect(getComputedStyle(box).display).toBe("inline-block");
    expect(getComputedStyle(box).position).toBe("relative");
    expect(getComputedStyle(counter).position).toBe("absolute");
    expect([rule(".count-badge-counter", "right"), rule(".count-badge-counter", "bottom")]).toEqual(
      ["var(--count-badge-right, 0px)", "var(--count-badge-bottom, 0px)"],
    );
    expect(counter.style.getPropertyValue("--count-badge-right")).toBe("");
    expect(counter.style.getPropertyValue("--count-badge-bottom")).toBe("");
  });

  // 何を保証するか: 描かれた絵の範囲は、alpha が INK_MIN_ALPHA 以上の画素の
  // 外接矩形 (右と下は端の画素の次)。縁のかすかな画素 (それ未満) は絵に
  // 入れない。何も描かれていなければ無い。
  test("the drawn picture is the bounds of the pixels at least INK_MIN_ALPHA opaque", () => {
    const width = 6;
    const height = 5;
    const pixels = (drawn: [number, number, number][]): Uint8ClampedArray => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (const [x, y, alpha] of drawn) data[(y * width + x) * 4 + 3] = alpha;
      return data;
    };
    expect(
      inkBounds(
        pixels([
          [1, 1, 255],
          [3, 2, INK_MIN_ALPHA],
          [5, 4, INK_MIN_ALPHA - 1],
          [0, 3, 1],
        ]),
        width,
        height,
        INK_MIN_ALPHA,
      ),
    ).toEqual({ left: 1, top: 1, right: 4, bottom: 3 });
    expect(inkBounds(pixels([[2, 2, INK_MIN_ALPHA - 1]]), width, height, INK_MIN_ALPHA)).toBeNull();
  });

  // 何を保証するか: カウンターの字の大きさ (kawaz 2026-12-02、DR-0050 §3)。
  // 字は 0.9rem、行の高さ 1.15、最小の幅 1.15em (1 桁で正方形)、左右の余白
  // 0.2em。
  test("the counter's size is as DR-0050 §3 sets it", () => {
    // Read off the rule as written: happy-dom resolves `em` against 16px, not
    // the counter's own font size.
    expect(
      ["font-size", "line-height", "min-width", "padding"].map((name) => [
        name,
        rule(".count-badge-counter", name),
      ]),
    ).toEqual([
      ["font-size", "0.9rem"],
      ["line-height", "1.15"],
      ["min-width", "1.15em"],
      ["padding", "0px 0.2em"],
    ]);
  });
});
