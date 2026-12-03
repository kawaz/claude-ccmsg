// Hiding a left pane (the Timeline's agent list, the Files tree) with a
// swipe to the left at a phone's width (390px) in a real browser (DR-0069,
// kawaz 2026-11-30): it moves as the sessions do (the browser's own sideways
// scroll, snapping), and only while the sessions are out of sight.
// - the viewer (the Timeline, the Files viewer) is the screen's width whether
//   the pane is shown or not, as the sessions' body is (kawaz 2026-12-03): with
//   the pane shown, the pane is at its ratio's width left of it and the
//   viewer's right runs off the screen; it keeps its width halfway through a
//   swipe, once the pane is hidden, and while the sessions are in sight
// - with the sessions out of sight, at rest nothing is scrolled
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
// - a pane hidden by a swipe comes back with the ☰ at rest beside the viewer,
//   nothing scrolled, every time it is shown, with the sessions in sight or out
//   of it: whether the pane is there is the store's alone, the panes' sideways
//   scroll keeps nothing of the swipe (kawaz 2026-12-03: the agent list only
//   narrowed the Timeline once it had been hidden by a swipe)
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
import { boxOf, cdpSwipe, scrollOf, type Point } from "./panes.ts";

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

/** The middle of the first element `selector` finds. */
async function middleOf(page: Page, selector: string): Promise<Point> {
  const box = await page.locator(selector).first().boundingBox();
  expect(box).not.toBeNull();
  return { x: (box?.x ?? 0) + (box?.width ?? 0) / 2, y: (box?.y ?? 0) + (box?.height ?? 0) / 2 };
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

    /** Whether the element `selector` finds can be scrolled sideways: a
     * scroll put on it by script moves it (and is put back). An element that
     * clips its overflow has a scroll width past its own but does not move. */
    function scrollsSideways(page: Page, selector: string): Promise<boolean> {
      return page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (el === null) return false;
        const before = el.scrollLeft;
        el.scrollLeft = before + 1;
        const moved = el.scrollLeft !== before;
        el.scrollLeft = before;
        return moved;
      }, selector);
    }

    /** The viewer's width: the screen's, with the pane shown or not. */
    async function expectViewerScreenWide(page: Page): Promise<void> {
      const viewer = await boxOf(page, VIEWER);
      expect((viewer?.right ?? 0) - (viewer?.left ?? 0)).toBeCloseTo(390, 0);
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
          // The default ratio, 0.28 of 390px, then the splitter (4px), then
          // the viewer at the screen's width, its right off the screen.
          expect(pane?.left).toBeCloseTo(0, 0);
          expect(pane?.right).toBeCloseTo(390 * 0.28, 0);
          expect(viewer?.left).toBeCloseTo(390 * 0.28 + 4, 0);
          expect(viewer?.right).toBeCloseTo(390 * 0.28 + 4 + 390, 0);
          const panes = await scrollOf(page, PANES);
          expect(panes.left).toBe(0);
          // The viewer's left edge can be brought to the screen's.
          expect(panes.max).toBeCloseTo(390 * 0.28 + 4, 0);
        });
      },
      E2E_TIMEOUT_MS,
    );

    /** The pane `selector` finds shown at rest: at the screen's left edge, the
     * viewer beside it at the screen's width, the panes not scrolled. */
    async function expectPaneAtRest(page: Page, selector: string): Promise<void> {
      await page.locator(selector).waitFor();
      const pane = await boxOf(page, selector);
      const viewer = await boxOf(page, VIEWER);
      expect(pane?.left).toBeCloseTo(0, 0);
      expect(pane?.right).toBeGreaterThan(40);
      expect(viewer?.left).toBeCloseTo((pane?.right ?? 0) + 4, 0);
      await expectViewerScreenWide(page);
      expect((await scrollOf(page, PANES)).left).toBe(0);
    }

    /** The sessions brought into sight, or out of it, as #layout's sideways
     * scroll stops (by script: see the tests below on Chromium's touch). */
    async function sessionsInSight(page: Page, inSight: boolean): Promise<void> {
      await page.evaluate(
        ([sel, toStart]) => {
          const layout = document.querySelector(sel);
          if (layout !== null) layout.scrollLeft = toStart ? 0 : layout.scrollWidth;
        },
        [LAYOUT, inSight] as const,
      );
      await page
        .locator(inSight ? `${LAYOUT}:not([data-sidebar-away])` : `${LAYOUT}[data-sidebar-away]`)
        .waitFor({ state: "attached" });
    }

    for (const [name, tab, selector] of [
      ["agent list", "timeline/head", AGENT_LIST],
      ["Files tree", "files", FILES_TREE],
    ] as const) {
      test(
        `the viewer keeps the screen's width all through hiding the ${name} by a swipe`,
        async () => {
          await withPhone(async (page, context) => {
            await page.goto(`${webui.url}s/${SID}/${tab}`);
            await page.locator(selector).waitFor({ timeout: SETTLE_MS });
            await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
            await expectViewerScreenWide(page);
            // Every scroll of the panes on the way, where it was and the
            // viewer's width there.
            const watch = await page.evaluateHandle(
              ([panesSel, viewerSel]) => {
                const panes = document.querySelector(panesSel);
                const seen: { left: number; width: number }[] = [];
                panes?.addEventListener("scroll", () => {
                  const viewer = document.querySelector(viewerSel);
                  seen.push({
                    left: panes.scrollLeft,
                    width: viewer?.getBoundingClientRect().width ?? -1,
                  });
                });
                return { seen };
              },
              [PANES, VIEWER] as const,
            );
            const max = (await scrollOf(page, PANES)).max;
            if (engine.name() === "chromium") {
              const swipe = await cdpSwipe(context, page);
              const from = await middleOf(page, `${selector} .pane-hide`);
              await swipe(from, { x: from.x - 120, y: from.y + 6 });
            } else {
              await page.evaluate((sel) => {
                const panes = document.querySelector(sel);
                panes?.scrollTo({ left: panes.scrollWidth, behavior: "smooth" });
              }, PANES);
            }
            await page.locator(selector).waitFor({ state: "hidden" });
            const seen = await watch.evaluate((w) => w.seen);
            // Seen halfway, between the pane's snap point and the viewer's.
            expect(seen.some((s) => s.left > 1 && s.left < max - 1)).toBe(true);
            for (const s of seen) expect(s.width).toBeCloseTo(390, 0);
            await expectViewerAlone(page);
            await expectViewerScreenWide(page);
          });
        },
        E2E_TIMEOUT_MS,
      );
    }

    for (const [name, tab, selector, toggle, storageKey] of [
      ["agent list", "timeline/head", AGENT_LIST, "agent list", "ccmsg.timelineTreeOpen"],
      ["Files tree", "files", FILES_TREE, "file tree", "ccmsg.filesTreeOpen"],
    ] as const) {
      test(
        `the ${name} hidden by a swipe comes back with the ☰ at rest beside the viewer, each time, with the sessions in sight or out of it`,
        async () => {
          await withPhone(async (page, context) => {
            await page.goto(`${webui.url}s/${SID}/${tab}`);
            await page.locator(selector).waitFor({ timeout: SETTLE_MS });
            await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
            await expectPaneAtRest(page, selector);
            if (engine.name() === "chromium") {
              const swipe = await cdpSwipe(context, page);
              const from = await middleOf(page, `${selector} .pane-hide`);
              await swipe(from, { x: from.x - 120, y: from.y + 6 });
            } else {
              await page.evaluate((sel) => {
                const panes = document.querySelector(sel);
                panes?.scrollTo({ left: panes.scrollWidth });
              }, PANES);
            }
            await page.locator(selector).waitFor({ state: "hidden" });
            await expectViewerAlone(page);

            const button = page.getByRole("button", { name: toggle, exact: true });
            for (let i = 0; i < 3; i++) {
              await button.click();
              await expectPaneAtRest(page, selector);
              expect(await page.evaluate((key) => sessionStorage.getItem(key), storageKey)).toBe(
                "1",
              );
              await button.click();
              await page.locator(selector).waitFor({ state: "hidden" });
              await expectViewerAlone(page);
            }

            // Shown with the sessions in sight, it is at rest once they are out
            // of it, and again after they come and go.
            await sessionsInSight(page, true);
            await button.click();
            await page.locator(selector).waitFor();
            expect(await page.locator(`${LAYOUT}[data-sidebar-away]`).count()).toBe(0);
            for (let i = 0; i < 2; i++) {
              await sessionsInSight(page, false);
              await expectPaneAtRest(page, selector);
              await sessionsInSight(page, true);
              expect(await page.locator(selector).isVisible()).toBe(true);
            }
            // Hidden with the sessions in sight, it stays hidden once they are
            // out of it.
            await button.click();
            await page.locator(selector).waitFor({ state: "hidden" });
            expect(await page.locator(`${LAYOUT}[data-sidebar-away]`).count()).toBe(0);
            await sessionsInSight(page, false);
            expect(await page.locator(selector).isVisible()).toBe(false);
            await expectViewerAlone(page);
          });
        },
        E2E_TIMEOUT_MS,
      );
    }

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
          expect(await scrollsSideways(page, PANES)).toBe(false);
          // The session's view is pushed right by the sessions at the screen's
          // width, and the viewer in it keeps the screen's width.
          const panes = await boxOf(page, PANES);
          const sidebar = await boxOf(page, "#sidebar");
          expect(panes?.left).toBeGreaterThanOrEqual(sidebar?.right ?? Infinity);
          expect((panes?.right ?? 0) - (panes?.left ?? 0)).toBeCloseTo(390, 0);
          await expectViewerScreenWide(page);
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
          await expectViewerScreenWide(page);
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
