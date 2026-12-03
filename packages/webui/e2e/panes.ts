// What the e2e tests of a session's left pane (the Timeline's agent list, the
// Files tree) at a phone's width share: where a box is on the screen, how far
// a box is scrolled sideways, and a finger's swipe in Chromium.
import type { BrowserContext, Page } from "playwright";

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  left: number;
  right: number;
}

/** The first element `selector` finds: its box, or null when it has none. */
export function boxOf(page: Page, selector: string): Promise<Box | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el === null || el.getClientRects().length === 0) return null;
    const { left, right } = el.getBoundingClientRect();
    return { left, right };
  }, selector);
}

/** An element's sideways scroll: where it is and its right end. */
export function scrollOf(page: Page, selector: string): Promise<{ left: number; max: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return {
      left: el?.scrollLeft ?? -1,
      max: el === null ? -1 : el.scrollWidth - el.clientWidth,
    };
  }, selector);
}

/** A finger put at `from` and moved straight to `to` in steps, then lifted. */
export type Swipe = (from: Point, to: Point) => Promise<void>;

/** Chromium: through CDP, the browser's own touch input (it scrolls). */
export async function cdpSwipe(context: BrowserContext, page: Page): Promise<Swipe> {
  const cdp = await context.newCDPSession(page);
  return async (from, to) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    for (let i = 1; i <= 8; i++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 },
        ],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
}
