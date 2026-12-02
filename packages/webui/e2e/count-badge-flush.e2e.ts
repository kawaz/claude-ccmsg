// CountBadge's counter in a real browser (DR-0050 §3, kawaz 2026-12-02「右下
// 内側とずっと言ってるよね。何で謎の margin とんの？」): its right and bottom
// edges are the right and bottom edges of the emoji's drawn picture, in the
// Timeline toolbar and in a Sessions row, for 🔔 🔐 ⭐ with a 1-digit and a
// 2-digit count, and the counter changes neither the badge's box nor where
// anything around it sits.
//
// The picture is what the browser draws, which happy-dom does not: it is
// measured off a screenshot (device pixels) with everything but the emoji
// hidden, as the pixels that differ from the page's ground
// (docs/findings/2026-12-02-count-badge-counter-flush.md). The counts are put
// into the daemon's lines on their way to the page (the unread says, the
// requests for permission, the bookmarks), for sessions put into the list the
// same way; nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, Page } from "playwright";
import {
  COUNTS,
  KINDS,
  measureFlush,
  rowBox,
  toolbarBox,
  withFixture,
  type Flush,
} from "./count-badge-measure.ts";
import {
  BROWSERS,
  E2E_TIMEOUT_MS,
  routeDaemonLines,
  skipsEngine,
  startWebui,
  type Webui,
} from "./harness.ts";

/** How far the counter's edge may be from the picture's: the screenshot is
 * read in device pixels (half a CSS px here), and the counter's edge is
 * where layout puts it. */
const FLUSH_PX = 0.5;
const SETTLE_MS = 10_000;

let webui: Webui;
beforeAll(async () => {
  webui = await startWebui();
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await webui.stop();
});

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`${engine.name()}: CountBadge's counter`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 2,
        colorScheme: "dark",
      });
      await routeDaemonLines(page, withFixture);
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    for (const { sid, ...counts } of COUNTS) {
      test(
        `sits on the picture's right and bottom edges, in the toolbar and the row (${sid.slice(-1)})`,
        async () => {
          await page.goto(`${webui.url}s/${sid}/timeline/head`);
          const flushes: [string, Flush][] = [];
          for (const kind of KINDS) {
            const box = toolbarBox(kind);
            await page
              .locator(`${box} > .count-badge-counter`)
              .getByText(String(counts[kind]), { exact: true })
              .waitFor({ timeout: SETTLE_MS });
            flushes.push([
              `toolbar ${kind} ${String(counts[kind])}`,
              await measureFlush(page, box),
            ]);
          }
          for (const kind of ["say", "permit"] as const) {
            const box = rowBox(sid, kind);
            await page.locator(`${box} > .count-badge-counter`).waitFor({ timeout: SETTLE_MS });
            flushes.push([`row ${kind} ${String(counts[kind])}`, await measureFlush(page, box)]);
          }
          for (const [where, flush] of flushes) {
            expect({ where, right: Math.abs(flush.right) <= FLUSH_PX }).toEqual({
              where,
              right: true,
            });
            expect({ where, bottom: Math.abs(flush.bottom) <= FLUSH_PX }).toEqual({
              where,
              bottom: true,
            });
            expect({ where, same: flush.sameWithoutCounter }).toEqual({ where, same: true });
          }
        },
        E2E_TIMEOUT_MS,
      );
    }
  });
}
