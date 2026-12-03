// The Timeline's agent list after a subagent's Timeline and the way back to
// the session's (kawaz 2026-12-03: with the sessions hidden, once he went back
// from a subagent's Timeline to the session's, the ☰ only narrowed the
// Timeline and the list never came back) in a real browser, at a phone's width
// and a desktop's:
// - at 390px, with the sessions out of sight: the list open, a subagent's
//   Timeline opened from it, the list hidden there by a swipe to the left
//   (DR-0069), back to the session's Timeline by its link: each ☰ shows the
//   list at rest beside the Timeline (nothing scrolled, the Timeline the
//   screen's width, kawaz 2026-12-03) and hides it again, and it stays where it
//   is as the sessions come into sight and go
// - at 1200px, with the sessions hidden by the menu button: the list hidden
//   by the ☰ on a subagent's Timeline, back by the link: each ☰ shows the list
//   beside the Timeline and hides it, whether the sessions are hidden or shown
//
// Chromium hides the list with a finger's swipe through CDP; WebKit's driver
// has no touch input, so there the panes are scrolled to the Timeline by
// script, as a finger's scroll would end (pane-swipe.e2e.ts).
//
// The session is the test's own (a hello on the daemon's socket with a
// transcript under the daemon's HOME). Its agent tree, which the daemon reads
// from the subagents' files, is written into the session status on its way to
// the page (Playwright's WebSocket routing, as end-agents.e2e.ts). Nothing
// reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import { jsonText, parseWith, SessionStatusSnapshotSchema } from "@ccmsg/protocol";
import type { Browser, BrowserContext, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";
import { boxOf, cdpSwipe, scrollOf } from "./panes.ts";

const SID = "e2ee0000-0000-4000-8000-0000000000a1";
const AGENT_ID = "a0";
const ANSWER = "答えの行";
const SETTLE_MS = 10_000;

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

/** A line of the daemon's that carries the session's status (the
 * session_status(_subscribe) reply, the `ev:"session_status"` push). */
const StatusLineSchema = jsonText(
  v.looseObject({ ...SessionStatusSnapshotSchema.entries, sid: v.literal(SID) }),
);

/** Routes the page's WebSocket to the daemon, giving every status of the
 * session an agent tree of one subagent at work. Call before the page loads
 * the webui. */
async function routeAgentTree(page: Page): Promise<void> {
  const agentTree = {
    agents: [
      { agent_id: AGENT_ID, kind: "subagent", spawn_depth: 0, state: "active", children: [] },
    ],
    workflows: [],
  };
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) =>
      ws.send(
        typeof message === "string"
          ? message
              .split("\n")
              .map((line) => {
                const read = parseWith(StatusLineSchema, line);
                return read.ok ? JSON.stringify({ ...read.value, agent_tree: agentTree }) : line;
              })
              .join("\n")
          : message,
      ),
    );
  });
}

let dir: string;
let webui: Webui;
let session: TestClient;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-agent-list-return-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const base = { parentUuid: null, isSidechain: false, sessionId: SID, cwd };
  fs.writeFileSync(
    transcript,
    row({
      ...base,
      uuid: "e2ee0000-0000-4000-8000-0000000000b1",
      timestamp: "2026-12-03T00:01:00.000Z",
      type: "user",
      message: { role: "user", content: "質問の行" },
    }) +
      row({
        ...base,
        uuid: "e2ee0000-0000-4000-8000-0000000000b2",
        timestamp: "2026-12-03T00:02:00.000Z",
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

const IN_VIEW = ".session-tab-panel:not([hidden])";
const AGENT_LIST = `${IN_VIEW} .timeline-pane-tree`;
const PANES = `${IN_VIEW} .session-panes`;
const VIEWER = `${IN_VIEW} .session-pane-viewer`;
const LAYOUT = "#layout";
const SESSION_TL = `/s/${SID}/timeline`;
const AGENT_TL = `/s/${SID}/timeline/agent/sub/${AGENT_ID}`;

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(
    `the agent list after a subagent's Timeline in ${engine.name()}`,
    () => {
      let browser: Browser;
      beforeAll(async () => {
        browser = await engine.launch();
      }, E2E_TIMEOUT_MS);
      afterAll(async () => {
        await browser.close();
      });

      async function withWindow(
        width: number,
        body: (page: Page, context: BrowserContext) => Promise<void>,
      ): Promise<void> {
        const phone = width <= 720;
        const context = await browser.newContext({
          viewport: { width, height: 844 },
          hasTouch: phone,
          isMobile: phone && engine.name() === "chromium",
        });
        try {
          const page = await context.newPage();
          // The agent list starts hidden at a phone's width: the window is told
          // it was shown.
          await page.addInitScript(() => {
            if (sessionStorage.getItem("ccmsg.timelineTreeOpen") === null) {
              sessionStorage.setItem("ccmsg.timelineTreeOpen", "1");
            }
          });
          await routeAgentTree(page);
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page
            .locator(`${IN_VIEW} .tl-lines`)
            .getByText(ANSWER)
            .waitFor({ state: "attached", timeout: SETTLE_MS });
          await page.locator(AGENT_LIST).waitFor();
          await body(page, context);
        } finally {
          await context.close();
        }
      }

      /** Opens the subagent's Timeline from its row in the agent list. */
      async function openAgent(page: Page): Promise<void> {
        await page
          .locator(`${AGENT_LIST} .agent-tree-row:not(.agent-tree-row-current) .agent-tree-label`)
          .first()
          .click({ timeout: SETTLE_MS });
        await page.waitForURL((url) => url.pathname === AGENT_TL, { timeout: SETTLE_MS });
      }

      /** Back to the session's Timeline by the link at the top of the
       * subagent's. */
      async function backToSession(page: Page): Promise<void> {
        await page.locator(`${IN_VIEW} .tl-agent-header-back`).click();
        await page.waitForURL((url) => url.pathname.startsWith(SESSION_TL), {
          timeout: SETTLE_MS,
        });
        expect(new URL(page.url()).pathname.startsWith(`${SESSION_TL}/agent`)).toBe(false);
      }

      /** The agent list shown beside the Timeline: its left edge where the
       * session's view starts, the Timeline from its right, the panes not
       * scrolled sideways. On a wide window the Timeline ends at the window's
       * right edge; at a phone's width it is the session's view's width, its
       * right past the window's (DR-0025 §6). */
      async function expectListBeside(page: Page, width: number): Promise<void> {
        await page.locator(AGENT_LIST).waitFor();
        const view = await boxOf(page, ".session-view:not([hidden])");
        const list = await boxOf(page, AGENT_LIST);
        const viewer = await boxOf(page, VIEWER);
        expect(list?.left).toBeCloseTo(view?.left ?? -1, 0);
        expect(list?.right).toBeGreaterThan((list?.left ?? 0) + 40);
        expect(viewer?.left).toBeCloseTo((list?.right ?? 0) + 4, 0);
        if (width <= 720) {
          expect((viewer?.right ?? 0) - (viewer?.left ?? 0)).toBeCloseTo(
            (view?.right ?? 0) - (view?.left ?? 0),
            0,
          );
        } else {
          expect(viewer?.right).toBeCloseTo(Math.min(width, view?.right ?? -1), 0);
        }
        expect((await scrollOf(page, PANES)).left).toBe(0);
      }

      const toggle = (page: Page) => page.getByRole("button", { name: "agent list", exact: true });

      test(
        "at 390px, hidden by a swipe on a subagent's Timeline and back by the link, each ☰ brings the list back beside the Timeline",
        async () => {
          await withWindow(390, async (page, context) => {
            await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
            await openAgent(page);
            await expectListBeside(page, 390);
            if (engine.name() === "chromium") {
              const swipe = await cdpSwipe(context, page);
              const box = await page.locator(`${AGENT_LIST} .pane-hide`).boundingBox();
              if (box === null) throw new Error("the list's hide area is not drawn");
              const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
              await swipe(from, { x: from.x - 120, y: from.y + 6 });
            } else {
              await page.evaluate((sel) => {
                const panes = document.querySelector(sel);
                panes?.scrollTo({ left: panes.scrollWidth });
              }, PANES);
            }
            await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
            await backToSession(page);
            expect(await page.locator(AGENT_LIST).isVisible()).toBe(false);

            for (let i = 0; i < 3; i++) {
              await toggle(page).click();
              await expectListBeside(page, 390);
              await toggle(page).click();
              await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
            }

            // The sessions come into sight and go: the list shown in either
            // stays beside the Timeline.
            await toggle(page).click();
            await expectListBeside(page, 390);
            for (let i = 0; i < 2; i++) {
              await page.evaluate((sel) => {
                const layout = document.querySelector(sel);
                if (layout !== null) layout.scrollLeft = 0;
              }, LAYOUT);
              await page
                .locator(`${LAYOUT}:not([data-sidebar-away])`)
                .waitFor({ state: "attached" });
              expect(await page.locator(AGENT_LIST).isVisible()).toBe(true);
              await page.evaluate((sel) => {
                const layout = document.querySelector(sel);
                if (layout !== null) layout.scrollLeft = layout.scrollWidth;
              }, LAYOUT);
              await page.locator(`${LAYOUT}[data-sidebar-away]`).waitFor({ state: "attached" });
              await expectListBeside(page, 390);
            }
          });
        },
        E2E_TIMEOUT_MS,
      );

      test(
        "at 1200px, hidden by the ☰ on a subagent's Timeline and back by the link, each ☰ brings the list back, with the sessions hidden or shown",
        async () => {
          await withWindow(1200, async (page) => {
            const sessions = page.locator("#sidebar");
            await page.locator("#menu-toggle").click();
            await sessions.waitFor({ state: "hidden" });
            await openAgent(page);
            await expectListBeside(page, 1200);
            await toggle(page).click();
            await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
            await backToSession(page);
            expect(await page.locator(AGENT_LIST).isVisible()).toBe(false);

            for (const sessionsShownNow of [false, true, false]) {
              for (let i = 0; i < 2; i++) {
                await toggle(page).click();
                await expectListBeside(page, 1200);
                await toggle(page).click();
                await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
              }
              await toggle(page).click();
              await expectListBeside(page, 1200);
              // The sessions shown or hidden leave the list where it is.
              await page.locator("#menu-toggle").click();
              await sessions.waitFor({ state: sessionsShownNow ? "hidden" : "visible" });
              await expectListBeside(page, 1200);
              await toggle(page).click();
              await page.locator(AGENT_LIST).waitFor({ state: "hidden" });
            }
          });
        },
        E2E_TIMEOUT_MS,
      );
    },
  );
}
