// The 🔔🔐⭐ counts in a real browser (DR-0050 §3): kawaz's `<emoji-badge>`
// as its demo has it, stopping at 99. In the Timeline toolbar and in the
// Sessions rows, a 1-digit, a 2-digit and a past-99 count show as the number
// (99 for the last), a count of 0 shows none (the number faded out), the
// number's ground is the demo's red, and the counts change neither the
// toolbar's height nor any badge's box. Each toolbar link is its emoji's
// square, and the Sessions rows' badges stand apart by the counter's
// overhang.
//
// The counts are put into the daemon's lines on their way to the page (the
// unread says, the requests for permission, the bookmarks), for sessions put
// into the list the same way; nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as v from "valibot";
import type { Browser, Page } from "playwright";
import {
  jsonText,
  parseWith,
  PeerInfoSchema,
  type BookmarksStreamEvent,
  type PermitStateStreamEvent,
  type SayUnreadStreamEvent,
} from "@ccmsg/protocol";
import {
  BROWSERS,
  E2E_TIMEOUT_MS,
  fixturePeers,
  routeDaemonLines,
  skipsEngine,
  startWebui,
  type Webui,
} from "./harness.ts";

const PEERS = fixturePeers([
  { repo: "alice/one", ws: "main" },
  { repo: "alice/two", ws: "main" },
]);
/** Each session's counts: between them every kind has 0, one digit, two
 * digits and past 99 in the toolbar, and the rows show each but 0. */
const COUNTS = PEERS.map((peer, i) => ({
  sid: peer.sid,
  say: i === 0 ? 3 : 150,
  permit: i === 0 ? 0 : 42,
  bookmark: i === 0 ? 42 : 0,
}));
const KINDS = ["say", "permit", "bookmark"] as const;
/** What the count shows: none at 0, 99 past 99. */
const shows = (count: number): string | null => (count <= 0 ? null : String(Math.min(count, 99)));

const ids = (sid: string, kind: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${sid}-${kind}-${String(i)}`);

const LineSchema = jsonText(v.looseObject({ ev: v.optional(v.string()) }));
const PeersLineSchema = jsonText(v.looseObject({ peers: v.array(PeerInfoSchema) }));

/** The daemon's line with the fixture's sessions and counts in it. */
function withFixture(line: string): string {
  const peers = parseWith(PeersLineSchema, line);
  if (peers.ok) return JSON.stringify({ ...peers.value, peers: [...peers.value.peers, ...PEERS] });
  const read = parseWith(LineSchema, line);
  if (!read.ok) return line;
  const ts = "2026-11-21T03:00:00.000Z";
  switch (read.value.ev) {
    case "say_unread": {
      const says = COUNTS.flatMap(({ sid, say }) =>
        ids(sid, "say", say).map((id) => ({ session_id: sid, tool_use_id: id, ts })),
      );
      return JSON.stringify({ ev: "say_unread", says } satisfies SayUnreadStreamEvent);
    }
    case "permit_state": {
      const unread = COUNTS.flatMap(({ sid, permit }) =>
        ids(sid, "permit", permit).map((id) => ({ session_id: sid, tool_use_id: id, ts })),
      );
      return JSON.stringify({
        ev: "permit_state",
        unread,
        granted: [],
        marks: [],
        rules: [],
      } satisfies PermitStateStreamEvent);
    }
    case "bookmarks": {
      const sessions = COUNTS.map(({ sid, bookmark }) => ({
        session_id: sid,
        uuids: ids(sid, "bookmark", bookmark),
      }));
      return JSON.stringify({ ev: "bookmarks", sessions } satisfies BookmarksStreamEvent);
    }
    default:
      return line;
  }
}

/** The visible session view's part, so a view kept mounted behind it is
 * never read. */
const IN_VIEW = ".session-tab-panel:not([hidden])";
const SETTLE_MS = 10_000;

interface Shown {
  /** The number shown, null while faded out. */
  number: string | null;
  /** The number's ground and opacity as drawn (the `::after`). */
  ground: string;
  opacity: string;
  link: { width: number; height: number };
  box: { left: number; right: number; width: number; height: number };
}

/** What each badge under `selector` shows and where it stands. */
function readBadges(page: Page, selector: string): Promise<Shown[]> {
  return page.evaluate(
    (selector) =>
      [...document.querySelectorAll(selector)].flatMap((link) => {
        const badge = link.querySelector(":scope > emoji-badge");
        if (badge === null) return [];
        const after = getComputedStyle(badge, "::after");
        const linkBox = link.getBoundingClientRect();
        const box = badge.getBoundingClientRect();
        return [
          {
            number: badge.hasAttribute("data-off") ? null : badge.getAttribute("data-display"),
            ground: after.backgroundColor,
            opacity: after.opacity,
            link: { width: linkBox.width, height: linkBox.height },
            box: { left: box.left, right: box.right, width: box.width, height: box.height },
          },
        ];
      }),
    selector,
  );
}

let webui: Webui;
beforeAll(async () => {
  webui = await startWebui();
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await webui.stop();
});

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`${engine.name()}: <emoji-badge>`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await routeDaemonLines(page, withFixture);
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "the toolbar's counts show 1 and 2 digits, 99 past 99 and none at 0, on the demo's red, each link its emoji's square",
      async () => {
        const toolbar = `${IN_VIEW} .tl-toolbar-badges`;
        const links = KINDS.map((kind) => `${toolbar} .notif-badge-${kind}`).join(", ");
        const heights: number[] = [];
        for (const counts of COUNTS) {
          await page.goto(`${webui.url}s/${counts.sid}/timeline/head`);
          const expected = KINDS.map((kind) => shows(counts[kind]));
          await page
            .locator(`${toolbar} .notif-badge-say > emoji-badge`)
            .and(page.locator(`[data-display="${expected[0] ?? ""}"]`))
            .waitFor({ timeout: SETTLE_MS });
          // The fade (the element's 200ms) settles before the opacity is read.
          await page.waitForFunction(
            (links) =>
              [...document.querySelectorAll(links)].every((link) => {
                const badge = link.querySelector("emoji-badge");
                const opacity = badge === null ? "" : getComputedStyle(badge, "::after").opacity;
                return opacity === "0" || opacity === "1";
              }),
            links,
            { timeout: SETTLE_MS },
          );
          const shown = await readBadges(page, links);
          expect(shown.map((badge) => badge.number)).toEqual(expected);
          expect(shown.map((badge) => badge.opacity)).toEqual(
            expected.map((number) => (number === null ? "0" : "1")),
          );
          for (const badge of shown) {
            expect(badge.ground).toBe("oklch(0.588 0.21 27)");
            // The link is its <emoji-badge>'s box, a square 1.25 times the
            // font size (16px here).
            expect(badge.box.width).toBeCloseTo(20, 1);
            expect(badge.box.height).toBeCloseTo(20, 1);
            expect(badge.link).toEqual({ width: badge.box.width, height: badge.box.height });
          }
          heights.push(
            await page.evaluate(
              (toolbar) =>
                document.querySelector(toolbar)?.closest(".tl-toolbar")?.getBoundingClientRect()
                  .height ?? -1,
              toolbar,
            ),
          );
        }
        // The counts change neither the toolbar's height.
        expect(new Set(heights).size).toBe(1);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "the Sessions rows' counts show 1 and 2 digits and 99 past 99, the two badges apart by the counter's overhang",
      async () => {
        await page.goto(`${webui.url}s/${COUNTS[0]?.sid ?? ""}/timeline/head`);
        for (const { sid, say, permit } of COUNTS) {
          const row = `.session-row-badges a[href*="${sid}"]`;
          await page.locator(`${row} > emoji-badge`).first().waitFor({ timeout: SETTLE_MS });
          const shown = await readBadges(page, row);
          expect(shown.map((badge) => badge.number)).toEqual(
            [say, permit].map(shows).filter((number) => number !== null),
          );
          for (const badge of shown) expect(badge.ground).toBe("oklch(0.588 0.21 27)");
          const [first, second] = shown;
          if (first !== undefined && second !== undefined) {
            const fontSize = await page.evaluate(
              (row) =>
                parseFloat(getComputedStyle(document.querySelector(row) ?? document.body).fontSize),
              row,
            );
            expect(second.box.left - first.box.right).toBeCloseTo(0.2 * fontSize, 1);
          }
        }
      },
      E2E_TIMEOUT_MS,
    );
  });
}
