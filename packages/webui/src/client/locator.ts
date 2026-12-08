import * as v from "valibot";
import { isStatsPeriod, periodDays, type StatsPeriod } from "./llm-stats-view.ts";
import {
  LLM_STATS_DAYS_MAX,
  LLM_STATS_DAYS_MIN,
  sessionHref,
  timelineHref,
  type TimelineFilter,
} from "@ccmsg/protocol";

// The paths a link from outside the webui is written with are protocol's
// (the daemon writes them too); the webui writes them through here as well.
export { sessionHref, timelineHref, type TimelineFilter };

export interface AgentRef {
  agentId?: string;
  runId?: string;
  teammate?: string;
  /** An agy conversation the session started (DR-0066), or one of its
   * descendants (DR-0073 §1), by its conversation id: its Timeline reads agy's
   * own transcript, not a Claude Code one. */
  agyid?: string;
}

export type SessionTab = "files" | "timeline" | "terminal" | "status";

const TIMELINE_FILTERS: readonly TimelineFilter[] = [
  "say",
  "permit",
  "bookmark",
  "prompt",
  "comment",
  "search",
];

/** `?filter=` of a session's own Timeline. Only the kinds read as one;
 * anything else, an empty value included, is no filter. */
export function parseTimelineFilter(search: string): TimelineFilter | null {
  if (/%(?![0-9a-fA-F]{2})/.test(search)) return null;
  const value = new URLSearchParams(search).get("filter");
  return TIMELINE_FILTERS.find((filter) => filter === value) ?? null;
}

/** `?seek=` of a session's own Timeline position: `true` only, as the
 * webui's other option without a value (`sb.fork_session`). */
export function parseTimelineSeek(search: string): boolean {
  if (/%(?![0-9a-fA-F]{2})/.test(search)) return false;
  return new URLSearchParams(search).get("seek") === "true";
}

/** The Files section a file was picked from when it was not the ワークスペース
 * tree (DR-0024 §3.3): the page query `section` on `/s/<sid>/files`. A pick from
 * お気に入り or 触ったファイル stays in that section — its row is the one
 * highlighted and the ワークスペース tree is left as it is — while a selection
 * without one (a tree row, a Timeline link, a typed URL) reveals the file in
 * the tree. */
export type FilesSection = "favorites" | "touched";

/** `section` of a files URL. Only the two section names read as one; anything
 * else, an empty value included, is a selection without one. */
function parseFilesSection(value: string | null): FilesSection | null {
  return value === "favorites" || value === "touched" ? value : null;
}

export type Locator =
  | { view: "room"; room: string | null; mid: number | null }
  /** Host-wide LLM credentials — the one screen that belongs to no session and
   * no room, so it sits at the URL root next to /r and /s. Quota and spend are
   * separate tabs because they answer different questions (what is left vs
   * what it cost), and the spend tab's span rides the URL too so a reload, a
   * bookmark and the back button all land on what was being read. */
  | { view: "usage"; tab: "quota" }
  /** The component catalog — every shared part of this UI rendered in its real
   * CSS, on the same host as the app it documents. It belongs to no session and
   * no room for the same reason /usage does, and it deliberately reads nothing
   * from the daemon: a catalog that needed live data could not be opened to
   * diagnose a UI that is broken because the data is wrong. */
  | { view: "catalog" }
  | { view: "usage"; tab: "stats"; period: StatsPeriod; days: number | null }
  | {
      view: "session";
      tab?: Exclude<SessionTab, "timeline">;
      sid: string;
      path: string | null;
      lineRange?: { start: number; end: number };
      from?: string;
      section?: FilesSection;
      /** `?edit=true`: the file is open in its 編集 (DR-0075). */
      edit?: true;
    }
  | {
      view: "timeline";
      tab?: "timeline";
      sid: string;
      position?: string;
      agent?: AgentRef;
      /** Only on the session's own Timeline; an agent TL never reads it. */
      filter?: TimelineFilter;
      /** `?seek=true`: read older pages until the position's row is in
       * (DR-0058 §2). Only with a position other than `head`. */
      seek?: true;
    }
  | { view: "session-root"; sid: string }
  | { view: "unknown"; pathname: string };

function tryDecode(segment: string, fallback: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return fallback;
  }
}

function decodeNonEmpty(segment: string): string | null {
  const value = tryDecode(segment, "");
  return value === "" ? null : value;
}

function sessionLocator(
  sid: string,
  tab: Exclude<SessionTab, "timeline">,
  extra: Partial<Extract<Locator, { view: "session" }>> = {},
): Extract<Locator, { view: "session" }> {
  return { view: "session", tab, sid, path: null, ...extra };
}

export function parseUrl(pathname: string, search = ""): Locator {
  if (pathname === "/" || pathname === "/index.html") {
    return { view: "room", room: null, mid: null };
  }

  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] === "catalog") {
    return segments.length === 1 ? { view: "catalog" } : { view: "unknown", pathname };
  }
  if (segments[0] === "usage") {
    if (segments.length === 1) return { view: "usage", tab: "quota" };
    if (segments[1] !== "stats" || segments.length > 3) return { view: "unknown", pathname };
    // `/usage/stats` with no span names the default rather than 404ing: it is
    // the URL someone types or trims by hand, and it has an obvious meaning.
    const period = segments.length === 2 ? DEFAULT_STATS_PERIOD : (segments[2] ?? "");
    return isStatsPeriod(period)
      ? { view: "usage", tab: "stats", period, days: parseStatsDays(search, period) }
      : { view: "unknown", pathname };
  }
  if (segments[0] === "r" && segments.length >= 2) {
    const room = decodeNonEmpty(segments[1] ?? "");
    if (!room || segments.length > 3) return { view: "unknown", pathname };
    if (segments.length === 2) return { view: "room", room, mid: null };
    const match = segments[2]?.match(/^m(\d+)$/);
    return match ? { view: "room", room, mid: Number(match[1]) } : { view: "unknown", pathname };
  }

  if (segments[0] !== "s" || segments.length < 2) {
    return { view: "unknown", pathname };
  }
  const sid = decodeNonEmpty(segments[1] ?? "");
  if (!sid) return { view: "unknown", pathname };
  if (segments.length === 2) return { view: "session-root", sid };

  const tab = segments[2];
  if (tab === "files" && segments.length === 3) {
    if (/%(?![0-9a-fA-F]{2})/.test(search)) return { view: "unknown", pathname };
    const params = new URLSearchParams(search);
    const path = params.get("path") || null;
    const range = params.get("lines")?.match(/^(\d+)-(\d+)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range ? Number(range[2]) : 0;
    const lineRange = start > 0 && end >= start ? { start, end } : undefined;
    const from = params.get("from") || undefined;
    const section = parseFilesSection(params.get("section"));
    const edit = path !== null && params.get("edit") === "true";
    return sessionLocator(sid, "files", {
      path,
      ...(lineRange ? { lineRange } : {}),
      ...(from ? { from } : {}),
      ...(section !== null ? { section } : {}),
      ...(edit ? { edit: true } : {}),
    });
  }
  if ((tab === "terminal" || tab === "status") && segments.length === 3) {
    return sessionLocator(sid, tab);
  }
  if (tab !== "timeline" || segments.length < 4) {
    return { view: "unknown", pathname };
  }

  if (segments[3] === "agent") {
    const read = parseAgentPath(segments.slice(4));
    return read === null
      ? { view: "unknown", pathname }
      : { view: "timeline", tab: "timeline", sid, position: read.position, agent: read.agent };
  }

  if (segments.length === 4) {
    const position = decodeNonEmpty(segments[3] ?? "");
    const filter = parseTimelineFilter(search);
    const seek = position !== null && position !== "head" && parseTimelineSeek(search);
    if (position) {
      return {
        view: "timeline",
        tab: "timeline",
        sid,
        position,
        ...(filter !== null ? { filter } : {}),
        ...(seek ? { seek: true } : {}),
      };
    }
  }
  return { view: "unknown", pathname };
}

/** A position on an agy conversation's Timeline: the `step_index` of a step of
 * agy's transcript, in decimal without leading zeros (DR-0073 §2, §7). */
const AgyStepPositionSchema = v.pipe(v.string(), v.regex(/^(?:0|[1-9][0-9]*)$/));

/** The segments after `/s/<sid>/timeline/agent/` (DR-0025 §7, DR-0073 §7):
 * which agent, then its position when one is written. A Claude Code agent's
 * position is a row's uuid, as the session's own Timeline's is; an agy
 * conversation's is a step's `step_index`. Null for segments of no agent's
 * Timeline. */
function parseAgentPath(segments: readonly string[]): { agent: AgentRef; position: string } | null {
  const [kind, ...rest] = segments;
  const ids = kind === "wf" ? 2 : 1;
  if (rest.length !== ids && rest.length !== ids + 1) return null;
  const decoded: string[] = [];
  for (const segment of rest) {
    const value = decodeNonEmpty(segment);
    if (value === null) return null;
    decoded.push(value);
  }
  const [first = "", second = ""] = decoded;
  const position = decoded[ids] ?? "head";
  switch (kind) {
    case "tm":
      return { agent: { teammate: first }, position };
    case "sub":
      return { agent: { agentId: first }, position };
    case "wf":
      return { agent: { runId: first, agentId: second }, position };
    case "agy":
      return position === "head" || v.is(AgyStepPositionSchema, position)
        ? { agent: { agyid: first }, position }
        : null;
    default:
      return null;
  }
}

/** `?days=N` off the spend URL — present only when the reader typed a window
 * other than the span's own. Out-of-range, non-numeric and "same as the
 * default" all collapse to null: the first two because 404-ing a hand-edited
 * number would throw away a page that reads fine on the default, the third so
 * one window has one URL rather than two that render identically. */
function parseStatsDays(search: string, period: StatsPeriod): number | null {
  if (/%(?![0-9a-fA-F]{2})/.test(search)) return null;
  const raw = new URLSearchParams(search).get("days");
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const days = Number(raw);
  if (days < LLM_STATS_DAYS_MIN || days > LLM_STATS_DAYS_MAX) return null;
  return days === periodDays(period) ? null : days;
}

export function anchorId(roomId: string, mid: number): string {
  return `msg-${roomId}-${mid}`;
}

export function messageHref(roomId: string, mid: number): string {
  return `${roomHref(roomId)}/m${mid}`;
}

export function roomHref(roomId: string): string {
  return `/r/${encodeURIComponent(roomId)}`;
}

/** The span the spend tab opens on when the URL names none: a month of days,
 * the finest view and the one a spend question usually starts from. */
export const DEFAULT_STATS_PERIOD: StatsPeriod = "daily";

export function usageHref(): string {
  return "/usage";
}

export function catalogHref(): string {
  return "/catalog";
}

/** Always spells the span out, even the default one, so what is on screen and
 * what is in the address bar cannot disagree after a reload. `days` appears
 * only when it differs from the span's own window — the bare URL is what
 * picking a span produces, and that is also what resets it. */
export function usageStatsHref(
  period: StatsPeriod = DEFAULT_STATS_PERIOD,
  days?: number | null,
): string {
  const base = `/usage/stats/${period}`;
  return days === undefined || days === null || days === periodDays(period)
    ? base
    : `${base}?days=${days}`;
}

export function filesHref(sid: string): string {
  return `${sessionHref(sid)}/files`;
}

/** The optional page queries of a files URL, each independent of the others. */
export interface FileHrefOptions {
  lineRange?: { start: number; end: number } | null;
  /** The markdown document the link was followed from. */
  from?: string | null;
  section?: FilesSection | null;
  /** The place inside the file to go to, written after `#` as it is given
   * (a link's own fragment, already in a URL's spelling). */
  fragment?: string | null;
  /** The file open in its 編集 (`?edit=true`). */
  edit?: boolean;
}

export function fileHref(sid: string, path: string, options: FileHrefOptions = {}): string {
  const { lineRange, from, section, fragment, edit } = options;
  const params = new URLSearchParams();
  params.set("path", path);
  if (lineRange) params.set("lines", `${lineRange.start}-${lineRange.end}`);
  if (from) params.set("from", from);
  if (section) params.set("section", section);
  if (edit) params.set("edit", "true");
  const href = `${filesHref(sid)}?${params.toString()}`;
  return fragment ? `${href}#${fragment}` : href;
}

export function terminalHref(sid: string): string {
  return `${sessionHref(sid)}/terminal`;
}

export function statusHref(sid: string): string {
  return `${sessionHref(sid)}/status`;
}

/** The Timeline of agent `ref` of session `sid`, at `position` (`head`, or a
 * row's uuid for a Claude Code agent and a step's `step_index` for an agy
 * conversation, DR-0073 §7): the position goes last in the path, and `head`
 * is the path without one. */
export function agentTimelineHref(sid: string, ref: AgentRef, position = "head"): string {
  const base = `${sessionHref(sid)}/timeline/agent`;
  const at = position === "head" ? "" : `/${encodeURIComponent(position)}`;
  if (ref.teammate !== undefined) return `${base}/tm/${encodeURIComponent(ref.teammate)}${at}`;
  if (ref.agyid !== undefined) return `${base}/agy/${encodeURIComponent(ref.agyid)}${at}`;
  if (ref.agentId !== undefined) {
    const agent = encodeURIComponent(ref.agentId);
    return ref.runId !== undefined
      ? `${base}/wf/${encodeURIComponent(ref.runId)}/${agent}${at}`
      : `${base}/sub/${agent}${at}`;
  }
  return timelineHref(sid, position);
}

/** The Timeline at `position`: the session's own (with its `filter` and
 * `seek`) or agent `agent`'s. An agent's Timeline has neither a filter nor
 * `seek` (DR-0025 §7, DR-0073 §8). */
export function positionHref(
  sid: string,
  agent: AgentRef | null,
  position: string,
  filter: TimelineFilter | null = null,
  seek = false,
): string {
  return agent === null
    ? timelineHref(sid, position, filter, seek)
    : agentTimelineHref(sid, agent, position);
}
