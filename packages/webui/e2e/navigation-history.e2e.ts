// How the webui stacks the browser's history (Navigation API) and where 戻る
// / 進む go, in a real browser (DR-0075): each step of an operation sequence
// is checked as the URL, the current entry's index, the number of entries and
// the `navigate` events it fired (their type, and whether the app took one
// back to issue another).
//
// - the main sequence: a session from the sidebar, a position in its Timeline,
//   the Files tab, two files chosen in the tree, the Status and Timeline tabs,
//   a subagent's Timeline and the link back to the session's, the sessions
//   hidden and shown, the Session Search panel opened, closed and opened (the
//   history untouched), two sessions from the sidebar with the panel open;
//   then 戻る to the start (landing on the Files entry stacked without a file,
//   not rewritten) and 進む to the end
// - a file link of the Timeline (a Read): 戻る comes back to that Timeline
// - an entry of Files stacked without a file: 戻る and a reload land on it as
//   it was stacked, the file Files last showed is not put into it (only a new
//   arrival at Files restores it)
// - the Timeline's filter and position: the badge, an item of the filter
//   (landOn), the bottom reached by the reader's scroll, the Timeline tab on a
//   filtered Timeline and 「TL に戻る」 all replace the entry; nothing is
//   stacked
//
// The sessions are the test's own (a hello on the daemon's socket, with
// transcripts under the daemon's HOME and files in their cwd). Nothing reaches
// a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID_A = "e2ea0000-0000-4000-8000-0000000000a1";
const SID_B = "e2ea0000-0000-4000-8000-0000000000b1";
const AGENT_ID = "a0123456789abcdef";
const SETTLE_MS = 10_000;
const TIMEOUT_MS = 180_000;

const A = `/s/${SID_A}`;
const B = `/s/${SID_B}`;
/** The uuid of the session's row `n` (0-based, a question and its answer per
 * pair). */
const rowUuid = (sid: string, n: number): string =>
  `${sid.slice(0, 24)}${String(n).padStart(12, "0")}`;
const IN_VIEW = ".session-tab-panel:not([hidden])";

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

declare global {
  interface Window {
    /** The `navigate` events of the page, as installTrace records them. */
    __navigates?: Array<{ type: string; prevented: boolean }>;
  }
}

let dir: string;
let webui: Webui;
const sessions: TestClient[] = [];
/** The cwd of each session, by sid. */
const cwds = new Map<string, string>();

/** A transcript of 12 questions and answers. */
function writeSession(configDir: string, sid: string, cwd: string, answer: string): string {
  const transcript = path.join(configDir, "projects", "-e2e", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const base = { parentUuid: null, isSidechain: false, sessionId: sid, cwd };
  const lines = Array.from({ length: 12 }, (_, i) => [
    row({
      ...base,
      uuid: rowUuid(sid, 2 * i),
      timestamp: `2026-12-03T00:${String(2 * i).padStart(2, "0")}:00.000Z`,
      type: "user",
      message: { role: "user", content: `質問 ${String(i)}` },
    }),
    row({
      ...base,
      uuid: rowUuid(sid, 2 * i + 1),
      timestamp: `2026-12-03T00:${String(2 * i + 1).padStart(2, "0")}:00.000Z`,
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        role: "assistant",
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: "text", text: `${answer} ${String(i)}` }],
      },
    }),
  ]).flat();
  fs.writeFileSync(transcript, lines.join(""));
  return transcript;
}

/** A's Read of its README (a file link in its Timeline) and its subagent. */
function addReadAndSubagent(transcript: string, sid: string, cwd: string): void {
  const base = { parentUuid: null, isSidechain: false, sessionId: sid, cwd };
  fs.appendFileSync(
    transcript,
    row({
      ...base,
      uuid: "e2ea0000-0000-4000-8000-00000000e001",
      timestamp: "2026-12-03T00:40:00.000Z",
      type: "assistant",
      message: {
        model: "claude-opus-5-5",
        role: "assistant",
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [
          {
            type: "tool_use",
            id: "toolu_e2e_read",
            name: "Read",
            input: { file_path: path.join(cwd, "README.md") },
          },
        ],
      },
    }) +
      row({
        ...base,
        uuid: "e2ea0000-0000-4000-8000-00000000e002",
        timestamp: "2026-12-03T00:40:01.000Z",
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_e2e_read", content: "1\t# README" }],
        },
      }),
  );
  const subagents = path.join(path.dirname(transcript), sid, "subagents");
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(
    path.join(subagents, `agent-${AGENT_ID}.meta.json`),
    JSON.stringify({ agentType: "general-purpose", description: "調べ物の worker" }),
  );
  fs.writeFileSync(
    path.join(subagents, `agent-${AGENT_ID}.jsonl`),
    row({
      parentUuid: null,
      isSidechain: true,
      sessionId: sid,
      agentId: AGENT_ID,
      cwd,
      uuid: "e2ea0000-0000-4000-8000-00000000f001",
      timestamp: "2026-12-03T00:30:00.000Z",
      type: "user",
      message: { role: "user", content: "サブエージェントへの指示" },
    }),
  );
}

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-navhist-");
  webui = await startWebui();
  const configDir = path.join(webui.home, ".claude-e2e");
  for (const [sid, answer] of [
    [SID_A, "A の答え"],
    [SID_B, "B の答え"],
  ] as const) {
    const cwd = path.join(dir, sid.slice(-2));
    cwds.set(sid, cwd);
    fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "README.md"), "# README\n\nreadme の本文\n");
    fs.writeFileSync(path.join(cwd, "docs", "b.md"), "# B\n\nb の本文\n");
    const transcript = writeSession(configDir, sid, cwd, answer);
    if (sid === SID_A) addReadAndSubagent(transcript, sid, cwd);
    sessions.push(
      await sessionConn({ sock: webui.sock }, sid, {
        cwd,
        transcript_path: transcript,
        config_dir: configDir,
      }),
    );
  }
}, TIMEOUT_MS);
afterAll(async () => {
  for (const session of sessions) await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Records the page's `navigate` events (added before the app's listener, so
 * every one is seen). Whether the app took one back is read a task later,
 * after every listener ran. */
async function installTrace(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: Array<{ type: string; prevented: boolean }> = [];
    window.__navigates = log;
    window.navigation.addEventListener("navigate", (event) => {
      const entry = { type: event.navigationType, prevented: false };
      log.push(entry);
      setTimeout(() => {
        entry.prevented = event.defaultPrevented;
      }, 0);
    });
  });
}

/** Frames waited after a step's URL is in, before reading the history: a
 * navigation that follows on its own (a restore or a normalization) is issued
 * from an effect of the render the URL's arrival causes, within a frame or
 * two of it; 10 leaves room for the re-render in between, so an entry that is
 * not to be rewritten is seen not rewritten. */
const QUIET_FRAMES = 10;

interface Step {
  /** The URL's path and query. */
  url: string;
  /** `navigation.currentEntry.index`. */
  index: number;
  /** `navigation.entries().length`. */
  length: number;
  /** The `navigate` events since the last step: their type, `(prevented)`
   * when the app took one back. */
  navigate: string[];
}

/** Waits for the step to reach `expected.url` (with no transition going on)
 * and QUIET_FRAMES more, then checks where the history stands and the
 * `navigate` events the step fired. */
async function expectStep(page: Page, expected: Step): Promise<void> {
  await page.waitForFunction(
    (url) => location.pathname + location.search === url && window.navigation.transition === null,
    expected.url,
    { polling: "raf", timeout: SETTLE_MS },
  );
  await page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let left = frames;
        const tick = (): void => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    QUIET_FRAMES,
  );
  const step = await page.evaluate(() => ({
    url: location.pathname + location.search,
    index: window.navigation.currentEntry?.index ?? -1,
    length: window.navigation.entries().length,
    navigate: (window.__navigates?.splice(0) ?? []).map(
      (event) => `${event.type}${event.prevented ? "(prevented)" : ""}`,
    ),
  }));
  expect(step).toEqual(expected);
}

/** The entries of the history, as path and query. */
async function entriesOf(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    window.navigation.entries().map((entry) => {
      const url = new URL(entry.url ?? "about:blank");
      return url.pathname + url.search;
    }),
  );
}

/** The element's click(): WebKit gets no pointer click while the screen is
 * off or locked (screen.ts), and both start the same click (a link's
 * navigation). */
function clickElement(element: Element): void {
  if (element instanceof HTMLElement) element.click();
}

/** The reader's own scroll to the bottom of the Timeline shown: an input
 * event the Timeline counts as the reader's, then the scroll. */
function scrollToBottom(scroller: Element): void {
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
  scroller.scrollTop = scroller.scrollHeight;
  scroller.dispatchEvent(new Event("scroll"));
}

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`the history stacked in ${engine.name()}`, () => {
    let browser: Browser;
    const name = engine.name();
    beforeAll(async () => {
      browser = await engine.launch();
    }, TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    /** Presses `selector`'s first match: a pointer click, the element's
     * click() in WebKit. */
    async function press(page: Page, selector: string): Promise<void> {
      const target = page.locator(selector).first();
      await target.waitFor({ timeout: SETTLE_MS });
      if (name === "webkit") await target.evaluate(clickElement);
      else await target.click();
    }

    /** Opens README.md in the Files tree (its folder opened first). */
    async function openReadme(page: Page): Promise<void> {
      await press(page, `${IN_VIEW} button.tree-dir[aria-expanded=false]`);
      await press(page, `${IN_VIEW} a.tree-file[href*="README.md"]`);
      await page.getByText("readme の本文").first().waitFor({ timeout: SETTLE_MS });
    }

    test(
      "the main sequence, then 戻る to the start and 進む to the end",
      async () => {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(page);
        await page.goto(webui.url);
        await expectStep(page, { url: "/", index: 0, length: 1, navigate: [] });

        // A session from the sidebar: `/s/<sid>` taken back for the place it was left on.
        await press(page, `a.session-main-link[href="${A}"]`);
        await page.getByText("A の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "push"],
        });

        // A position in the Timeline: replaced.
        await press(page, `${IN_VIEW} [data-timeline-uuid="${rowUuid(SID_A, 11)}"]`);
        await expectStep(page, {
          url: `${A}/timeline/${rowUuid(SID_A, 11)}`,
          index: 1,
          length: 2,
          navigate: ["replace"],
        });

        // The Files tab: pushed. No file remembered yet, so the entry stays
        // without one.
        await press(page, `a[role=tab][href="${A}/files"]`);
        await expectStep(page, { url: `${A}/files`, index: 2, length: 3, navigate: ["push"] });

        // Two files chosen in the tree: each pushed.
        await openReadme(page);
        await expectStep(page, {
          url: `${A}/files?path=README.md`,
          index: 3,
          length: 4,
          navigate: ["push"],
        });
        await page
          .locator(`${IN_VIEW} button.tree-dir`)
          .filter({ hasText: "docs" })
          .first()
          .evaluate(clickElement);
        await press(page, `${IN_VIEW} a.tree-file[href*="b.md"]`);
        await page.getByText("b の本文").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${A}/files?path=docs%2Fb.md`,
          index: 4,
          length: 5,
          navigate: ["push"],
        });

        // The Status and Timeline tabs: pushed.
        await press(page, `a[role=tab][href="${A}/status"]`);
        await expectStep(page, { url: `${A}/status`, index: 5, length: 6, navigate: ["push"] });
        await press(page, `a[role=tab][href^="${A}/timeline"]`);
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 6,
          length: 7,
          navigate: ["push"],
        });

        // A subagent's Timeline from the agent list, and its link back to the
        // session's: both pushed.
        await press(page, `${IN_VIEW} a.agent-tree-label[href*="${AGENT_ID}"]`);
        await page.locator(".tl-agent-header-back").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${A}/timeline/agent/sub/${AGENT_ID}`,
          index: 7,
          length: 8,
          navigate: ["push"],
        });
        await press(page, ".tl-agent-header-back:visible");
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 8,
          length: 9,
          navigate: ["push"],
        });

        // The sessions hidden and shown, the Session Search panel opened,
        // closed and opened: none of it is in the URL or the history.
        for (const toggle of [
          "#menu-toggle",
          "#menu-toggle",
          "#session-search-toggle",
          "#session-search-toggle",
          "#session-search-toggle",
        ]) {
          await press(page, toggle);
          await expectStep(page, { url: `${A}/timeline/head`, index: 8, length: 9, navigate: [] });
        }
        expect(await page.locator("#session-search-toggle").getAttribute("aria-pressed")).toBe(
          "true",
        );

        // Two sessions from the sidebar, the panel open: `/s/<sid>` taken back
        // for the place it was left on, and the panel stays open.
        await press(page, `a.session-main-link[href="${B}"]`);
        await page.getByText("B の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${B}/timeline/head`,
          index: 9,
          length: 10,
          navigate: ["push(prevented)", "push"],
        });
        await press(page, `a.session-main-link[href="${A}"]`);
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 10,
          length: 11,
          navigate: ["push(prevented)", "push"],
        });
        expect(await page.locator("#session-search-toggle").getAttribute("aria-pressed")).toBe(
          "true",
        );

        const stacked = [
          "/",
          `${A}/timeline/${rowUuid(SID_A, 11)}`,
          `${A}/files`,
          `${A}/files?path=README.md`,
          `${A}/files?path=docs%2Fb.md`,
          `${A}/status`,
          `${A}/timeline/head`,
          `${A}/timeline/agent/sub/${AGENT_ID}`,
          `${A}/timeline/head`,
          `${B}/timeline/head`,
          `${A}/timeline/head`,
        ];
        expect(await entriesOf(page)).toEqual(stacked);

        // 戻る down to the start: every entry as it was stacked, none rewritten
        // (the Files entry without a file stays so, though Files now remembers
        // a file).
        for (let index = stacked.length - 2; index >= 0; index -= 1) {
          await press(page, "#app-back");
          await expectStep(page, {
            url: stacked[index] ?? "",
            index,
            length: stacked.length,
            navigate: ["traverse"],
          });
        }
        expect(await page.locator("#app-back").isDisabled()).toBe(true);
        // 進む up to the end.
        for (let index = 1; index < stacked.length; index += 1) {
          await press(page, "#app-forward");
          await expectStep(page, {
            url: stacked[index] ?? "",
            index,
            length: stacked.length,
            navigate: ["traverse"],
          });
        }
        expect(await entriesOf(page)).toEqual(stacked);
        await page.close();
      },
      TIMEOUT_MS,
    );

    test(
      "a file link of the Timeline (a Read), then 戻る: back on that Timeline",
      async () => {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(page);
        await page.goto(`${webui.url}s/${SID_A}/timeline/head`);
        await page.getByText("A の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await press(page, `a.session-main-link[href="${B}"]`);
        await page.getByText("B の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await press(page, `a.session-main-link[href="${A}"]`);
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 2,
          length: 3,
          navigate: ["push(prevented)", "push", "push(prevented)", "push"],
        });

        // The tool rows are in a fold group, drawn once it is opened.
        const group = page.locator(`${IN_VIEW} details.tl-fold-group > summary`).last();
        await group.waitFor({ state: "attached", timeout: SETTLE_MS });
        await group.evaluate(clickElement);
        const fold = page.locator(`${IN_VIEW} details.tl-file-tool-fold > summary`).first();
        await fold.waitFor({ state: "attached", timeout: SETTLE_MS });
        await fold.evaluate(clickElement);
        const link = page.locator(`${IN_VIEW} a.tl-file-tool-path`).first();
        await link.waitFor({ state: "attached", timeout: SETTLE_MS });
        const readme = path.join(cwds.get(SID_A) ?? "", "README.md");
        await link.evaluate(clickElement);
        await expectStep(page, {
          url: `${A}/files?path=${encodeURIComponent(readme)}`,
          index: 3,
          length: 4,
          navigate: ["push"],
        });

        await press(page, "#app-back");
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 2,
          length: 4,
          navigate: ["traverse"],
        });
        await page.close();
      },
      TIMEOUT_MS,
    );

    test(
      "戻る and a reload to an entry of Files stacked without a file: it stays so; a new arrival restores the file",
      async () => {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(page);
        await page.goto(`${webui.url}s/${SID_A}/status`);
        await page.locator(`a[role=tab][href="${A}/files"]`).waitFor({ timeout: SETTLE_MS });
        await expectStep(page, { url: `${A}/status`, index: 0, length: 1, navigate: [] });

        // Files with no file remembered yet: the entry stays without one.
        await press(page, `a[role=tab][href="${A}/files"]`);
        await expectStep(page, { url: `${A}/files`, index: 1, length: 2, navigate: ["push"] });
        // README.md chosen (pushed): Files now remembers it.
        await openReadme(page);
        await expectStep(page, {
          url: `${A}/files?path=README.md`,
          index: 2,
          length: 3,
          navigate: ["push"],
        });
        const stacked = [`${A}/status`, `${A}/files`, `${A}/files?path=README.md`];

        // 戻る to the entry without a file: it stays so.
        await press(page, "#app-back");
        await expectStep(page, { url: `${A}/files`, index: 1, length: 3, navigate: ["traverse"] });
        expect(await entriesOf(page)).toEqual(stacked);

        // A reload of it: still so (it was put right when it was reached).
        await page.reload();
        await page.locator(`a[role=tab][href="${A}/status"]`).waitFor({ timeout: SETTLE_MS });
        await expectStep(page, { url: `${A}/files`, index: 1, length: 3, navigate: [] });
        expect(await entriesOf(page)).toEqual(stacked);

        // From there, the Files tab is a new arrival: the file it last showed
        // is restored into the new entry.
        await press(page, `a[role=tab][href="${A}/status"]`);
        await expectStep(page, { url: `${A}/status`, index: 2, length: 3, navigate: ["push"] });
        await press(page, `a[role=tab][href="${A}/files"]`);
        await page.getByText("readme の本文").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${A}/files?path=README.md`,
          index: 3,
          length: 4,
          navigate: ["push", "replace"],
        });
        await page.close();
      },
      TIMEOUT_MS,
    );

    // 保存・キャンセルで終えた編集は下書きを残さない: その後にファイルが外で
    // 変わって読み直すと、次の編集はその新しい本文から始まる。
    for (const end of ["保存", "キャンセル"] as const) {
      test(
        `a 編集 ended by ${end}, the file changed outside and read again: the next 編集 opens on it`,
        async () => {
          const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
          const readme = path.join(cwds.get(SID_A) ?? "", "README.md");
          const original = fs.readFileSync(readme, "utf8");
          try {
            const seen = `${A}/files?path=README.md`;
            const area = page.locator(`${IN_VIEW} [role="textbox"][aria-label="ファイル本文"]`);
            await page.goto(`${webui.url}${seen.slice(1)}`);
            await page.getByText("readme の本文").first().waitFor({ timeout: SETTLE_MS });
            await press(page, `${IN_VIEW} button.viewer-edit-btn`);
            await area.waitFor({ timeout: SETTLE_MS });
            await area.evaluate((el) => {
              if (el instanceof HTMLElement) el.focus();
            });
            await page.keyboard.type("XYZ");
            await press(
              page,
              `${IN_VIEW} .file-editor-actions button[type="${end === "保存" ? "submit" : "button"}"]`,
            );
            await area.waitFor({ state: "detached", timeout: SETTLE_MS });
            const changed = `# README\n\n外で書き換えた本文 (${end}, ${name})\n`;
            fs.writeFileSync(readme, changed);
            await press(page, `${IN_VIEW} button.viewer-refetch`);
            await page
              .getByText(`外で書き換えた本文 (${end}, ${name})`)
              .first()
              .waitFor({ timeout: SETTLE_MS });
            expect(
              await page.locator(`${IN_VIEW} button.viewer-edit-btn`).getAttribute("data-draft"),
            ).toBeNull();
            await press(page, `${IN_VIEW} button.viewer-edit-btn`);
            await area.waitFor({ timeout: SETTLE_MS });
            expect(await area.textContent()).toContain(`外で書き換えた本文 (${end}, ${name})`);
            expect(await area.textContent()).not.toContain("XYZ");
          } finally {
            fs.writeFileSync(readme, original);
            await page.close();
          }
        },
        TIMEOUT_MS,
      );
    }

    test(
      "a file's 編集: pushed, left by 戻る and taken up by 進む, ended by 保存 / キャンセル",
      async () => {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(page);
        const seen = `${A}/files?path=README.md`;
        const editing = `${A}/files?path=README.md&edit=true`;
        const area = page.locator(`${IN_VIEW} [role="textbox"][aria-label="ファイル本文"]`);
        const form = page.locator(`${IN_VIEW} .file-editor`);
        await page.goto(`${webui.url}${seen.slice(1)}`);
        await page.getByText("readme の本文").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, { url: seen, index: 0, length: 1, navigate: [] });

        // 編集: pushed.
        await press(page, `${IN_VIEW} button.viewer-edit-btn`);
        await area.waitFor({ timeout: SETTLE_MS });
        await expectStep(page, { url: editing, index: 1, length: 2, navigate: ["push"] });
        expect(await form.getAttribute("data-unsaved")).toBeNull();
        await area.evaluate((el) => {
          if (el instanceof HTMLElement) el.focus();
        });
        await page.keyboard.type("XYZ");
        // Unsaved: the frame and 「未保存」.
        expect(await form.getAttribute("data-unsaved")).toBe("");
        expect(await page.locator(`${IN_VIEW} .file-editor-unsaved`).textContent()).toBe("未保存");

        // 戻る leaves the 編集 (no question asked), 進む takes it up again.
        await press(page, "#app-back");
        await expectStep(page, { url: seen, index: 0, length: 2, navigate: ["traverse"] });
        expect(await area.count()).toBe(0);
        await press(page, "#app-forward");
        await area.waitFor({ timeout: SETTLE_MS });
        await expectStep(page, { url: editing, index: 1, length: 2, navigate: ["traverse"] });
        expect(await area.textContent()).toContain("XYZ");

        // キャンセル: back to the file seen the 編集 was opened from.
        await press(page, `${IN_VIEW} .file-editor-actions button[type="button"]`);
        await expectStep(page, { url: seen, index: 0, length: 2, navigate: ["traverse"] });
        expect(await area.count()).toBe(0);

        await page.close();

        // The 編集 URL opened directly (no entry before it): the 編集; 保存
        // replaces it with the file seen.
        const direct = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(direct);
        const directArea = direct.locator(`${IN_VIEW} [role="textbox"][aria-label="ファイル本文"]`);
        await direct.goto(`${webui.url}${editing.slice(1)}`);
        await directArea.waitFor({ timeout: SETTLE_MS });
        await expectStep(direct, { url: editing, index: 0, length: 1, navigate: [] });
        await press(direct, `${IN_VIEW} .file-editor-actions button[type="submit"]`);
        await expectStep(direct, { url: seen, index: 0, length: 1, navigate: ["replace"] });
        expect(await directArea.count()).toBe(0);
        await direct.close();
      },
      TIMEOUT_MS,
    );

    test(
      "the Timeline's filter and position: each move on the Timeline replaces the entry",
      async () => {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await installTrace(page);
        await page.goto(`${webui.url}s/${SID_A}/timeline/head`);
        await page.getByText("A の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await press(page, `a.session-main-link[href="${B}"]`);
        await page.getByText("B の答え 11").first().waitFor({ timeout: SETTLE_MS });
        await expectStep(page, {
          url: `${B}/timeline/head`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "push"],
        });
        // The session shown (A's view stays mounted, hidden).
        const shown = "main.session-view:not([hidden])";
        const badge = `${shown} .tl-toolbar-badges a.notif-badge-prompt`;

        // The badge: into the filter.
        await press(page, badge);
        await expectStep(page, {
          url: `${B}/timeline/head?filter=prompt`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "replace"],
        });
        // An item of the filter (landOn): out of the filter, onto its row.
        await page
          .locator(`${shown} [data-timeline-uuid="${rowUuid(SID_B, 6)}"]`)
          .getByText("質問 3")
          .first()
          .evaluate(clickElement);
        await expectStep(page, {
          url: `${B}/timeline/${rowUuid(SID_B, 6)}?seek=true`,
          index: 1,
          length: 2,
          navigate: ["replace"],
        });
        // The reader's own scroll to the bottom: the position is let go.
        await page.locator(`${shown} .timeline-view`).first().evaluate(scrollToBottom);
        await expectStep(page, {
          url: `${B}/timeline/head`,
          index: 1,
          length: 2,
          navigate: ["replace"],
        });
        // The Timeline tab on the filtered Timeline.
        await press(page, badge);
        await expectStep(page, {
          url: `${B}/timeline/head?filter=prompt`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "replace"],
        });
        await press(page, `a[role=tab][href="${B}/timeline/head"]`);
        await expectStep(page, {
          url: `${B}/timeline/head`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "replace"],
        });
        // The badge again, and 「TL に戻る」 (leaveFilter).
        await press(page, badge);
        await expectStep(page, {
          url: `${B}/timeline/head?filter=prompt`,
          index: 1,
          length: 2,
          navigate: ["push(prevented)", "replace"],
        });
        await page
          .locator(`${shown} .tl-wide-button`)
          .getByText("TL に戻る")
          .evaluate(clickElement);
        await expectStep(page, {
          url: `${B}/timeline/head`,
          index: 1,
          length: 2,
          navigate: ["replace"],
        });

        await press(page, "#app-back");
        await expectStep(page, {
          url: `${A}/timeline/head`,
          index: 0,
          length: 2,
          navigate: ["traverse"],
        });
        await page.close();
      },
      TIMEOUT_MS,
    );
  });
}
