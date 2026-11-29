// Hiding a left pane (the Timeline's agent list, the Files tree) with a
// swipe to the left at a phone's width (390px) in a real browser (DR-0069,
// kawaz 2026-11-30): it moves as the sessions do (the browser's own sideways
// scroll, snapping), and only while the sessions are out of sight.
// - with the sessions out of sight, at rest the panes look as they do without
//   the scroll: the pane at its ratio's width, the viewer the rest, nothing
//   scrolled
// - with the sessions out of sight, a swipe to the left on the agent list, and
//   one started on the Timeline, scroll the viewer to the screen's left edge
//   and hide the pane as its hide button does; the sessions stay out of sight
// - a swipe to the left on a row of a tree that scrolls sideways scrolls the
//   tree first; once the tree is at its end, the next one hides the pane
// - with the sessions in sight, the panes do not scroll sideways (a swipe to
//   the left is #layout's, hiding the sessions), and a swipe to the left leaves
//   the pane
// - with the pane hidden, the panes do not scroll sideways (a swipe to the
//   right is #layout's, showing the sessions), and the pane stays hidden
//
// Chromium takes a finger's moves through CDP (Input.dispatchTouchEvent): the
// browser scrolls and snaps under the finger as on a phone. WebKit's driver
// has no touch input: there the panes are scrolled to the viewer by script, as
// a finger's scroll would end.
//
// The session is the test's own (a hello on the daemon's socket with a
// transcript under the daemon's HOME); nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ee0000-0000-4000-8000-0000000000c1";
const ANSWER = "答えの行";
const SETTLE_MS = 10_000;
/** A file whose row is far wider than the tree at 390px (108px): its section
 * scrolls sideways. */
const LONG_NAME = "a-file-whose-name-is-far-longer-than-the-tree-is-wide";

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

let dir: string;
let webui: Webui;
let session: TestClient;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-pane-swipe-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, "README.md"), "x\n");
  fs.writeFileSync(path.join(cwd, `${LONG_NAME}.md`), "x\n");
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const base = { parentUuid: null, isSidechain: false, sessionId: SID, cwd };
  fs.writeFileSync(
    transcript,
    row({
      ...base,
      uuid: "e2ee0000-0000-4000-8000-0000000000d1",
      timestamp: "2026-11-30T00:01:00.000Z",
      type: "user",
      message: { role: "user", content: "質問の行" },
    }) +
      row({
        ...base,
        uuid: "e2ee0000-0000-4000-8000-0000000000d2",
        timestamp: "2026-11-30T00:02:00.000Z",
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          role: "assistant",
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "text", text: ANSWER }],
        },
      }),
  );
  session = await sessionConn({ sock: webui.sock }, SID, {
    cwd,
    transcript_path: transcript,
    config_dir: configDir,
  });
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The visible session view's part, so a session view kept mounted behind
 * it is never measured. */
const IN_VIEW = ".session-tab-panel:not([hidden])";
const AGENT_LIST = `${IN_VIEW} .timeline-pane-tree`;
const FILES_TREE = `${IN_VIEW} .session-pane-tree`;

interface Point {
  x: number;
  y: number;
}

interface Box {
  left: number;
  right: number;
}

/** The first element `selector` finds: its box, or null when it has none. */
function boxOf(page: Page, selector: string): Promise<Box | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (el === null || el.getClientRects().length === 0) return null;
    const { left, right } = el.getBoundingClientRect();
    return { left, right };
  }, selector);
}

/** The middle of the first element `selector` finds. */
async function middleOf(page: Page, selector: string): Promise<Point> {
  const box = await page.locator(selector).first().boundingBox();
  expect(box).not.toBeNull();
  return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
}

/** An element's sideways scroll: where it is and its right end. */
function scrollOf(page: Page, selector: string): Promise<{ left: number; max: number }> {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return {
      left: el?.scrollLeft ?? -1,
      max: el === null ? -1 : el.scrollWidth - el.clientWidth,
    };
  }, selector);
}

/** Resolves at the next scrollend of what `selector` finds, watched from now
 * (the handle holds the promise unresolved until then). */
async function nextScrollEnd(page: Page, selector: string): Promise<() => Promise<void>> {
  const watch = await page
    .locator(selector)
    .first()
    .evaluateHandle((el) => ({
      ended: new Promise<void>((done) =>
        el.addEventListener("scrollend", () => done(), { once: true }),
      ),
    }));
  return () => watch.evaluate((w) => w.ended);
}

/** A finger put at `from` and moved straight to `to` in steps, then lifted. */
type Swipe = (from: Point, to: Point) => Promise<void>;

/** Chromium: through CDP, the browser's own touch input (it scrolls). */
async function cdpSwipe(context: BrowserContext, page: Page): Promise<Swipe> {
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

const LAYOUT = "#layout";
const PANES = `${IN_VIEW} .session-panes`;
const VIEWER = `${IN_VIEW} .session-pane-viewer`;

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`hiding a left pane at 390px in ${engine.name()}`, () => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await engine.launch();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    async function withPhone(body: (page: Page, context: BrowserContext) => Promise<void>) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: engine.name() === "chromium",
      });
      try {
        const page = await context.newPage();
        // The agent list starts hidden at a phone's width: the window is told
        // it was shown.
        await page.addInitScript(() => sessionStorage.setItem("ccmsg.timelineTreeOpen", "1"));
        await body(page, context);
      } finally {
        await context.close();
      }
    }

    /** Opened on the Timeline: the sessions are out of sight (the URL names
     * the session) and the agent list is shown. */
    async function openTimeline(page: Page): Promise<void> {
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      await page
        .locator(`${IN_VIEW} .tl-lines`)
        .getByText(ANSWER)
        .waitFor({ state: "attached", timeout: SETTLE_MS });
      await page.locator(AGENT_LIST).waitFor();
      await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
    }

    /** The sessions out of sight and the viewer the screen's whole width. */
    async function expectViewerAlone(page: Page): Promise<void> {
      const layout = await scrollOf(page, LAYOUT);
      expect(layout.left).toBeCloseTo(layout.max, 0);
      const viewer = await boxOf(page, VIEWER);
      expect(viewer?.left).toBeCloseTo(0, 0);
      expect(viewer?.right).toBeCloseTo(390, 0);
    }

    test(
      "with the sessions out of sight, at rest the pane is at its ratio's width beside the viewer, nothing scrolled",
      async () => {
        await withPhone(async (page) => {
          await openTimeline(page);
          const pane = await boxOf(page, AGENT_LIST);
          const viewer = await boxOf(page, VIEWER);
          // The default ratio, 0.28 of 390px, then the splitter (4px).
          expect(pane?.left).toBeCloseTo(0, 0);
          expect(pane?.right).toBeCloseTo(390 * 0.28, 0);
          expect(viewer?.left).toBeCloseTo(390 * 0.28 + 4, 0);
          expect(viewer?.right).toBeCloseTo(390, 0);
          const panes = await scrollOf(page, PANES);
          expect(panes.left).toBe(0);
          // The viewer's left edge can be brought to the screen's.
          expect(panes.max).toBeCloseTo(390 * 0.28 + 4, 0);
        });
      },
      E2E_TIMEOUT_MS,
    );

    if (engine.name() !== "chromium") {
      test(
        "with the sessions out of sight, the panes scrolled to the viewer hide the pane",
        async () => {
          await withPhone(async (page) => {
            await openTimeline(page);
            await page.evaluate((sel) => {
              const panes = document.querySelector(sel);
              panes?.scrollTo({ left: panes.scrollWidth });
            }, PANES);
            await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
            expect(
              await page.evaluate(() => sessionStorage.getItem("ccmsg.timelineTreeOpen")),
            ).toBe("0");
            await expectViewerAlone(page);
          });
        },
        E2E_TIMEOUT_MS,
      );
      return;
    }

    test(
      "with the sessions out of sight, a swipe to the left on the agent list hides it",
      async () => {
        await withPhone(async (page, context) => {
          await openTimeline(page);
          const swipe = await cdpSwipe(context, page);
          const from = await middleOf(page, `${AGENT_LIST} .pane-hide`);
          await swipe(from, { x: from.x - 120, y: from.y + 6 });
          await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
          expect(await page.evaluate(() => sessionStorage.getItem("ccmsg.timelineTreeOpen"))).toBe(
            "0",
          );
          await expectViewerAlone(page);
        });
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "with the sessions out of sight, a swipe to the left started on the Timeline hides the agent list",
      async () => {
        await withPhone(async (page, context) => {
          await openTimeline(page);
          const swipe = await cdpSwipe(context, page);
          const from = await middleOf(page, `${IN_VIEW} .tl-lines`);
          expect(
            await page.evaluate(
              ({ x, y }) =>
                document.elementFromPoint(x, y)?.closest(".session-pane-viewer") !== null,
              from,
            ),
          ).toBe(true);
          await swipe(from, { x: from.x - 120, y: from.y + 6 });
          await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
          await expectViewerAlone(page);
        });
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "a swipe to the left on a row of a tree that scrolls sideways scrolls the tree first, and the next one at its end hides the tree",
      async () => {
        await withPhone(async (page, context) => {
          await page.goto(`${webui.url}s/${SID}/files`);
          const folder = page.locator(`${FILES_TREE} .tree-workspace .tree-dir`).first();
          await folder.waitFor({ timeout: SETTLE_MS });
          await folder.click();
          const row = page.locator(`${FILES_TREE} .tree-row`).filter({ hasText: LONG_NAME });
          await row.waitFor({ timeout: SETTLE_MS });
          await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
          const swipe = await cdpSwipe(context, page);
          const box = await row.boundingBox();
          const from = { x: 30, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
          const SECTION = `${FILES_TREE} .tree-root`;
          const section = await scrollOf(page, SECTION);
          // The finger is on the row, in a section that scrolls sideways.
          expect(
            await page.evaluate(
              ({ x, y }) => document.elementFromPoint(x, y)?.closest(".tree-row") !== null,
              from,
            ),
          ).toBe(true);
          expect(section.left).toBe(0);
          expect(section.max).toBeGreaterThan(40);

          // Swipes as long as the section's scroll, one at a time: the section
          // scrolls until it is at its end, the panes not at all.
          for (let i = 0; i < 5; i++) {
            const now = await scrollOf(page, SECTION);
            if (now.left >= now.max - 1) break;
            const ended = await nextScrollEnd(page, SECTION);
            await swipe(from, { x: from.x - (now.max - now.left), y: from.y });
            await ended();
            expect((await scrollOf(page, PANES)).left).toBe(0);
            expect(await page.locator(FILES_TREE).isVisible()).toBe(true);
          }
          const atEnd = await scrollOf(page, SECTION);
          expect(atEnd.left).toBeCloseTo(atEnd.max, 0);

          await swipe(from, { x: from.x - 120, y: from.y });
          await page.locator(FILES_TREE).waitFor({ state: "hidden" });
          expect(await page.evaluate(() => sessionStorage.getItem("ccmsg.filesTreeOpen"))).toBe(
            "0",
          );
          await expectViewerAlone(page);
        });
      },
      E2E_TIMEOUT_MS,
    );

    // Chromium's touch input does not scroll #layout from inside it: the boxes
    // between (the session's view, the sidebar's lists) clip their overflow and
    // keep sideways scrolling to themselves (#layout * { overscroll-behavior-x:
    // contain }), and Chromium counts a clipping box in the scroll chain. A swipe
    // on the sidebar does not move #layout either. So these two look at what
    // decides it, the panes not scrolling sideways, with #layout put in place by
    // script.
    test(
      "with the sessions in sight, the panes do not scroll sideways and a swipe to the left leaves the agent list",
      async () => {
        await withPhone(async (page, context) => {
          await openTimeline(page);
          await page.evaluate((sel) => {
            const layout = document.querySelector(sel);
            if (layout !== null) layout.scrollLeft = 0;
          }, LAYOUT);
          await page.locator(`${LAYOUT}:not([data-sidebar-away])`).waitFor({ state: "attached" });
          expect((await scrollOf(page, PANES)).max).toBe(0);
          const swipe = await cdpSwipe(context, page);
          // The agent list peeks out right of the sessions.
          const from = { x: 350, y: 400 };
          expect(
            await page.evaluate(
              ({ x, y }) =>
                document.elementFromPoint(x, y)?.closest(".timeline-pane-tree") !== null,
              from,
            ),
          ).toBe(true);
          await swipe(from, { x: from.x - 300, y: from.y });
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
          expect(await page.locator(AGENT_LIST).isVisible()).toBe(true);
          expect(await page.evaluate(() => sessionStorage.getItem("ccmsg.timelineTreeOpen"))).toBe(
            "1",
          );
          // Brought out of sight, the pane is beside the viewer as at rest.
          await page.evaluate((sel) => {
            const layout = document.querySelector(sel);
            if (layout !== null) layout.scrollLeft = layout.scrollWidth;
          }, LAYOUT);
          await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
          expect((await scrollOf(page, PANES)).left).toBe(0);
          expect(await page.locator(AGENT_LIST).isVisible()).toBe(true);
        });
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "with the agent list hidden, the panes do not scroll sideways and a swipe to the right leaves the list hidden",
      async () => {
        await withPhone(async (page, context) => {
          await openTimeline(page);
          await page.locator(`${AGENT_LIST} .pane-hide-button`).click();
          await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
          expect((await scrollOf(page, PANES)).max).toBe(0);
          const swipe = await cdpSwipe(context, page);
          const from = await middleOf(page, `${IN_VIEW} .tl-lines`);
          await swipe({ x: 40, y: from.y }, { x: 340, y: from.y });
          await page.evaluate(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
          expect(await page.locator(AGENT_LIST).isVisible()).toBe(false);
          expect((await scrollOf(page, PANES)).max).toBe(0);
          expect(await page.evaluate(() => sessionStorage.getItem("ccmsg.timelineTreeOpen"))).toBe(
            "0",
          );
        });
      },
      E2E_TIMEOUT_MS,
    );
  });
}
