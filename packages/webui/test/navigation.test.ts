import { describe, expect, test } from "bun:test";
import { defined, peerLocation } from "./helpers.ts";
import type { ReplyOf } from "@ccmsg/protocol";
import { initialState, reducer, type AppState } from "../src/client/store.ts";
import {
  initialLocatorReady,
  isAgentTimelineUrl,
  isSameTimeline,
  missingTarget,
  navigationTarget,
  recentIsValid,
  rememberTimelinePosition,
  resolveSessionRootTarget,
  sessionRootHistory,
  transcriptContainsUuid,
  unlocatedSession,
  urlWithRememberedTimelinePosition,
  withoutTimelineFilter,
  type RecentRecord,
  type RecentProbe,
} from "../src/client/navigation.ts";
import type { AgentRef, Locator } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL, parseSidebarUrl } from "../src/client/sidebar-url.ts";

function hydratedState(): AppState {
  return {
    ...initialState(),
    peersLoaded: true,
    agentsLoaded: true,
  };
}

function stateWithSession(sid = "s1", cwd = "/repo"): AppState {
  const state = hydratedState();
  return {
    ...state,
    peers: [{ sid, cwd, ...peerLocation("owner/repo", "main") }],
  };
}

function transcriptReply(lines: string[]): ReplyOf<"transcript_read"> {
  return { ok: true, sid: "s1", lines, start: 0, end: 0, size: 0 };
}

/** A probe for a restoration that must not read anything: either read fails
 * the restoration the way an unreachable daemon would. */
const unprobed: RecentProbe = {
  transcriptRead: async () => {
    throw new Error("transcript_read was not expected");
  },
  fsStatBatch: async () => {
    throw new Error("fs_stat_batch was not expected");
  },
};

function wsWithStat(result: ReplyOf<"fs_stat_batch">): RecentProbe {
  return { ...unprobed, fsStatBatch: async () => result };
}

const files = (sid: string, path: string | null = null): Locator => ({
  view: "session",
  tab: "files",
  sid,
  path,
});
const timeline = (sid: string): Locator => ({
  view: "timeline",
  tab: "timeline",
  sid,
  position: "head",
});

describe("Navigation API routing decisions", () => {
  test("session-root redirects push when moving from another resource and replace within the same session", () => {
    expect(sessionRootHistory(files("s1"), "s1")).toBe("replace");
    expect(sessionRootHistory(files("s1"), "s2")).toBe("push");
    expect(sessionRootHistory({ view: "room", room: "r1", mid: null }, "s1")).toBe("push");
  });

  test("the last visible UUID is substituted only for recent persistence, and bottom clears it back to head", () => {
    rememberTimelinePosition("position-sid", "u-42");
    expect(urlWithRememberedTimelinePosition("/s/position-sid/timeline/head", "position-sid")).toBe(
      "/s/position-sid/timeline/u-42",
    );
    rememberTimelinePosition("position-sid", "head");
    expect(urlWithRememberedTimelinePosition("/s/position-sid/timeline/head", "position-sid")).toBe(
      "/s/position-sid/timeline/head",
    );
  });

  // DR-0075 (DR-0050 §4 / §9 U10): a move on the same Timeline changes only
  // how the place is shown, so the navigate listener replaces the entry
  // (navigation-history.dom.test.ts).
  test("a move on the same Timeline is told apart from a move to another place", () => {
    const tl = (sid: string, filter?: "say" | "permit", position = "head"): Locator => ({
      view: "timeline",
      sid,
      position,
      ...(filter !== undefined ? { filter } : {}),
    });
    const agentTl = (agentId: string, position = "head"): Locator => ({
      view: "timeline",
      sid: "s1",
      position,
      agent: { agentId },
    });
    expect(isSameTimeline(tl("s1"), tl("s1", "say"))).toBe(true);
    expect(isSameTimeline(tl("s1", "say", "u-1"), tl("s1", undefined, "u-1"))).toBe(true);
    expect(isSameTimeline(tl("s1", "say"), tl("s1", "permit"))).toBe(true);
    expect(isSameTimeline(tl("s1", "say"), tl("s1", "say", "u-1"))).toBe(true);
    expect(isSameTimeline(agentTl("a1", "u-1"), agentTl("a1"))).toBe(true);
    expect(isSameTimeline(tl("s1"), tl("s2", "say"))).toBe(false);
    expect(isSameTimeline(files("s1"), tl("s1", "say"))).toBe(false);
    expect(isSameTimeline(agentTl("a1"), tl("s1"))).toBe(false);
    expect(isSameTimeline(agentTl("a1"), agentTl("a2"))).toBe(false);
  });

  test("the agents' Timelines of every kind are told apart by their own path", () => {
    const at = (agent: AgentRef, position = "head"): Locator => ({
      view: "timeline",
      sid: "s1",
      position,
      agent,
    });
    const agy = { agyid: "c-1" };
    const workflow = { runId: "r-1", agentId: "a1" };
    const teammate = { teammate: "alice" };
    expect(isSameTimeline(at(agy, "7"), at(agy))).toBe(true);
    expect(isSameTimeline(at(workflow, "u-1"), at(workflow))).toBe(true);
    expect(isSameTimeline(at(teammate, "u-1"), at(teammate))).toBe(true);
    expect(isSameTimeline(at(agy), at({ agyid: "c-2" }))).toBe(false);
    expect(isSameTimeline(at(workflow), at({ runId: "r-2", agentId: "a1" }))).toBe(false);
    expect(isSameTimeline(at(workflow), at({ agentId: "a1" }))).toBe(false);
    expect(isSameTimeline(at(teammate), at({ teammate: "bob" }))).toBe(false);
    expect(isSameTimeline(at(teammate), at(agy))).toBe(false);
  });

  // DR-0050 §9 U11: what the session was parked on is restored without the
  // filter.
  test("the recent place drops the Timeline's filter and keeps everything else", () => {
    expect(withoutTimelineFilter("/s/s1/timeline/u-1?filter=say", "http://x")).toBe(
      "/s/s1/timeline/u-1",
    );
    expect(withoutTimelineFilter("/s/s1/timeline/head?filter=permit&x=1", "http://x")).toBe(
      "/s/s1/timeline/head?x=1",
    );
    expect(withoutTimelineFilter("/s/s1/files?path=a.ts", "http://x")).toBe(
      "/s/s1/files?path=a.ts",
    );
  });

  test("existence checks wait for catalogs, then reject only missing targets", () => {
    const loading = initialState();
    expect(missingTarget(loading, files("missing"))).toBeNull();
    expect(missingTarget(loading, { view: "room", room: "missing", mid: null })).toBeNull();

    const ready = hydratedState();
    // A session nothing live names is not missing by that: it may have ended
    // and be opened as a past one. Only the daemon's lookup says a sid names
    // nothing (unlocatedSession, lookUpSession).
    expect(missingTarget(ready, files("missing"))).toBeNull();
    expect(missingTarget(stateWithSession(), files("s1"))).toBeNull();
  });

  test("a session is asked of the daemon only once the live lists are in and none of them locates it", () => {
    // Before the peers and agents rows arrive, a live session without a
    // transcript yet would read as missing: nothing is asked.
    expect(unlocatedSession(initialState(), timeline("ended"))).toBeNull();
    expect(unlocatedSession(hydratedState(), timeline("ended"))).toBe("ended");
    expect(unlocatedSession(hydratedState(), files("ended"))).toBe("ended");
    expect(unlocatedSession(hydratedState(), { view: "session-root", sid: "ended" })).toBe("ended");
    // Live, or already opened from a search hit: nothing to ask.
    expect(unlocatedSession(stateWithSession(), timeline("s1"))).toBeNull();
    const opened = reducer(hydratedState(), {
      type: "session-search/opened",
      hit: {
        sid: "ended",
        config_dir: "/home/u/.claude",
        file: "/home/u/.claude/projects/-repo/ended.jsonl",
        cwd: "/repo",
        repo: null,
        ws: null,
        latest_match_at: "2030-01-01T00:00:00.000Z",
        updated_at: "2030-01-01T00:10:00.000Z",
        size: 1,
        matches: [],
        title: "repo",
      },
      search: { queryText: "", caseSensitive: false, regex: false },
    });
    expect(unlocatedSession(opened, timeline("ended"))).toBeNull();
    // A room names no session.
    expect(unlocatedSession(hydratedState(), { view: "room", room: "r1", mid: null })).toBeNull();
  });

  // A room is known to be missing only once the daemon answered its log's
  // fetch with room_not_found: there is no room list to check against first.
  test("a room is missing once its log's fetch said so", () => {
    const room = { view: "room", room: "r9", mid: null } as const;
    const fetching = reducer(initialState(), { type: "room-history/loading", room: "r9" });
    expect(missingTarget(fetching, room)).toBeNull();
    const failed = reducer(fetching, { type: "room-history/failed", room: "r9", missing: false });
    expect(missingTarget(failed, room)).toBeNull();
    const gone = reducer(fetching, { type: "room-history/failed", room: "r9", missing: true });
    expect(missingTarget(gone, room)).toEqual({ kind: "room", id: "r9" });
  });

  test("a successful session locator clears a previous blocked-navigation error", () => {
    const failed = reducer(initialState(), {
      type: "navigation/missing",
      target: { kind: "session", id: "missing" },
    });
    const recovered = reducer(failed, {
      type: "locator/changed",
      locator: files("s1"),
      sidebar: EMPTY_SIDEBAR_URL,
    });
    expect(recovered.missingTarget).toBeNull();
    expect(recovered.currentSid).toBe("s1");
  });

  test("initial load waits for the catalog required by its locator kind", () => {
    const state = initialState();
    expect(initialLocatorReady(state, files("s1"))).toBe(false);
    expect(initialLocatorReady({ ...state, peersLoaded: true }, files("s1"))).toBe(false);
    expect(
      initialLocatorReady({ ...state, peersLoaded: true, agentsLoaded: true }, files("s1")),
    ).toBe(true);
    const room = { view: "room", room: "r1", mid: null } as const;
    expect(initialLocatorReady(state, room)).toBe(false);
    const loading = reducer(state, { type: "room-history/loading", room: "r1" });
    expect(initialLocatorReady(loading, room)).toBe(false);
    expect(
      initialLocatorReady(
        reducer(loading, { type: "room-history/loaded", room: "r1", events: [] }),
        room,
      ),
    ).toBe(true);
    expect(
      initialLocatorReady(
        reducer(loading, { type: "room-history/failed", room: "r1", missing: true }),
        room,
      ),
    ).toBe(true);
    expect(initialLocatorReady(state, { view: "room", room: null, mid: null })).toBe(true);
  });
});

describe("recent session restoration", () => {
  const recent = (url: string): RecentRecord => ({
    url,
    updatedAt: "2026-07-28T00:00:00.000Z",
  });

  test("a valid non-file recent URL is restored without probing the filesystem", async () => {
    const record = recent("/s/s1/status");
    expect(
      await recentIsValid(record, "s1", stateWithSession(), unprobed, "http://localhost"),
    ).toBe(true);
    expect(
      await resolveSessionRootTarget(
        record,
        "s1",
        stateWithSession(),
        unprobed,
        "http://localhost",
      ),
    ).toBe(record.url);
  });

  test("a missing session makes its recent URL invalid", async () => {
    expect(
      await recentIsValid(
        recent("/s/s1/status"),
        "s1",
        hydratedState(),
        unprobed,
        "http://localhost",
      ),
    ).toBe(false);
  });

  test("relative file recents are checked against the session cwd", async () => {
    let probed: string[] = [];
    const ws: RecentProbe = {
      ...unprobed,
      fsStatBatch: async (_sid, paths) => {
        probed = paths;
        return {
          ok: true,
          results: [{ kind: "contained", path: defined(paths[0], "the probed path") }],
        };
      },
    };
    const record = recent("/s/s1/files?path=src%2Fapp.ts");
    expect(await recentIsValid(record, "s1", stateWithSession(), ws, "http://localhost")).toBe(
      true,
    );
    expect(probed).toEqual(["/repo/src/app.ts"]);
  });

  test("a timeline UUID recent is valid only when the loaded transcript window contains that row", async () => {
    const record = recent("/s/s1/timeline/u-2");
    const present: RecentProbe = {
      ...unprobed,
      transcriptRead: async () => transcriptReply(['{"uuid":"u-1"}', '{"uuid":"u-2"}']),
    };
    const missing: RecentProbe = {
      ...unprobed,
      transcriptRead: async () => transcriptReply(['{"uuid":"u-1"}']),
    };

    expect(await recentIsValid(record, "s1", stateWithSession(), present, "http://localhost")).toBe(
      true,
    );
    expect(await recentIsValid(record, "s1", stateWithSession(), missing, "http://localhost")).toBe(
      false,
    );
    expect(
      await resolveSessionRootTarget(record, "s1", stateWithSession(), missing, "http://localhost"),
    ).toBe("/s/s1/timeline/head");
  });

  const agentUrls = [
    "/s/s1/timeline/agent/tm/worker",
    "/s/s1/timeline/agent/sub/a0123456789abcdef",
    "/s/s1/timeline/agent/wf/wf_0123abcd-001/a0123456789abcdef",
  ];

  test("every agent TL URL shape is recognised, and the session's own views are not", () => {
    for (const url of agentUrls) {
      expect(isAgentTimelineUrl(url, "http://localhost")).toBe(true);
    }
    for (const url of ["/s/s1/timeline/head", "/s/s1/timeline/u-2", "/s/s1/files?path=a.ts"]) {
      expect(isAgentTimelineUrl(url, "http://localhost")).toBe(false);
    }
  });

  test("an agent TL is never restored for the session root, so the sidebar always lands on the session's own timeline", async () => {
    const state = stateWithSession();
    const ws = unprobed;
    for (const url of agentUrls) {
      expect(await recentIsValid(recent(url), "s1", state, ws, "http://localhost")).toBe(false);
      expect(await resolveSessionRootTarget(recent(url), "s1", state, ws, "http://localhost")).toBe(
        "/s/s1/timeline/head",
      );
    }
    // 親セッション自身の TL は従来どおり復元対象のまま。
    expect(
      await recentIsValid(recent("/s/s1/timeline/head"), "s1", state, ws, "http://localhost"),
    ).toBe(true);
  });

  test("malformed JSONL rows cannot accidentally validate a UUID", () => {
    expect(transcriptContainsUuid(["not-json", '{"uuid":"u-1"}'], "u-2")).toBe(false);
  });

  test("a missing recent file falls back to timeline/head", async () => {
    const record = recent("/s/s1/files?path=missing.ts");
    const ws = wsWithStat({ ok: true, results: [null] });
    expect(await recentIsValid(record, "s1", stateWithSession(), ws, "http://localhost")).toBe(
      false,
    );
    expect(
      await resolveSessionRootTarget(record, "s1", stateWithSession(), ws, "http://localhost"),
    ).toBe("/s/s1/timeline/head");
  });
});

// path とサイドバーのフォームパネルの中身は 1 つの URL の別々の名前空間なので、
// 「どこを見ているか」を変える遷移でフォームの中身が消えてはいけない (DR-0021 は
// 検索結果を選んで Timeline へ移っても検索が残ることに依存している)。
describe("navigationTarget", () => {
  test("path 遷移では sb.* がそのまま引き継がれる", () => {
    expect(navigationTarget("/s/s2/timeline/head", "?sb.search=foo")).toBe(
      "/s/s2/timeline/head?sb.search=foo",
    );
  });

  test("ページ固有の query を持つ遷移先でも引き継ぐ (両者は混ざらない)", () => {
    const url = navigationTarget("/usage/stats/daily?days=7", "?sb.search=foo");
    expect(new URL(url, "http://x").searchParams.get("days")).toBe("7");
    expect(parseSidebarUrl(new URL(url, "http://x").search).search).toBe("foo");
  });

  // パネルを変える側は明示する。「閉じる」と「触らない」が同じ引数にならない
  // ように、url が sb.* を持つかどうかからは何も推測しない。
  test("sidebar を渡した側が勝つ (閉じる指定を含む)", () => {
    expect(navigationTarget("/r/room-1", "?sb.cwd=/a", EMPTY_SIDEBAR_URL)).toBe("/r/room-1");
    expect(navigationTarget("/s/s1/timeline/head", "", parseSidebarUrl("?sb.resume=x"))).toBe(
      "/s/s1/timeline/head?sb.resume=x",
    );
  });

  test("何も開いていなければ遷移先はそのまま", () => {
    expect(navigationTarget("/s/s1/files?path=a.ts", "")).toBe("/s/s1/files?path=a.ts");
  });
});
