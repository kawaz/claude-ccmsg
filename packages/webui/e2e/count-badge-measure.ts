// Where CountBadge's counter sits on its emoji's drawn picture, in a real
// browser (DR-0050 §3): for count-badge-flush.e2e.ts and the measurements of
// docs/findings/2026-12-02-count-badge-counter-flush.md.
//
// The picture is what the browser draws: it is read off a screenshot (device
// pixels) of the badge with everything but the emoji hidden, as the pixels
// that differ from the page's ground by more than 60 (the sum of the RGB
// differences), the counter's edges off its layout box.
//
// The fixture is two sessions put into the list, with their counts put into
// the daemon's lines on their way to the page (the unread says, the requests
// for permission, the bookmarks); nothing reaches a Claude Code session.
import * as v from "valibot";
import type { Page } from "playwright";
import {
  jsonText,
  parseWith,
  PeerInfoSchema,
  type BookmarksStreamEvent,
  type PermitStateStreamEvent,
  type SayUnreadStreamEvent,
} from "@ccmsg/protocol";
import { fixturePeers } from "./harness.ts";

export const PEERS = fixturePeers([
  { repo: "alice/one", ws: "main" },
  { repo: "alice/two", ws: "main" },
]);
/** Each session's counts: one has the 1-digit ones where the other has the
 * 2-digit ones, so each kind shows both in the Sessions rows. */
export const COUNTS = PEERS.map((peer, i) => ({
  sid: peer.sid,
  say: i === 0 ? 1 : 12,
  permit: i === 0 ? 12 : 1,
  bookmark: i === 0 ? 1 : 12,
}));

const ids = (sid: string, kind: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${sid}-${kind}-${String(i)}`);

const LineSchema = jsonText(v.looseObject({ ev: v.optional(v.string()) }));
const PeersLineSchema = jsonText(v.looseObject({ peers: v.array(PeerInfoSchema) }));

/** The daemon's line with the fixture's sessions and counts in it. */
export function withFixture(line: string): string {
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

export interface Flush {
  /** The counter's right edge − the picture's right edge, CSS px. */
  right: number;
  /** The counter's bottom edge − the picture's bottom edge, CSS px. */
  bottom: number;
  /** The badge's box (the emoji's advance) and the picture in it, from the
   * box's left and top edges, and the counter's size. */
  box: { width: number; height: number };
  picture: { left: number; right: number; top: number; bottom: number };
  counter: { width: number; height: number };
  /** Whether the box, the badge's link and what follows it stand where they
   * do with the counter taken out. */
  sameWithoutCounter: boolean;
}

/** How `box`'s counter sits on its emoji's drawn picture. */
export async function measureFlush(page: Page, box: string): Promise<Flush> {
  const MARGIN = 6;
  const laid = await page.evaluate((selector) => {
    const el = document.querySelector<HTMLElement>(selector);
    const counter = el?.querySelector<HTMLElement>(":scope > .count-badge-counter");
    if (el === null || el === undefined || counter === null || counter === undefined) return null;
    const rectOf = (node: Element | null | undefined): number[] => {
      if (node === null || node === undefined) return [];
      const r = node.getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom];
    };
    // The box, the badge's link, and the element after the link.
    const around = (): number[][] => [
      rectOf(el),
      rectOf(el.parentElement),
      rectOf(el.parentElement?.nextElementSibling),
      rectOf(el.parentElement?.parentElement?.nextElementSibling),
    ];
    const withCounter = around();
    counter.style.display = "none";
    const withoutCounter = around();
    counter.style.display = "";
    el.dataset.flushTarget = "";
    const style = document.createElement("style");
    style.id = "flush-probe";
    style.textContent =
      "* { visibility: hidden !important; } [data-flush-target] { visibility: visible !important; }";
    document.head.append(style);
    const b = el.getBoundingClientRect();
    const c = counter.getBoundingClientRect();
    return {
      box: { left: b.left, top: b.top, width: b.width, height: b.height },
      counter: { right: c.right, bottom: c.bottom, width: c.width, height: c.height },
      sameWithoutCounter: JSON.stringify(withCounter) === JSON.stringify(withoutCounter),
    };
  }, box);
  if (laid === null) throw new Error(`no counter in ${box}`);
  // On whole CSS px: an engine may round a fractional clip's origin to the
  // device pixel its own way, which would move what is read by up to a pixel.
  const clip = {
    x: Math.floor(laid.box.left) - MARGIN,
    y: Math.floor(laid.box.top) - MARGIN,
    width: Math.ceil(laid.box.width) + 2 * MARGIN + 1,
    height: Math.ceil(laid.box.height) + 2 * MARGIN + 1,
  };
  const shot = (await page.screenshot({ clip, scale: "device" })).toString("base64");
  const ink = await page.evaluate(async (png) => {
    document.getElementById("flush-probe")?.remove();
    for (const el of document.querySelectorAll<HTMLElement>("[data-flush-target]")) {
      delete el.dataset.flushTarget;
    }
    const blob = await (await fetch(`data:image/png;base64,${png}`)).blob();
    const image = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return null;
    ctx.drawImage(image, 0, 0);
    const data = ctx.getImageData(0, 0, image.width, image.height).data;
    // The ground is the clip's corner: nothing but the emoji is drawn.
    const ground = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
    let left = image.width;
    let top = image.height;
    let right = 0;
    let bottom = 0;
    for (let y = 0; y < image.height; y++) {
      for (let x = 0; x < image.width; x++) {
        const i = (y * image.width + x) * 4;
        let diff = 0;
        for (let k = 0; k < 3; k++) diff += Math.abs((data[i + k] ?? 0) - (ground[k] ?? 0));
        if (diff <= 60) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x + 1);
        bottom = Math.max(bottom, y + 1);
      }
    }
    return right === 0 ? null : { left, top, right, bottom, width: image.width };
  }, shot);
  if (ink === null) throw new Error(`nothing drawn in ${box}`);
  // Device pixels a CSS px, from the screenshot's own width.
  const scale = ink.width / clip.width;
  const picture = {
    left: clip.x + ink.left / scale - laid.box.left,
    right: clip.x + ink.right / scale - laid.box.left,
    top: clip.y + ink.top / scale - laid.box.top,
    bottom: clip.y + ink.bottom / scale - laid.box.top,
  };
  return {
    right: laid.counter.right - (laid.box.left + picture.right),
    bottom: laid.counter.bottom - (laid.box.top + picture.bottom),
    box: { width: laid.box.width, height: laid.box.height },
    picture,
    counter: { width: laid.counter.width, height: laid.counter.height },
    sameWithoutCounter: laid.sameWithoutCounter,
  };
}

/** The visible session view's part, so a session view kept mounted behind
 * it is never measured. */
const IN_VIEW = ".session-tab-panel:not([hidden])";
export const KINDS = ["say", "permit", "bookmark"] as const;
export type Kind = (typeof KINDS)[number];

export const toolbarBox = (kind: Kind): string =>
  `${IN_VIEW} .tl-toolbar-badges .notif-badge-${kind} > .count-badge`;
export const rowBox = (sid: string, kind: "say" | "permit"): string =>
  `.session-row-badges a.notif-badge-${kind}[href*="${sid}"] > .count-badge`;
