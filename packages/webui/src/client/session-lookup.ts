// Whether a session nothing loaded here locates (no peer, no agents row, no
// bookmark, no opened search hit — one that ended) exists: the one place the
// webui asks it. The daemon answers, by finding the session's transcript the
// way Session Search would (DR-0021): a session is what its transcript is, so
// a sid whose transcript the daemon cannot find names nothing, and one whose
// transcript it finds is a past session to open like any other.
import { DEFAULT_TIMELINE_SEARCH } from "./store.ts";
import type { Store } from "./useStore.ts";
import type { createWsClient } from "./ws.ts";

/** How far back the lookup of an unlocated session's transcript reaches: all
 * of it. A sid names one transcript, so there is no window to narrow a search
 * to.
 *
 * Design rationale: `session_search` has no "no limit" value for
 * `mtime_within` (`<number>[mhd]`, default 5d), and a session ended long ago
 * is opened the same as one ended now; a hundred years stands for no limit.
 * The sid narrows the files before any is read (listCandidateFiles), so the
 * window costs nothing. */
export const SESSION_LOOKUP_WITHIN = "36500d";

/** "found": the daemon found the transcript, now in the store as the
 * session's search hit (`searchHit`, the hit Session Search would have opened
 * it from). "missing": the daemon found none — the sid names nothing.
 * "unknown": no answer (the socket is not open, the request failed). */
export type SessionLookup = "found" | "missing" | "unknown";

type SessionSearcher = Pick<ReturnType<typeof createWsClient>, "sessionSearch">;

const inFlight = new Map<string, Promise<SessionLookup>>();

/** Looks `sid` up with the daemon. Callers asking at once (a navigation and
 * the session's view it opens) share one request. */
export function lookUpSession(
  ws: SessionSearcher,
  store: Pick<Store, "getState" | "dispatch">,
  sid: string,
): Promise<SessionLookup> {
  const pending = inFlight.get(sid);
  if (pending) return pending;
  const lookup = ws
    .sessionSearch({ sid, mtime_within: SESSION_LOOKUP_WITHIN })
    .then((res): SessionLookup => {
      if (!res.ok) return "unknown";
      const hit = res.hits.find((candidate) => candidate.sid === sid);
      if (hit === undefined) return "missing";
      // The hit as Session Search opens it, the Timeline's search kept.
      const search = store.getState().sessionTrees.get(sid)?.timelineSearch;
      store.dispatch({
        type: "session-search/opened",
        hit,
        search: search ?? { ...DEFAULT_TIMELINE_SEARCH },
      });
      return "found";
    })
    // send() rejects while the socket isn't open (ws.ts).
    .catch((): SessionLookup => "unknown")
    .finally(() => inFlight.delete(sid));
  inFlight.set(sid, lookup);
  return lookup;
}
