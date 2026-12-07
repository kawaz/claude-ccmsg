// The daemon's one reading of each session's jsonl (DR-0045 §2 / §3 / §5).
// Its lines go to the webui tabs that follow the session's Timeline
// (`transcript_subscribe`, as `ev:"transcript"`) and to the daemon's own
// folds of it (Status, the API error, the last user input).
//
// An agent's Timeline (a subagent's, a workflow agent's or a teammate's,
// DR-0025 §4) is followed the same way: a tab that follows it has a relay of
// the agent's jsonl, read on when the module pushes rows carrying that
// agent's id, with the same wait for rows not written yet. Such a relay has
// tabs and no folds, and lives while a tab follows it.
//
// The file is read when the session's hooks module pushes the rows that went
// into its conversation (`transcript_push`), and nothing watches it. A session
// is live while its module has a run named (`module_hello`, or an earlier
// module's `sidecar_hello`): then its folds
// exist, and are caught up by one read of the file from its first byte. A
// session with no module has neither folds nor a live Timeline; its transcript
// is read with `transcript_read` and session_status's one-shot read.
//
// A row goes in before its line is written: Claude Code writes the lines of
// one API response when its stream ends, while each content block goes in as
// it completes (docs/findings/2026-11-05-relay-gave-up.md). So a push whose
// rows are not in the file yet reads the file again at short intervals until
// they are, and past RELAY_WAIT_MS reads it once more and stops waiting. A
// block followed by a long one is written only past that wait; its line is
// read with the next push (the response's last block), from where the
// reading stopped, so the wait running out loses nothing.
import * as fs from "node:fs";
import { type AgentTranscriptRef, ErrorCode } from "@ccmsg/protocol";
import { agentIdOfTranscript, resolveAgentTranscript } from "./agent-transcripts.ts";
import { type TurnSlice, turnSlice } from "./event-loop.ts";
import {
  extractEntryTimestamp,
  readCompleteLines,
  resolveConnectedTranscript,
  scanTranscriptLines,
  type SessionLookup,
  type TranscriptConn,
  type TranscriptLog,
  type TranscriptResult,
} from "./transcript.ts";
import type { TraceWriter } from "./trace.ts";
import { wireLine } from "./wire-line.ts";

/** How long a push waits for its rows to be written to the jsonl. */
export const RELAY_WAIT_MS = 5000;
/** How often the file is read again while a push waits. */
export const RELAY_RETRY_MS = 50;
/** How many catch-up reads run at once (DR-0029 「長い走査は時間で譲る」).
 * Each running read holds the event loop for up to a slice per turn, and
 * the turns of the reads under way come back to back, so the loop is held
 * for up to this many slices at a time; the reads are CPU on the one
 * thread, so running more at once does not end them sooner. */
export const CATCH_UP_LIMIT = 2;

/** One of the daemon's folds of a live session's lines. The relay hands it
 * every complete line of the session's jsonl once, in file order: from the
 * first byte at each `restart`, then each read's lines as pushes bring them. */
export interface LineFold {
  /** The reading starts over from the first byte of `file` (the session
   * became live, its file was replaced, or what the fold is classified
   * against moved): what was folded no longer describes it. `file` is
   * undefined while the session names no transcript yet. */
  restart(file: string | undefined): void;
  /** The next complete line. */
  take(line: string): void;
  /** The lines taken so far are all there is for now: the catch-up read
   * reached its end, or a push's read did. */
  settle(): void;
  /** The session is no longer live: nothing more comes. */
  close(): void;
}

/** Makes a live session's fold of one kind. */
export type LineFoldFactory = (sid: string) => LineFold;

interface FileIdentity {
  ino: number;
  birthtimeMs: number;
}

/** The agent transcript a relay reads, for an agent's Timeline: as the tabs
 * named it (`ref`, which its events carry back), and the id its file names
 * (`agentId`), which the rows the module pushes for it carry. */
interface RelayAgent {
  ref: AgentTranscriptRef;
  agentId: string;
}

/** Where the reading of one session's jsonl (or one of its agents') stands,
 * and who follows it. */
interface Relay {
  sid: string;
  /** Null for the session's own transcript. */
  agent: RelayAgent | null;
  /** Undefined while the session names no transcript (none written yet). */
  file: string | undefined;
  /** Byte offset up to which complete lines have been read. */
  end: number;
  /** The file's identity as of the last read; undefined while the file has
   * not been seen. A path that names another file (rewrite, replacement)
   * starts the reading over at its end, as a shrink does. Three belts: the
   * inode, the birthtime (ext4 hands an unlink+recreate the freed inode),
   * and having seen the path missing. */
  identity: FileIdentity | undefined;
  sawMissing: boolean;
  subscribers: Set<TranscriptConn>;
  /** The session's folds while it is live; null while it is not. */
  folds: LineFold[] | null;
  /** The uuids of the rows read off the file: a push of a row already read
   * (the catch-up read got there first, or compaction pushes the rows it
   * keeps again under their uuids) waits for nothing. */
  read: Set<string>;
  /** Pushed rows whose lines have not been read yet. */
  waiting: Set<string>;
  /** The wait for `waiting`, while there is one. */
  retry: ReturnType<typeof setTimeout> | null;
  /** The catch-up read in flight; pushes meanwhile only add to `waiting`. */
  catchUp: Promise<void> | null;
  /** What waits for the catch-up in flight to land (relayAfterCatchUp), in
   * the order it was asked for. */
  held: (() => void)[];
  /** Bumped per catch-up: one superseded by a later one stops handing lines
   * on. */
  catchUpGen: number;
}

/** A catch-up read waiting for its turn to run. */
interface CatchUpTicket {
  /** The bytes it reads, which is what it costs. */
  bytes: number;
  /** The order it was asked for in, among reads of the same size. */
  seq: number;
  start: () => void;
}

/** The catch-up reads under way (at most CATCH_UP_LIMIT) and those waiting,
 * smallest first: every read lands after the reads that ran before it, so
 * the shorter go first and do not wait for the longer (DR-0029: short jobs are not to be
 * caught behind long ones). A burst asked for in one go (the sessions that
 * became live together) is ordered as a whole before any of it starts. */
interface CatchUpQueue {
  running: number;
  waiting: CatchUpTicket[];
  seq: number;
  dispatchQueued: boolean;
}

/** The relay's log: `debug` for a wait that ran out, which is how a long
 * response's earlier blocks always end and is only there to line events up
 * when looking into one; `warn` for what waited for a catch-up and failed
 * when it ran. */
export interface RelayLog extends TranscriptLog {
  debug(msg: string): void;
  warn(msg: string): void;
}

export interface TranscriptRelayStore {
  /** By relayKey: the session's own relay under its sid. */
  relays: Map<string, Relay>;
  foldFactories: readonly LineFoldFactory[];
  log: RelayLog;
  trace?: TraceWriter;
  /** The clock, for tests. */
  now: () => number;
  /** A catch-up read's hold on the event loop, for tests. */
  slice: () => TurnSlice;
  /** The catch-up reads of every relay: those under way and those waiting. */
  catchUps: CatchUpQueue;
}

export function createTranscriptRelayStore(
  log: RelayLog,
  options: {
    trace?: TraceWriter;
    folds?: readonly LineFoldFactory[];
    now?: () => number;
    slice?: () => TurnSlice;
  } = {},
): TranscriptRelayStore {
  return {
    relays: new Map(),
    foldFactories: options.folds ?? [],
    log,
    ...(options.trace !== undefined ? { trace: options.trace } : {}),
    now: options.now ?? Date.now,
    slice: options.slice ?? (() => turnSlice()),
    catchUps: { running: 0, waiting: [], seq: 0, dispatchQueued: false },
  };
}

/** Start the waiting catch-up reads while fewer than CATCH_UP_LIMIT run,
 * once what is asked for in this turn has been queued. */
function dispatchCatchUps(store: TranscriptRelayStore): void {
  const queue = store.catchUps;
  if (queue.dispatchQueued) return;
  queue.dispatchQueued = true;
  queueMicrotask(() => {
    queue.dispatchQueued = false;
    while (queue.running < CATCH_UP_LIMIT) {
      const next = queue.waiting.shift();
      if (next === undefined) return;
      queue.running += 1;
      next.start();
    }
  });
}

/** Resolves when a catch-up read of `bytes` may run; the caller ends its
 * turn with endCatchUpTurn. */
function catchUpTurn(store: TranscriptRelayStore, bytes: number): Promise<void> {
  const queue = store.catchUps;
  const turn = Promise.withResolvers<void>();
  const ticket: CatchUpTicket = { bytes, seq: queue.seq++, start: turn.resolve };
  const at = queue.waiting.findIndex(
    (other) => other.bytes > bytes || (other.bytes === bytes && other.seq > ticket.seq),
  );
  if (at < 0) queue.waiting.push(ticket);
  else queue.waiting.splice(at, 0, ticket);
  dispatchCatchUps(store);
  return turn.promise;
}

function endCatchUpTurn(store: TranscriptRelayStore): void {
  store.catchUps.running -= 1;
  dispatchCatchUps(store);
}

/** The agent named by a request's `agent_id` / `run_id` / `teammate`, with
 * only the fields it gave; null when it names none (the session's own
 * transcript). */
export function agentRefOf(fields: AgentTranscriptRef): AgentTranscriptRef | null {
  const ref: AgentTranscriptRef = {
    ...(fields.agent_id !== undefined ? { agent_id: fields.agent_id } : {}),
    ...(fields.run_id !== undefined ? { run_id: fields.run_id } : {}),
    ...(fields.teammate !== undefined ? { teammate: fields.teammate } : {}),
  };
  return Object.keys(ref).length > 0 ? ref : null;
}

/** The key of the relay of `sid`'s own transcript (its sid), or of the agent
 * transcript `ref` names. A sid holds no NUL, so the two never meet. */
function relayKey(sid: string, ref: AgentTranscriptRef | null): string {
  if (ref === null) return sid;
  return [sid, ref.agent_id ?? "", ref.run_id ?? "", ref.teammate ?? ""].join("\u0000");
}

function keyOf(relay: Relay): string {
  return relayKey(relay.sid, relay.agent?.ref ?? null);
}

/** The uuids of `line`'s rows: the jsonl line's `"uuid"` key. A string in
 * the row's content holds its quotes escaped, so it does not match. */
function uuidsOf(line: string): string[] {
  return [...line.matchAll(/"uuid":"([^"]+)"/gu)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
}

function send(
  store: TranscriptRelayStore,
  relay: Relay,
  payload: { lines: string[]; start: number; end: number; size: number },
): void {
  if (relay.subscribers.size === 0) return;
  const line = wireLine({ ev: "transcript", sid: relay.sid, ...relay.agent?.ref, ...payload });
  const entryTs = extractEntryTimestamp(payload.lines);
  let subscriber = 0;
  for (const conn of relay.subscribers) {
    void store.trace?.write({
      comp: "daemon",
      edge: "out",
      kind: "wire_write",
      sid: relay.sid,
      start: payload.start,
      end: payload.end,
      size: payload.size,
      ...(entryTs ? { entry_ts: entryTs } : {}),
      subscriber: subscriber++,
    });
    conn.write(line);
  }
}

function statOf(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
}

function identityOf(stat: fs.Stats): FileIdentity {
  return { ino: stat.ino, birthtimeMs: stat.birthtimeMs };
}

/** Whether `stat` names another file than the one read so far. */
function isReplaced(relay: Relay, stat: fs.Stats): boolean {
  const seen = relay.identity;
  if (seen === undefined) return false;
  return (
    stat.ino !== seen.ino ||
    relay.sawMissing ||
    (stat.birthtimeMs > 0 && seen.birthtimeMs > 0 && stat.birthtimeMs !== seen.birthtimeMs)
  );
}

/** Read the file on from `relay.end` and hand the lines to the tabs and the
 * folds. A file that shrank or was replaced starts over at its end: the tabs
 * are told with an empty event that carries the new size (DR-0009), and the
 * folds catch up with the new file. */
function readOn(store: TranscriptRelayStore, relay: Relay, cause: "push" | "retry"): void {
  if (relay.catchUp !== null || relay.file === undefined) return;
  const file = relay.file;
  const stat = statOf(file);
  if (stat === undefined) {
    if (relay.identity !== undefined) relay.sawMissing = true;
    return;
  }
  if (isReplaced(relay, stat) || stat.size < relay.end) {
    relay.identity = identityOf(stat);
    relay.sawMissing = false;
    relay.end = stat.size;
    relay.waiting.clear();
    relay.read.clear();
    send(store, relay, { lines: [], start: stat.size, end: stat.size, size: stat.size });
    startCatchUp(store, relay);
    return;
  }
  relay.identity = identityOf(stat);
  if (stat.size === relay.end) return;
  let read: { lines: string[]; end: number };
  try {
    read = readCompleteLines(file, relay.end, stat.size);
  } catch (e) {
    store.log.error(`transcript relay: read failed sid=${relay.sid}: ${String(e)}`);
    return;
  }
  if (read.lines.length === 0) return;
  const start = relay.end;
  void store.trace?.write({
    comp: "daemon",
    edge: "out",
    kind: "transcript_read",
    sid: relay.sid,
    start,
    end: read.end,
    size: stat.size,
    bytes: read.end - start,
    lines: read.lines.length,
    source: cause,
  });
  relay.end = read.end;
  for (const line of read.lines) {
    for (const uuid of uuidsOf(line)) {
      relay.waiting.delete(uuid);
      relay.read.add(uuid);
    }
  }
  send(store, relay, { lines: read.lines, start, end: read.end, size: stat.size });
  for (const fold of relay.folds ?? []) {
    for (const line of read.lines) fold.take(line);
    fold.settle();
  }
}

function stopWaiting(relay: Relay): void {
  if (relay.retry !== null) clearTimeout(relay.retry);
  relay.retry = null;
}

/** Read again shortly while rows wait, up to the deadline, where the file is
 * read a last time and the wait ends. */
function waitForRows(store: TranscriptRelayStore, relay: Relay): void {
  if (relay.waiting.size === 0) {
    stopWaiting(relay);
    return;
  }
  if (relay.retry !== null) return;
  const deadline = store.now() + RELAY_WAIT_MS;
  const tick = (): void => {
    relay.retry = null;
    readOn(store, relay, "retry");
    // A catch-up the read started resumes the wait when it lands.
    if (relay.waiting.size === 0 || relay.catchUp !== null) return;
    if (store.now() >= deadline) {
      store.log.debug(
        `transcript relay: gave up waiting sid=${relay.sid} rows=${String(relay.waiting.size)} after ${String(RELAY_WAIT_MS)}ms uuids=${[...relay.waiting].join(",")}`,
      );
      relay.waiting.clear();
      return;
    }
    relay.retry = setTimeout(tick, RELAY_RETRY_MS);
  };
  relay.retry = setTimeout(tick, RELAY_RETRY_MS);
}

/** Fold `relay`'s file from its first byte up to where the reading stands,
 * then read on for what was pushed meanwhile. The tabs get none of the
 * catch-up: they read what was on disk with transcript_read. */
function startCatchUp(store: TranscriptRelayStore, relay: Relay): void {
  const folds = relay.folds;
  if (folds === null) return;
  stopWaiting(relay);
  relay.catchUpGen += 1;
  const gen = relay.catchUpGen;
  const file = relay.file;
  const end = relay.end;
  for (const fold of folds) fold.restart(file);
  const current = (): boolean => gen === relay.catchUpGen && relay.folds === folds;
  const scan = async (): Promise<void> => {
    let failed = false;
    if (file !== undefined && end > 0) {
      await catchUpTurn(store, end);
      try {
        // One superseded while it waited reads nothing; one superseded while
        // it reads stops there, leaving its turn to the next.
        await scanTranscriptLines(
          file,
          end,
          (line) => {
            for (const uuid of uuidsOf(line)) relay.read.add(uuid);
            for (const fold of folds) fold.take(line);
          },
          { slice: store.slice(), stopped: () => !current() },
        );
      } catch (e) {
        failed = true;
        store.log.error(`transcript relay: catch-up failed sid=${relay.sid}: ${String(e)}`);
      } finally {
        endCatchUpTurn(store);
      }
    }
    if (!current()) return;
    relay.catchUp = null;
    for (const fold of folds) fold.settle();
    for (const uuid of relay.read) relay.waiting.delete(uuid);
    // What was read up to here is the file as it stood: the held run against
    // it before the reading goes on to the lines written since.
    if (failed) dropHeld(store, relay, "the catch-up failed");
    else runHeld(store, relay);
    readOn(store, relay, "push");
    waitForRows(store, relay);
  };
  // Held before the scan starts: a scan with nothing to read lands within
  // this call. Nothing awaits it on the push path, so it must not be able to
  // reject: an unhandled rejection would take the daemon down over one fold.
  const landed = Promise.withResolvers<void>();
  relay.catchUp = landed.promise;
  void scan()
    .catch((e: unknown) => {
      if (current()) {
        relay.catchUp = null;
        dropHeld(store, relay, "the catch-up failed");
      }
      store.log.error(`transcript relay: catch-up failed sid=${relay.sid}: ${String(e)}`);
    })
    .finally(landed.resolve);
}

/** Run what waited for `relay`'s catch-up, in order. One that fails is
 * logged and the rest still run: each is its own push's (a speech, a tab
 * told), and the landing goes on to read the file after them, which one
 * push's failure must not stop for the session's Timeline. */
function runHeld(store: TranscriptRelayStore, relay: Relay): void {
  for (const act of relay.held.splice(0)) {
    try {
      act();
    } catch (e) {
      store.log.warn(
        `transcript relay: what waited for the catch-up failed sid=${relay.sid}: ${String(e)}`,
      );
    }
  }
}

/** Drop what waits for `relay`'s catch-up, which will not land on the whole
 * file (`why`): what it read is not all there is, so what was held cannot be
 * told against it, and it is not left to run on a later landing. */
function dropHeld(store: TranscriptRelayStore, relay: Relay, why: string): void {
  const dropped = relay.held.splice(0).length;
  if (dropped === 0) return;
  store.log.info(
    `transcript relay: dropped ${String(dropped)} held for the catch-up sid=${relay.sid}: ${why}`,
  );
}

/** A relay of `sid`'s file from its end now; from its first byte when the
 * session names no file yet or the file is not written yet. */
function openRelay(sessions: SessionLookup, sid: string): Relay {
  const resolved = resolveConnectedTranscript(sessions, sid);
  return openRelayOf(sid, null, resolved.ok ? resolved.file : undefined);
}

/** A relay of `file` from its end now. */
function openRelayOf(sid: string, agent: RelayAgent | null, file: string | undefined): Relay {
  const stat = file !== undefined ? statOf(file) : undefined;
  return {
    sid,
    agent,
    file,
    end: stat?.size ?? 0,
    identity: stat !== undefined ? identityOf(stat) : undefined,
    sawMissing: false,
    subscribers: new Set(),
    folds: null,
    read: new Set(),
    waiting: new Set(),
    retry: null,
    catchUp: null,
    held: [],
    catchUpGen: 0,
  };
}

function relayOf(store: TranscriptRelayStore, sessions: SessionLookup, sid: string): Relay {
  const held = store.relays.get(sid);
  if (held !== undefined) return held;
  const relay = openRelay(sessions, sid);
  store.relays.set(sid, relay);
  return relay;
}

function dropIfUnused(store: TranscriptRelayStore, relay: Relay): void {
  if (relay.subscribers.size > 0 || relay.folds !== null) return;
  stopWaiting(relay);
  store.relays.delete(keyOf(relay));
}

/** Make the live sessions exactly `sids` (those whose module has a run
 * named, DR-0045 §3): a session that became live gets its folds and catches
 * up with its file, one that is no longer live closes them. */
export function syncLiveRelays(
  store: TranscriptRelayStore,
  sessions: SessionLookup,
  sids: Iterable<string>,
): void {
  const wanted = new Set(sids);
  for (const relay of store.relays.values()) {
    if (relay.folds === null || wanted.has(relay.sid)) continue;
    const folds = relay.folds;
    relay.folds = null;
    relay.catchUp = null;
    dropHeld(store, relay, "the session is no longer live");
    relay.read.clear();
    for (const fold of folds) fold.close();
    dropIfUnused(store, relay);
  }
  for (const sid of wanted) {
    const relay = relayOf(store, sessions, sid);
    if (relay.folds !== null) continue;
    relay.folds = store.foldFactories.map((make) => make(sid));
    startCatchUp(store, relay);
  }
}

/** Fold `sid`'s file again from its first byte: what its folds are
 * classified against moved (a re-hello with another cwd or repo root). */
export function relayRefold(store: TranscriptRelayStore, sid: string): void {
  const relay = store.relays.get(sid);
  if (relay !== undefined) startCatchUp(store, relay);
}

/** Resolves once `sid`'s catch-up read, and any that superseded it, landed. */
export async function relayCaughtUp(store: TranscriptRelayStore, sid: string): Promise<void> {
  for (;;) {
    const pending = store.relays.get(sid)?.catchUp ?? null;
    if (pending === null) return;
    await pending;
  }
}

/** Resolves once every catch-up read started so far landed. */
export async function relaysCaughtUp(store: TranscriptRelayStore): Promise<void> {
  await Promise.all([...store.relays.keys()].map((sid) => relayCaughtUp(store, sid)));
}

/** Follow `sid`'s Timeline on `conn`, from where the reading stands, so what
 * is already on disk is not sent again (the tab read it with
 * transcript_read). The session must be connected with a transcript it
 * named in its hello. */
export function relaySubscribe(
  store: TranscriptRelayStore,
  sessions: SessionLookup,
  sid: string,
  conn: TranscriptConn,
): TranscriptResult<{ sid: string; size: number }> {
  const resolved = resolveConnectedTranscript(sessions, sid);
  if (!resolved.ok) return resolved;
  if (statOf(resolved.file) === undefined) {
    return { ok: false, code: ErrorCode.not_found, msg: `transcript not readable: ${sid}` };
  }
  const relay = relayOf(store, sessions, sid);
  if (relay.file !== resolved.file) retarget(store, relay, resolved.file);
  relay.subscribers.add(conn);
  return { ok: true, data: { sid, size: relay.end } };
}

/** Follow on `conn` the Timeline of `sid`'s agent that `ref` names, from
 * where the reading of the agent's file stands, as relaySubscribe does for
 * the session's own. The agent's file is resolved as transcript_read
 * resolves it (DR-0025 §4 / §5): the session must be connected with a
 * transcript it named, and the agent's file must lie inside the session's
 * directory. Resolves without following anything when `stillOpen` says the
 * connection closed while the file was being resolved. */
export async function relaySubscribeAgent(
  store: TranscriptRelayStore,
  sessions: SessionLookup,
  sid: string,
  ref: AgentTranscriptRef,
  conn: TranscriptConn,
  stillOpen: () => boolean,
): Promise<TranscriptResult<{ sid: string; size: number }>> {
  const session = resolveConnectedTranscript(sessions, sid);
  if (!session.ok) return session;
  const resolved = await resolveAgentTranscript(session.file, {
    agentId: ref.agent_id,
    runId: ref.run_id,
    teammate: ref.teammate,
  });
  if (!resolved.ok) return resolved;
  const key = relayKey(sid, ref);
  let relay = store.relays.get(key);
  if (relay === undefined) {
    relay = openRelayOf(sid, { ref, agentId: agentIdOfTranscript(resolved.file) }, resolved.file);
    store.relays.set(key, relay);
  } else if (relay.file !== resolved.file) {
    // A teammate's name resolves to its newest transcript, which a later
    // teammate of the same name replaces.
    relay.agent = { ref, agentId: agentIdOfTranscript(resolved.file) };
    retarget(store, relay, resolved.file);
  }
  if (stillOpen()) relay.subscribers.add(conn);
  else dropIfUnused(store, relay);
  return { ok: true, data: { sid, size: relay.end } };
}

/** Stop following on `conn` the Timeline of `sid`, or of the agent of `sid`
 * that `ref` names. */
export function relayUnsubscribe(
  store: TranscriptRelayStore,
  sid: string,
  conn: TranscriptConn,
  ref: AgentTranscriptRef | null = null,
): void {
  const relay = store.relays.get(relayKey(sid, ref));
  if (relay === undefined) return;
  relay.subscribers.delete(conn);
  dropIfUnused(store, relay);
}

/** A Timeline a connection followed: the session's own (`agent` null) or an
 * agent's. */
export interface FollowedTimeline {
  sid: string;
  agent: AgentTranscriptRef | null;
}

/** Forget `conn` everywhere (its connection closed). Returns the Timelines it
 * followed. */
export function relayUnsubscribeAll(
  store: TranscriptRelayStore,
  conn: TranscriptConn,
): FollowedTimeline[] {
  const left: FollowedTimeline[] = [];
  for (const relay of store.relays.values()) {
    if (!relay.subscribers.delete(conn)) continue;
    left.push({ sid: relay.sid, agent: relay.agent?.ref ?? null });
    dropIfUnused(store, relay);
  }
  return left;
}

/** How many connections follow the Timeline of `sid`, or of the agent of
 * `sid` that `ref` names, now. */
export function relaySubscriberCount(
  store: TranscriptRelayStore,
  sid: string,
  ref: AgentTranscriptRef | null = null,
): number {
  return store.relays.get(relayKey(sid, ref))?.subscribers.size ?? 0;
}

/** `sid`'s module pushed rows of its main thread's conversation (`uuids`):
 * read the jsonl on, and wait for the rows not read yet. Nothing to do for a
 * session that is not live and that no tab follows. */
export function relayPushed(
  store: TranscriptRelayStore,
  sessions: SessionLookup,
  sid: string,
  uuids: readonly string[],
): void {
  const relay = store.relays.get(sid);
  if (relay === undefined) return;
  let named = false;
  if (relay.file === undefined) {
    // The first prompt writes the transcript the session could not name yet.
    const resolved = resolveConnectedTranscript(sessions, sid);
    if (resolved.ok) {
      relay.file = resolved.file;
      named = true;
    }
  }
  for (const uuid of uuids) if (!relay.read.has(uuid)) relay.waiting.add(uuid);
  if (named && relay.folds !== null) {
    // The folds restarted with no file to fold: start them over on this one.
    // Nothing is read yet, so the catch-up lands at once and reads on.
    startCatchUp(store, relay);
    return;
  }
  if (relay.catchUp !== null) return;
  readOn(store, relay, "push");
  waitForRows(store, relay);
}

/** `sid`'s module pushed rows of its agent `agentId`'s conversation
 * (`uuids`): read on the agent's jsonl for the tabs that follow its
 * Timeline, and wait for the rows not read yet, as relayPushed does for the
 * session's own. Nothing to do when no tab follows that agent. */
export function relayPushedToAgent(
  store: TranscriptRelayStore,
  sid: string,
  agentId: string,
  uuids: readonly string[],
): void {
  for (const relay of store.relays.values()) {
    if (relay.sid !== sid || relay.agent?.agentId !== agentId) continue;
    for (const uuid of uuids) if (!relay.read.has(uuid)) relay.waiting.add(uuid);
    readOn(store, relay, "push");
    waitForRows(store, relay);
  }
}

/** Run `act` once what `sid`'s file holds is known as read (relayHasRead):
 * now, unless a catch-up read is under way, whose reading so far is only part
 * of the file. Then `act` runs when it lands, after the catch-up and any that
 * superseded it read the file to where it stood, and before the reading goes
 * on to the lines written since; what waits runs in the order it was asked
 * for, and one that throws is logged without stopping the rest or the reading
 * on. A catch-up that fails, and a session that is no longer live, drop what
 * waits for theirs. Run now, `act` throws to the caller. */
export function relayAfterCatchUp(store: TranscriptRelayStore, sid: string, act: () => void): void {
  const relay = store.relays.get(sid);
  if (relay === undefined || relay.catchUp === null) {
    act();
    return;
  }
  relay.held.push(act);
}

/** Whether `sid`'s row `uuid` has been read off its file: the catch-up or a
 * push's read got to it, so the row is not new. */
export function relayHasRead(store: TranscriptRelayStore, sid: string, uuid: string): boolean {
  return store.relays.get(sid)?.read.has(uuid) === true;
}

/** Follow `file` for `relay` from its end now: the tabs are told with an
 * empty event that carries its size, and the folds catch up with it. */
function retarget(store: TranscriptRelayStore, relay: Relay, file: string): void {
  stopWaiting(relay);
  const stat = statOf(file);
  relay.file = file;
  relay.end = stat?.size ?? 0;
  relay.identity = stat !== undefined ? identityOf(stat) : undefined;
  relay.sawMissing = false;
  relay.waiting.clear();
  relay.read.clear();
  send(store, relay, { lines: [], start: relay.end, end: relay.end, size: relay.end });
  startCatchUp(store, relay);
}

/** `sid` named another transcript in a hello (DR-0009 §5). */
export function relayRetarget(store: TranscriptRelayStore, sid: string, file: string): void {
  const relay = store.relays.get(sid);
  if (relay === undefined || relay.file === file) return;
  retarget(store, relay, file);
}

/** Stop every wait and close every fold (daemon shutdown). */
export function stopAllRelays(store: TranscriptRelayStore): void {
  for (const relay of store.relays.values()) {
    stopWaiting(relay);
    relay.catchUp = null;
    relay.held.length = 0;
    const folds = relay.folds;
    relay.folds = null;
    for (const fold of folds ?? []) fold.close();
  }
  store.relays.clear();
}
