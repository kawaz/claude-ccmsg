// The 🔔🔐⭐ counts drawn with kawaz's `<emoji-badge>` (DR-0050 §3): each
// badge's emoji is an `<emoji-badge>` as its demo has it, stopping at 99
// (`plus="none"`, kawaz 2026-12-02「99 で cap して良い。+99 とかもいらん」),
// as a flex item of its wrapper (`layout="block"`), named by the wrapper (no
// `label` of its own), with the demo's background in app.css. What the
// element shows is its `data-display` (the `::after`'s content) and
// `data-off` (faded out): the number from 1, 99 past 99, none at 0.
// How it is drawn (the counter on the box's corner, the box's size) is
// layout, which happy-dom does not do: that is e2e/emoji-badge.e2e.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { countBadgeText } from "../src/client/components/CountBadge.tsx";
import {
  NotificationBadges,
  NotificationCountBadges,
} from "../src/client/components/NotificationBadges.tsx";
import type { BadgeCounts } from "../src/client/notification-badges.ts";
import { shownText, withDom } from "./dom.ts";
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

function container(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  return root;
}

const toolbar = (counts: BadgeCounts) =>
  h(NotificationBadges, {
    class: "tl-toolbar-badges",
    kinds: ["say", "permit", "bookmark"],
    counts,
    selected: null,
    hrefOf: (kind) => `/s/x/timeline/head?filter=${kind}`,
  });

/** The `<emoji-badge>` of `kind`'s badge. */
function badgeOf(root: HTMLElement, kind: string): HTMLElement {
  return defined(
    root.querySelector<HTMLElement>(`.notif-badge-${kind} > emoji-badge`),
    `${kind}'s emoji-badge`,
  );
}

describe("<emoji-badge> in the badges", () => {
  test("each badge's link holds its emoji's <emoji-badge> alone, as a block that stops at 99, with no name of its own", async () => {
    const root = container();
    await act(() => render(toolbar({ say: 3, permit: 0, bookmark: 0 }), root));
    for (const kind of ["say", "permit", "bookmark"]) {
      const link = defined(root.querySelector(`.notif-badge-${kind}`), `${kind}'s link`);
      expect([...link.children].map((child) => child.localName)).toEqual(["emoji-badge"]);
      const badge = badgeOf(root, kind);
      expect([
        badge.getAttribute("layout"),
        badge.getAttribute("plus"),
        badge.getAttribute("label"),
        badge.getAttribute("role"),
        badge.getAttribute("aria-label"),
      ]).toEqual(["block", "none", null, null, null]);
    }
    expect(link(root, "say").getAttribute("aria-label")).not.toBeNull();
    expect(customElements.get("emoji-badge")).toBeDefined();
  });

  test("the number from 1, 99 past 99, and none at 0", async () => {
    const root = container();
    await act(() => render(toolbar({ say: 1, permit: 0, bookmark: 42 }), root));
    expect(["say", "permit", "bookmark"].map((kind) => shownText(badgeOf(root, kind)))).toEqual([
      "🔔1",
      "🔐",
      "⭐42",
    ]);
    await act(() => render(toolbar({ say: 99, permit: 100, bookmark: 12345 }), root));
    expect(["say", "permit", "bookmark"].map((kind) => shownText(badgeOf(root, kind)))).toEqual([
      "🔔99",
      "🔐99",
      "⭐99",
    ]);
    expect(badgeOf(root, "permit").getAttribute("count")).toBe("100");
  });

  test("a count gone to 0 fades the number out, and one back from 0 shows it again", async () => {
    const root = container();
    await act(() => render(toolbar({ say: 5, permit: 0, bookmark: 0 }), root));
    const bell = badgeOf(root, "say");
    expect(bell.hasAttribute("data-off")).toBe(false);
    await act(() => render(toolbar({ say: 0, permit: 0, bookmark: 0 }), root));
    expect(bell.hasAttribute("data-off")).toBe(true);
    expect(shownText(bell)).toBe("🔔");
    await act(() => render(toolbar({ say: 7, permit: 0, bookmark: 0 }), root));
    expect([bell.hasAttribute("data-off"), shownText(bell)]).toEqual([false, "🔔7"]);
  });

  test("a folded heading's 🔔🔐 are the same <emoji-badge>s, named by the heading's badge", async () => {
    const root = container();
    await act(() =>
      render(
        h(NotificationCountBadges, {
          counts: { say: 2, permit: 150 },
          class: "session-tree-badges",
        }),
        root,
      ),
    );
    const bell = badgeOf(root, "say");
    const lock = badgeOf(root, "permit");
    expect([shownText(bell), shownText(lock)]).toEqual(["🔔2", "🔐99"]);
    for (const badge of [bell, lock]) {
      expect([
        badge.getAttribute("layout"),
        badge.getAttribute("plus"),
        badge.getAttribute("label"),
      ]).toEqual(["block", "none", null]);
    }
    expect(link(root, "permit").getAttribute("role")).toBe("img");
  });

  // 何を保証するか: 数の背景はデモの既定の色 (部品の既定の 0.57 でなく 0.588)
  // を、バッジを並べる所 (.notif-badges) で渡す。
  test("the badges take the demo's background for the number", async () => {
    const root = container();
    await act(() => render(toolbar({ say: 1, permit: 0, bookmark: 0 }), root));
    const group = defined(root.querySelector<HTMLElement>(".notif-badges"), "the badges");
    expect(getComputedStyle(group).getPropertyValue("--badge-bg").trim()).toBe(
      "oklch(0.588 0.21 27)",
    );
  });

  test("a count laid over something without <emoji-badge> says the same: none at 0, 99 past 99", async () => {
    // The module extends HTMLElement: imported once the DOM is there.
    const { badgeText } = await import("../src/client/emoji-badge.ts");
    expect([0, -1, 1, 99, 100, 12345].map((n) => countBadgeText(n))).toEqual([
      null,
      null,
      "1",
      "99",
      "99",
      "99",
    ]);
    expect([1, 99, 100, 12345].map((n) => badgeText(n, { plus: "none" }))).toEqual([
      "1",
      "99",
      "99",
      "99",
    ]);
  });
});

/** The wrapper (link or span) of `kind`'s badge. */
function link(root: HTMLElement, kind: string): HTMLElement {
  return defined(root.querySelector<HTMLElement>(`.notif-badge-${kind}`), `${kind}'s badge`);
}
