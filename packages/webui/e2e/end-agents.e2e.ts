// The active agents at the end of the Timeline in a real browser (DR-0054 §4):
// while the main thread answers no turn, a line above the dotted seam of the
// mark of the time since the last turn says how many of the session's agents
// work (`● 2 active agents`, `● 1 active agent`; a teammate on the prompt it
// was started with, `spawned`, among them, counted live in the list), and
// there is no line at 0. The dot is the dot of an agent at work
// (`.status-teammate-dot-active`): the `--success` colour and its pulse. The line
// makes the end a line taller while it is there; a reader at the end stays at
// the end as it comes and goes, and a reader up in the list is not moved.
//
// The words are drawn by app.css from an attribute, and the colours, the
// animation and the scrolling are the browser's, which happy-dom does not
// have. The session is the test's
// own: a hello on the daemon's socket, with a transcript the test wrote in a
// config dir under the daemon's HOME. What its hooks module and its agents
// would say (the main thread idle, the agents at work) is written into the
// session status on its way to the page (Playwright's WebSocket routing), as
// harness.ts writes the session list. Nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import {
  jsonText,
  parseWith,
  SessionStatusSnapshotSchema,
  type AgentTreeGroups,
  type AgentTreeNode,
  type SessionStatusSnapshot,
} from "@ccmsg/protocol";
import type { Browser, Page, WebSocketRoute } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ed0000-0000-4000-8000-000000000001";
/** How long to wait for the page to settle on a state. */
const SETTLE_MS = 10_000;
const MARK = '.tl-elapsed[data-tl-marker="idle"]';

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

/** An answer long enough for the Timeline to scroll: the end can be left. */
const LONG_ANSWER = [
  ...Array.from({ length: 40 }, (_, i) => `経過の段落 ${String(i + 1)}。`),
  "走らせた。結果を待っている。",
].join("\n\n");

function agentNode(id: string, state: string): AgentTreeNode {
  return { agent_id: id, kind: "subagent", spawn_depth: 0, state, children: [] };
}

const teammate = (id: string, name: string, state: string): AgentTreeNode => ({
  ...agentNode(id, state),
  kind: "teammate",
  teammate_name: name,
});

/** The agent tree with `working` at work, an idle teammate and a completed
 * subagent beside them (not counted). The first at work is a teammate on the
 * prompt it was started with (`spawned`, counted as an active one is), the
 * rest subagents. */
function treeWith(working: number): AgentTreeGroups {
  return {
    agents: [
      ...(working > 0 ? [teammate("t0", "starter", "spawned")] : []),
      teammate("t1", "writer", "idle"),
      ...Array.from({ length: Math.max(0, working - 1) }, (_, i) =>
        agentNode(`a${String(i)}`, "active"),
      ),
      agentNode("done", "completed"),
    ],
    workflows: [],
  };
}

const IDLE: Pick<SessionStatusSnapshot, "turn"> = {
  turn: { state: "idle", since: "2026-11-22T00:02:00.000Z" },
};

/** A line of the daemon's that carries the session's status: the
 * session_status(_subscribe) reply and the `ev:"session_status"` push. The
 * loose read keeps the line's other fields; the strict one is the snapshot
 * alone, to push again. */
const StatusLineSchema = jsonText(
  v.looseObject({ ...SessionStatusSnapshotSchema.entries, sid: v.literal(SID) }),
);
const SnapshotLineSchema = jsonText(v.object(SessionStatusSnapshotSchema.entries));

/** Routes the page's WebSocket to the daemon, laying the overlay over every
 * status of the session on its way to the page. `set` replaces the overlay and
 * pushes the session's last status again with it, as the daemon pushes one,
 * once a status of the session has come. Call before the page loads the
 * webui. */
async function routeStatus(page: Page): Promise<{
  set: (overlay: Partial<SessionStatusSnapshot>) => Promise<void>;
}> {
  let overlay: Partial<SessionStatusSnapshot> = {};
  let last: SessionStatusSnapshot | null = null;
  let toPage: WebSocketRoute | null = null;
  const firstStatus = Promise.withResolvers<void>();
  const withOverlay = (text: string): string =>
    text
      .split("\n")
      .map((line) => {
        const read = parseWith(StatusLineSchema, line);
        if (!read.ok) return line;
        const snapshot = parseWith(SnapshotLineSchema, line);
        if (snapshot.ok) {
          last = snapshot.value;
          firstStatus.resolve();
        }
        return JSON.stringify({ ...read.value, ...overlay });
      })
      .join("\n");
  await page.routeWebSocket(/\/ws$/, (ws) => {
    toPage = ws;
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) =>
      ws.send(typeof message === "string" ? withOverlay(message) : message),
    );
  });
  return {
    set: async (next) => {
      overlay = next;
      await firstStatus.promise;
      if (toPage === null || last === null) throw new Error("no status of the session yet");
      toPage.send(JSON.stringify({ ...last, ...overlay, ev: "session_status", sid: SID }));
    },
  };
}

let dir: string;
let webui: Webui;
let session: TestClient;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-end-agents-");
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
      uuid: "e2ed0000-0000-4000-8000-000000000011",
      timestamp: "2026-11-22T00:01:00.000Z",
      type: "user",
      message: { role: "user", content: "agent を走らせて" },
    }) +
      row({
        ...base,
        uuid: "e2ed0000-0000-4000-8000-000000000012",
        timestamp: "2026-11-22T00:02:00.000Z",
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          role: "assistant",
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "text", text: LONG_ANSWER }],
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

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(
    `the active agents at the end of the Timeline in ${engine.name()}`,
    () => {
      let browser: Browser;
      let page: Page;
      let status: Awaited<ReturnType<typeof routeStatus>>;
      beforeAll(async () => {
        browser = await engine.launch();
        page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
        status = await routeStatus(page);
      }, E2E_TIMEOUT_MS);
      afterAll(async () => {
        await browser.close();
      });

      /** The mark's words drawn beside its seam (the `::after`'s content, null
       * when there are none), its dot's colour and animation, and its height,
       * once the mark says `agents` (null: none). */
      async function markOnce(agents: string | null): Promise<{
        drawn: string | null;
        dot: { color: string; animation: string } | null;
      }> {
        await page.waitForFunction(
          ([sel, want]) => {
            const mark = document.querySelector<HTMLElement>(sel);
            const said =
              mark?.querySelector<HTMLElement>(".tl-elapsed-agents")?.dataset.label ?? null;
            return mark !== null && said === want;
          },
          [MARK, agents] as const,
          { timeout: SETTLE_MS },
        );
        return page.locator(MARK).evaluate((mark) => {
          const words = mark.querySelector(".tl-elapsed-agents");
          const dot = mark.querySelector(".tl-elapsed-agents > .status-teammate-dot");
          const look = dot === null ? null : getComputedStyle(dot);
          return {
            drawn: words === null ? null : getComputedStyle(words, "::after").content,
            dot: look === null ? null : { color: look.color, animation: look.animationName },
          };
        });
      }

      /** The colour and animation of a dot of an agent at work: `--success` and
       * its pulse, as a browser resolves them. */
      const workingDot = () =>
        page.evaluate(() => {
          const probe = document.createElement("span");
          probe.style.color = "var(--success)";
          document.body.append(probe);
          const color = getComputedStyle(probe).color;
          probe.remove();
          return { color, animation: "status-teammate-pulse" };
        });

      /** The agent list's row named `name`. */
      const listRow = (name: string) =>
        page.locator(".agent-tree-row", {
          has: page.locator(":scope > .agent-tree-label", { hasText: name }),
        });

      /** How far the Timeline's end is below its view (0 at the bottom), once it
       * is at the bottom (or what it is when the wait runs out). */
      async function gapOnce(): Promise<number> {
        const gap = () =>
          page.evaluate(() => {
            const scroller = document.querySelector(".timeline-view");
            return scroller === null
              ? Infinity
              : scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
          });
        await page
          .waitForFunction(
            () => {
              const scroller = document.querySelector(".timeline-view");
              return (
                scroller !== null &&
                scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1
              );
            },
            undefined,
            { timeout: SETTLE_MS },
          )
          .catch(() => undefined);
        return gap();
      }

      /** A turn of the wheel over the Timeline, `dy` px, until the scroll it
       * makes has ended (the browser's `scrollend`): what moves the view
       * after it is the Timeline's own. */
      async function wheel(dy: number): Promise<void> {
        const scroller = page.locator(".timeline-view");
        const box = await scroller.boundingBox();
        if (box === null) throw new Error("the Timeline is not drawn");
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const ended = scroller.evaluate(
          (el) =>
            new Promise<void>((resolve) =>
              el.addEventListener("scrollend", () => resolve(), { once: true }),
            ),
        );
        await page.mouse.wheel(0, dy);
        await ended;
      }

      /** Where the items in the view stand (their tops), after two frames. */
      const itemTops = () =>
        page.evaluate(async () => {
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const scroller = document.querySelector(".timeline-view");
          if (scroller === null) return [];
          const view = scroller.getBoundingClientRect();
          return [...document.querySelectorAll(".tl-lines > [data-timeline-uuid]")]
            .map((item) => item.getBoundingClientRect())
            .filter((box) => box.bottom > view.top && box.top < view.bottom)
            .map((box) => Math.round(box.top));
        });

      test(
        "the words come and go with the agents at work, 2 → 1 → 0, with the dot of an agent at work",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          await status.set({ ...IDLE, agent_tree: treeWith(2) });
          const two = await markOnce("2 active agents");
          expect(two.drawn).toBe('"2 active agents"');
          const working = await workingDot();
          expect(two.dot).toEqual(working);
          // The spawned teammate is counted live with the active subagent; the
          // idle teammate with no time and the completed subagent are inactive
          // (DR-0072 §5・§9).
          expect(await page.locator(".agent-tree-count").textContent()).toBe("(2 live / 4)");

          await status.set({ ...IDLE, agent_tree: treeWith(1) });
          const one = await markOnce("1 active agent");
          expect(one.drawn).toBe('"1 active agent"');
          expect(one.dot).toEqual(working);

          await status.set({ ...IDLE, agent_tree: treeWith(0) });
          const none = await markOnce(null);
          expect(none.drawn).toBeNull();
          expect(none.dot).toBeNull();
        },
        E2E_TIMEOUT_MS,
      );

      // A row is pressed anywhere, not on its name alone (kawaz 2026-11-30):
      // the press on the row's empty right goes where the name's link goes,
      // and the label of a row with children still opens and closes them.
      test(
        "a press anywhere on an agent's row goes to its Timeline",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          await status.set({ ...IDLE, agent_tree: treeWith(2) });
          const row = listRow("starter");
          await row.waitFor({ timeout: SETTLE_MS });
          const href = await row.locator(".agent-tree-label").getAttribute("href");
          expect(href).not.toBeNull();
          const box = await row.boundingBox();
          if (box === null) throw new Error("the row's box");
          await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
          await page.waitForURL((url) => url.pathname === href, { timeout: SETTLE_MS });
        },
        E2E_TIMEOUT_MS,
      );

      // The label of a row with children is the button that opens and closes
      // them (DR-0072 §2), over the row's link: a press on it stays on the page.
      test(
        "a press on the label of a row with children closes and opens them, and stays",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          await status.set({ ...IDLE, agent_tree: treeWith(2) });
          await listRow("starter").waitFor({ timeout: SETTLE_MS });
          const label = listRow("main").locator(":scope > button.agent-tree-engine");
          const before = page.url();
          await label.click();
          expect(await label.getAttribute("aria-expanded")).toBe("false");
          expect(await listRow("starter").count()).toBe(0);
          expect(page.url()).toBe(before);
          await label.click();
          expect(await label.getAttribute("aria-expanded")).toBe("true");
          await listRow("starter").waitFor({ timeout: SETTLE_MS });
        },
        E2E_TIMEOUT_MS,
      );

      // The line above the seam makes the end a line taller while it is there
      // (DR-0054 §4): a reader at the end stays at the end as it comes and goes,
      // whether the Timeline holds the end or the reader came down to it by
      // hand, and a reader up in the list is not moved.
      test(
        "the end is kept in sight as the line comes and goes, and a reader up in the list stays",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          // Opened at the end: the Timeline holds it.
          await status.set({ ...IDLE, agent_tree: treeWith(1) });
          await markOnce("1 active agent");
          expect(await gapOnce()).toBeLessThanOrEqual(1);
          await status.set({ ...IDLE, agent_tree: treeWith(0) });
          await markOnce(null);
          expect(await gapOnce()).toBeLessThanOrEqual(1);
          await status.set({ ...IDLE, agent_tree: treeWith(1) });
          await markOnce("1 active agent");
          expect(await gapOnce()).toBeLessThanOrEqual(1);

          // Down to the end by hand (the wheel lets the hold go).
          await wheel(-300);
          await wheel(100_000);
          expect(await gapOnce()).toBeLessThanOrEqual(1);
          await status.set({ ...IDLE, agent_tree: treeWith(0) });
          await markOnce(null);
          expect(await gapOnce()).toBeLessThanOrEqual(1);
          await status.set({ ...IDLE, agent_tree: treeWith(1) });
          await markOnce("1 active agent");
          expect(await gapOnce()).toBeLessThanOrEqual(1);

          // Up in the list: what is in the view does not move.
          await wheel(-600);
          expect(
            await page.evaluate(() => {
              const el = document.querySelector(".timeline-view");
              return el === null ? 0 : el.scrollHeight - el.scrollTop - el.clientHeight;
            }),
          ).toBeGreaterThan(300);
          const before = await itemTops();
          await status.set({ ...IDLE, agent_tree: treeWith(0) });
          await markOnce(null);
          expect(await itemTops()).toEqual(before);
          await status.set({ ...IDLE, agent_tree: treeWith(1) });
          await markOnce("1 active agent");
          expect(await itemTops()).toEqual(before);
        },
        E2E_TIMEOUT_MS,
      );

      // 終了した行 (DR-0072 §5 の終わったもの。failed を含む) は inactive の一種で、
      // model の名前と行の名前に文字色の打ち消し線を付け、終了していない inactive の
      // 行 (30 分以上の idle) と見分けられるようにする。fork の印と経過時間には付け
      // ない。並びは動いている行 → inactive で終了していない行 → 終了した行
      // (DR-0072 §2・§4、kawaz 2026-12-08)。線は app.css が描画し、happy-dom は
      // 適用しないため、実ブラウザで確認する。
      test(
        "an ended row strikes through its model and its name, after the rows at work and the inactive ones",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          const now = Date.now();
          const engine = { running_model: "claude-opus-5-5", effort: "high" };
          await status.set({
            ...IDLE,
            agent_tree: {
              agents: [
                {
                  ...agentNode("e1", "completed"),
                  ...engine,
                  agent_type: "fork",
                  description: "ended-fork",
                  last_activity_ms: now - 60_000,
                },
                {
                  ...agentNode("e2", "failed"),
                  ...engine,
                  description: "failed-one",
                  last_activity_ms: now - 120_000,
                },
                {
                  ...agentNode("i1", "idle"),
                  running_model: "claude-haiku-5-5",
                  effort: "low",
                  description: "stale-idle",
                  last_activity_ms: now - 2 * 3_600_000,
                },
                {
                  ...agentNode("w1", "active"),
                  running_model: "claude-haiku-5-5",
                  effort: "low",
                  description: "at-work",
                  last_activity_ms: now,
                },
              ],
              workflows: [],
            },
          });
          await listRow("at-work").waitFor({ timeout: SETTLE_MS });
          await page.locator(".agent-tree-header input[type='checkbox']").check();
          await listRow("ended-fork").waitFor({ timeout: SETTLE_MS });
          expect(await page.locator(".agent-tree-row .agent-tree-name").allTextContents()).toEqual([
            "main",
            "at-work",
            "stale-idle",
            "ended-fork",
            "failed-one",
          ]);

          /** 行の部品の計算後の `text-decoration-line` と、打ち消し線を付ける部品の
           * 線の色が文字色と同じか。 */
          const lines = (name: string) =>
            listRow(name).evaluate((row) => {
              const line = (sel: string): string | null => {
                const el = sel === "" ? row : row.querySelector(sel);
                return el === null ? null : getComputedStyle(el).textDecorationLine;
              };
              const inTextColour = (sel: string): boolean | null => {
                const el = row.querySelector(sel);
                if (el === null) return null;
                const look = getComputedStyle(el);
                return look.textDecorationColor === look.color;
              };
              return {
                row: line(""),
                model: line(":scope > .agent-tree-engine > .agent-tree-model"),
                link: line(":scope > .agent-tree-label"),
                name: line(":scope > .agent-tree-label > .agent-tree-name"),
                elapsed: line(":scope > .agent-tree-elapsed"),
                fork: line(":scope > .agent-tree-fork"),
                colour: [
                  inTextColour(":scope > .agent-tree-engine > .agent-tree-model"),
                  inTextColour(":scope > .agent-tree-label > .agent-tree-name"),
                ],
              };
            });
          // 行に hover しない状態で確認する (hover した行のリンクには下線が付く)。
          await page.mouse.move(0, 0);
          expect(await lines("ended-fork")).toEqual({
            row: "none",
            model: "line-through",
            link: "none",
            name: "line-through",
            elapsed: "none",
            fork: "none",
            colour: [true, true],
          });
          expect(await lines("failed-one")).toEqual({
            row: "none",
            model: "line-through",
            link: "none",
            name: "line-through",
            elapsed: "none",
            fork: null,
            colour: [true, true],
          });
          // failed の行の線は、文字色と同じ赤。
          const danger = await page.evaluate(() => {
            const probe = document.createElement("span");
            probe.style.color = "var(--danger)";
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          });
          expect(
            await listRow("failed-one")
              .locator(":scope > .agent-tree-label > .agent-tree-name")
              .evaluate((el) => getComputedStyle(el).textDecorationColor),
          ).toBe(danger);
          for (const name of ["stale-idle", "at-work"]) {
            const look = await lines(name);
            expect([look.model, look.name]).toEqual(["none", "none"]);
          }

          // hover すると、終了した行のリンクに下線が付き、名前の打ち消し線は残る。
          await listRow("failed-one").locator(":scope > .agent-tree-label").hover();
          const hovered = await lines("failed-one");
          expect([hovered.link, hovered.name]).toEqual(["underline", "line-through"]);
        },
        E2E_TIMEOUT_MS,
      );

      // model が分からない終了した行は、ラベルの `?` にも打ち消し線を付ける。選択中の
      // 終了した行は、リンクの下線 (選択中の行) と名前の打ち消し線を重ねて表示し、
      // どちらの線も文字色 (failed の行は赤) にする (DR-0072 の「§2・§4 の実装で
      // 決めた点」)。
      test(
        "an ended row with no model strikes through its ?, and the selected ended row has its underline and its line in the colour of its text",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          const now = Date.now();
          await status.set({
            ...IDLE,
            agent_tree: {
              agents: [
                {
                  ...agentNode("w2", "active"),
                  running_model: "claude-haiku-5-5",
                  effort: "low",
                  description: "at-work-2",
                  last_activity_ms: now,
                },
                {
                  ...agentNode("u1", "completed"),
                  description: "no-model-ended",
                  last_activity_ms: now - 60_000,
                },
                {
                  ...agentNode("c1", "failed"),
                  running_model: "claude-opus-5-5",
                  effort: "high",
                  description: "selected-failed",
                  last_activity_ms: now - 120_000,
                },
              ],
              workflows: [],
            },
          });
          await listRow("at-work-2").waitFor({ timeout: SETTLE_MS });
          await page.locator(".agent-tree-header input[type='checkbox']").check();
          await listRow("no-model-ended").waitFor({ timeout: SETTLE_MS });

          /** 行の部品の計算後の線・線の色・文字色。 */
          const look = (name: string, sel: string) =>
            listRow(name)
              .locator(sel)
              .evaluate((el) => {
                const style = getComputedStyle(el);
                return {
                  line: style.textDecorationLine,
                  lineColour: style.textDecorationColor,
                  colour: style.color,
                };
              });
          const danger = await page.evaluate(() => {
            const probe = document.createElement("span");
            probe.style.color = "var(--danger)";
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          });

          await page.mouse.move(0, 0);
          const model = ":scope > .agent-tree-engine > .agent-tree-model";
          expect(await listRow("no-model-ended").locator(model).textContent()).toBe("?");
          const unknown = await look("no-model-ended", model);
          expect(unknown.line).toBe("line-through");
          expect(unknown.lineColour).toBe(unknown.colour);

          // 名前のリンクを押して、その行の TL を選択中にする。
          const href = await listRow("selected-failed")
            .locator(":scope > .agent-tree-label")
            .getAttribute("href");
          expect(href).toBe(`/s/${SID}/timeline/agent/sub/c1`);
          await listRow("selected-failed").locator(":scope > .agent-tree-label").click();
          await page.waitForURL((url) => url.pathname === href, { timeout: SETTLE_MS });
          const selected = page.locator(".agent-tree-row.agent-tree-row-current", {
            has: page.locator(":scope > .agent-tree-label", { hasText: "selected-failed" }),
          });
          await selected.waitFor({ timeout: SETTLE_MS });
          expect(await selected.getAttribute("class")).toContain("agent-tree-row-ended");
          // 行に hover しない状態で、選択中の行の下線を確認する。
          await page.mouse.move(0, 0);
          const link = await look("selected-failed", ":scope > .agent-tree-label");
          const name = await look(
            "selected-failed",
            ":scope > .agent-tree-label > .agent-tree-name",
          );
          const failedModel = await look("selected-failed", model);
          expect(link).toEqual({ line: "underline", lineColour: danger, colour: danger });
          expect(name).toEqual({ line: "line-through", lineColour: danger, colour: danger });
          expect(failedModel).toEqual({ line: "line-through", lineColour: danger, colour: danger });
        },
        E2E_TIMEOUT_MS,
      );

      // ラベルのカウンター (DR-0072 §2、kawaz 2026-12-09): 子孫の active と inactive
      // の数と `inactive を表示` の状態から、表示の有無・見た目・文字列を決める。表の
      // 各行に当たる行を並べ、off と on で確認する。`AGENT_TREE_SHOTS` にディレクトリ
      // を指定すると、それぞれの状態のエージェントツリーのスクリーンショットを書き出す。
      test(
        "the counter on a label shows the active and the inactive descendants by the rule of the table",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          const now = Date.now();
          const at = (id: string, description: string): AgentTreeNode => ({
            ...agentNode(id, "active"),
            running_model: "claude-opus-5-5",
            effort: "high",
            description,
            last_activity_ms: now,
          });
          const ended = (id: string, description: string): AgentTreeNode => ({
            ...agentNode(id, "completed"),
            running_model: "claude-haiku-5-5",
            effort: "low",
            description,
            last_activity_ms: now - 60_000,
          });
          await status.set({
            ...IDLE,
            agent_tree: {
              agents: [
                // active 0・inactive 0 (子は member の無い workflow の run のみ)。
                at("n0", "none-counter"),
                // active 0・inactive 2。
                {
                  ...at("n1", "only-inactive"),
                  children: [ended("n1a", "x1"), ended("n1b", "x2")],
                },
                // active 1・inactive 0。
                { ...at("n2", "only-active"), children: [at("n2a", "y1")] },
                // active 1・inactive 1。
                { ...at("n3", "both"), children: [at("n3a", "z1"), ended("n3b", "z2")] },
                // active 12・inactive 3 (2 桁の数と `+` の余白)。
                {
                  ...at("n4", "many"),
                  children: [
                    ...Array.from({ length: 12 }, (_, i) => at(`n4a${String(i)}`, `w${String(i)}`)),
                    ...Array.from({ length: 3 }, (_, i) =>
                      ended(`n4b${String(i)}`, `v${String(i)}`),
                    ),
                  ],
                },
              ],
              workflows: [
                {
                  workflow_id: "wf_e2ec0000-0000",
                  parent_agent_id: "n0",
                  done: 0,
                  total: 0,
                  phases: [],
                  unassigned: [],
                  last_activity_ms: now,
                },
              ],
            },
          });
          await listRow("many").waitFor({ timeout: SETTLE_MS });
          await page.mouse.move(0, 0);

          /** 行のラベルのカウンターの文字列・灰色の部分の文字列・見た目の種類と、
           * ラベルの右の余白。 */
          const counterOf = (name: string) =>
            listRow(name)
              .locator(":scope > .agent-tree-engine")
              .evaluate((label) => {
                const counter = label.querySelector(":scope > .agent-tree-descendants");
                return {
                  text: counter?.textContent ?? null,
                  rest:
                    counter?.querySelector(":scope > span > .agent-tree-descendants-rest")
                      ?.textContent ?? null,
                  kind:
                    counter === null
                      ? null
                      : counter.classList.contains("agent-tree-descendants-inactive")
                        ? "inactive"
                        : "active",
                  margin: Number.parseFloat(getComputedStyle(label).marginRight),
                };
              });
          const SHOTS = process.env.AGENT_TREE_SHOTS;
          const shoot = async (name: string): Promise<void> => {
            if (SHOTS === undefined) return;
            fs.mkdirSync(SHOTS, { recursive: true });
            for (const scheme of ["light", "dark"] as const) {
              await page.emulateMedia({ colorScheme: scheme });
              await page.locator(".agent-tree-panel").screenshot({
                path: path.join(SHOTS, `${engine.name()}-counter-${name}-${scheme}.png`),
              });
            }
            await page.emulateMedia({ colorScheme: null });
          };
          const leafMargin = await listRow("y1")
            .locator(":scope > .agent-tree-engine")
            .evaluate((label) => Number.parseFloat(getComputedStyle(label).marginRight));

          const off = {
            none: await counterOf("none-counter"),
            inactive: await counterOf("only-inactive"),
            active: await counterOf("only-active"),
            both: await counterOf("both"),
            many: await counterOf("many"),
          };
          await shoot("off");
          expect(off.none).toEqual({ text: null, rest: null, kind: null, margin: leafMargin });
          expect([off.inactive.text, off.inactive.kind]).toEqual(["2", "inactive"]);
          expect([off.active.text, off.active.kind]).toEqual(["1", "active"]);
          expect([off.both.text, off.both.kind]).toEqual(["1", "active"]);
          expect([off.many.text, off.many.kind]).toEqual(["12", "active"]);
          // 余白は表示する文字列の文字数で決める (1 文字の行は同じ、2 文字は広い)。
          expect(off.inactive.margin).toBe(off.active.margin);
          expect(off.both.margin).toBe(off.active.margin);
          expect(off.many.margin).toBeGreaterThan(off.active.margin);

          await page.locator(".agent-tree-header input[type='checkbox']").check();
          await listRow("x1").waitFor({ timeout: SETTLE_MS });
          await page.mouse.move(0, 0);
          const on = {
            none: await counterOf("none-counter"),
            inactive: await counterOf("only-inactive"),
            active: await counterOf("only-active"),
            both: await counterOf("both"),
            many: await counterOf("many"),
          };
          await shoot("on");
          expect(on.none).toEqual({ text: null, rest: null, kind: null, margin: leafMargin });
          expect(on.inactive).toEqual(off.inactive);
          expect(on.active).toEqual(off.active);
          expect([on.both.text, on.both.rest, on.both.kind]).toEqual(["1+1", "+1", "active"]);
          expect([on.many.text, on.many.rest, on.many.kind]).toEqual(["12+3", "+3", "active"]);
          expect(off.both.rest).toBeNull();
          expect(on.active.rest).toBeNull();
          expect(on.both.margin).toBeGreaterThan(off.both.margin);
          expect(on.many.margin).toBeGreaterThan(on.both.margin);

          // inactive の見た目の地はラベルの地の色、active の見た目の地は文字色。
          const looks = await page.evaluate(() => {
            const bg = (sel: string): string | null => {
              const el = document.querySelector(sel);
              return el === null ? null : getComputedStyle(el).backgroundColor;
            };
            return {
              inactive: bg(".agent-tree-descendants-inactive"),
              active: bg(".agent-tree-descendants:not(.agent-tree-descendants-inactive)"),
            };
          });
          expect(looks.inactive).not.toBeNull();
          expect(looks.inactive).not.toBe(looks.active);

          // 両方の数の表示の `+{inactive}` (kawaz 2026-12-09) は別の要素で、文字の色は
          // active の数の色とも地の色とも異なる灰色 (ライトとダークの両方)。
          for (const scheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme: scheme });
            const both = await listRow("both")
              .locator(":scope > .agent-tree-engine > .agent-tree-descendants")
              .evaluate((counter) => {
                const rest = counter.querySelector(".agent-tree-descendants-rest");
                const style = getComputedStyle(counter);
                return {
                  number: style.color,
                  ground: style.backgroundColor,
                  rest: rest === null ? null : getComputedStyle(rest).color,
                };
              });
            expect(both.rest).not.toBeNull();
            expect(both.rest).not.toBe(both.number);
            expect(both.rest).not.toBe(both.ground);
          }
          await page.emulateMedia({ colorScheme: null });
          await page.locator(".agent-tree-header input[type='checkbox']").uncheck();
        },
        E2E_TIMEOUT_MS,
      );

      // The line opens and closes the agent list as the ☰ does (DR-0054 §4).
      // It is a button of the accessibility tree, named by its words, beside
      // the end's separator (the time), which a separator's presentational
      // children would hide.
      test(
        "pressing the line opens and closes the agent list, a button beside the end's separator",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText("走らせた。結果を待っている。").waitFor({ timeout: SETTLE_MS });
          await status.set({ ...IDLE, agent_tree: treeWith(2) });
          await markOnce("2 active agents");
          const line = page.getByRole("button", { name: "2 active agents", exact: true });
          await line.waitFor({ timeout: SETTLE_MS });
          const end = page.getByRole("separator", { name: /^最後のターンから/ });
          expect(await end.count()).toBe(1);
          expect(await end.getAttribute("class")).toBe("tl-elapsed-label");
          const tree = page.locator(".timeline-pane-tree");
          expect(await line.getAttribute("aria-controls")).toBe(await tree.getAttribute("id"));
          expect(await line.getAttribute("aria-expanded")).toBe("true");

          await line.click();
          await tree.waitFor({ state: "hidden", timeout: SETTLE_MS });
          expect(await line.getAttribute("aria-expanded")).toBe("false");
          expect(
            await page.getByRole("button", { name: "agent list" }).getAttribute("aria-pressed"),
          ).toBe("false");

          await line.click();
          await tree.waitFor({ state: "visible", timeout: SETTLE_MS });
          expect(await line.getAttribute("aria-expanded")).toBe("true");
        },
        E2E_TIMEOUT_MS,
      );
    },
  );
}
