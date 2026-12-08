// The webui tabs that follow an agy conversation's Timeline (DR-0066 §12,
// DR-0073 §11): each subscription (`transcript_subscribe` with `agyid`) gets
// where the complete lines of the transcript agy keeps of the conversation
// (agy-view.ts's agyTranscriptFile) end in its reply (`size`), and then, as an
// `ev:"transcript"` with the same `agyid`, the complete lines it grew by from
// there. The lines before are read with transcript_read, by byte offset, as a
// Claude Code agent's are (transcript.ts's transcriptReadFile).
//
// As a Claude Code session's Timeline is read on when its module pushes the
// rows that went into it (transcript-relay.ts), nothing watches the file: the
// transcript is read on when agy writes a line of its output, which the daemon
// reads anyway (agy.ts's Tail, DR-0066 §5). agy writes a step's line to the
// transcript before the output's line of the step's end (measured: the
// transcript's line came 0-15 ms before the stdout line of each of a turn's
// four steps, 2026-11-30), so the read on the output's line finds it.
//
// A descendant of such a conversation (a subagent agy started, DR-0073 §1)
// runs inside its root's agy process and writes no output of its own, so its
// transcript is read on when the file changes (DR-0073 §10): while a tab
// follows it, the directory the transcript is in is watched, and each
// notification of the transcript reads from where the last read left off (one
// notification may stand for more than one append; their count is not relied
// on). A directory not created yet is watched through the nearest one that
// exists (watchTranscript). agy writes the transcript with no handle kept open between writes: a
// child's transcript notified each of its 9 appends, with or before the size
// seen by stat (macOS, Bun, docs/findings/2026-12-08-agy-child-transcript-watch.md),
// unlike agy's output, which is written through a handle kept open and
// notified only as it closes (DR-0066 §5).
//
// Each subscription reads from where it left off, one read at a time; a line
// of the output while one runs reads once more after it. The reply and then the
// events go out in the order the file was read, so a tab appends each event
// that starts where its lines end, and reads on with transcript_read's `after`
// when one does not (the store's applyTimelineTail, as for a session's own
// Timeline). The reply's size is where the file's complete lines ended as it
// was read, so a line agy is still writing is sent whole once it is.
//
// A subscription is registered as it starts, before the reads it waits on, so
// an unsubscribe or a closed connection meanwhile ends it too. After each
// change of the subscriptions the watch is set to match them: a conversation
// has a watch exactly while it has a subscription of a descendant (one still
// starting included), never one without the other.
import * as fs from "node:fs";
import * as path from "node:path";
import { errorText } from "@ccmsg/protocol/parse";
import type { AgyAnswer } from "./agy.ts";
import { openFile } from "./agy-files.ts";
import type { AgyTranscriptTarget } from "./agy-view.ts";

/** What a tab is sent as the transcript grows: the lines from byte `start`,
 * `end` the byte offset past the last line sent, and `size` the file's size
 * as it was read. */
export interface AgyTranscriptLines {
  lines: string[];
  start: number;
  end: number;
  size: number;
}

interface Follow<C> {
  conn: C;
  /** The session whose Timeline follows (each event names it). */
  sid: string;
  file: string;
  offset: number;
  /** The read under way, if any. */
  running: Promise<void> | null;
  /** agy wrote while a read ran: read once more after it. */
  again: boolean;
}

/** One connection's subscription of one conversation: starting (the scope
 * check and the size's stat are under way) or following. */
interface Subscription<C> {
  sid: string;
  /** What the scope check found, once it did. */
  target: AgyTranscriptTarget | null;
  /** Set once the reply is sent. */
  follow: Follow<C> | null;
}

/** A watch of a file, stopped by `close`. */
export interface FileWatch {
  close(): void;
}

export interface AgyTranscriptFollowDeps<C> {
  /** The transcript file of conversation `agyid`, for the Timeline of session
   * `sid`: a conversation `sid` started or one of its descendants
   * (agy-view.ts's agyTranscriptFile). */
  fileOf(sid: string, agyid: string): Promise<AgyAnswer<AgyTranscriptTarget>>;
  /** Call `changed` whenever the transcript of `target` may have changed,
   * until closed (watchTranscript). Null when it cannot be watched. */
  watch(target: AgyTranscriptTarget, changed: () => void): FileWatch | null;
  /** Where a subscription of `file` starts following it: the end of its
   * complete lines now (transcriptLineEnd). */
  size(file: string): Promise<number>;
  /** The complete lines of `file` from byte `from` (readTranscriptFrom). */
  read(file: string, from: number): Promise<AgyTranscriptLines>;
  /** Send `conn` the lines conversation `agyid`'s transcript grew by, for the
   * Timeline of session `sid`. */
  push(conn: C, sid: string, agyid: string, read: AgyTranscriptLines): void;
  log: { error(msg: string): void };
}

/** How much of a transcript's end is read at once to find its last line's
 * end. */
const LINE_END_CHUNK_BYTES = 64 * 1024;

/** Where `file`'s complete lines end: the byte offset past its last newline,
 * the start of a line agy is still writing (0 for a file that does not exist:
 * agy has not written the transcript yet). A subscription follows from here,
 * as transcript_read ends its lines (transcript.ts's transcriptReadFile), so
 * the line being written is sent whole once it is. */
export async function transcriptLineEnd(file: string): Promise<number> {
  const opened = await openFile(file);
  if (!opened.ok) {
    if (opened.missing) return 0;
    throw new Error(opened.error);
  }
  const handle = opened.value;
  try {
    let at = (await handle.stat()).size;
    while (at > 0) {
      const from = Math.max(0, at - LINE_END_CHUNK_BYTES);
      const chunk = Buffer.alloc(at - from);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, from);
      const last = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (last !== -1) return from + last + 1;
      at = from;
    }
    return 0;
  } finally {
    await handle.close();
  }
}

/** The complete lines of `file` from byte `from`: the lines, each the bytes
 * between two newlines as transcript_read returns them, and the offset past
 * the last newline read. A file shorter than `from` (replaced by one that is
 * not its continuation) is read from its start. A file that does not exist
 * reads as empty. */
export async function readTranscriptFrom(file: string, from: number): Promise<AgyTranscriptLines> {
  const opened = await openFile(file);
  if (!opened.ok) {
    if (opened.missing) return { lines: [], start: 0, end: 0, size: 0 };
    throw new Error(opened.error);
  }
  const handle = opened.value;
  try {
    const { size } = await handle.stat();
    const start = size < from ? 0 : from;
    if (size === start) return { lines: [], start, end: start, size };
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const last = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (last === -1) return { lines: [], start, end: start, size };
    const text = buffer.subarray(0, last).toString("utf8");
    return { lines: text.split("\n"), start, end: start + last + 1, size };
  } finally {
    await handle.close();
  }
}

/** Whether `dir` is a directory (a symbolic link to one included, DR-0008). */
function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Watches directory `dir`, calling `listener` with the name of each entry
 * that changed (null when not known), until closed. Throws when `dir` cannot
 * be watched. */
export type WatchDirectory = (dir: string, listener: (name: string | null) => void) => FileWatch;

/** WatchDirectory by the runtime's fs.watch.
 *
 * Measured on macOS (Bun 1.4.4): a change made right after the watch is
 * created can go unnotified (3〜6 of 100 with 4 processes doing the same at
 * once, 0 of 80 with one; docs/findings/2026-12-08-agy-child-transcript-watch.md).
 * A write in that window reaches the tab with the next write's notification,
 * since each read goes from where the last one ended. */
export function watchDirectory(log: { error(msg: string): void }): WatchDirectory {
  return (dir, listener) => {
    const watcher = fs.watch(dir, (_event, name) => listener(name));
    watcher.on("error", (error) => log.error(`agy: ${dir}: watch: ${errorText(error)}`));
    return watcher;
  };
}

/** Watches directory `dir` for changes of the entries `accept` takes (the
 * name, or null when the runtime does not say which), calling `changed` for
 * each. While `dir` is not created yet, the nearest directory above it that
 * exists, up to `top`, is watched, and once a directory below is created the
 * watch moves down to it, calling `changed` when it reaches `dir` (what is
 * watched for may be there already). Null, with why in the log, when no
 * directory can be watched. */
export function watchDirectoryBelow(
  dir: string,
  top: string,
  accept: (name: string | null) => boolean,
  changed: () => void,
  log: { error(msg: string): void },
  watchDir: WatchDirectory = watchDirectory(log),
): FileWatch | null {
  // From `dir` up to `top`.
  const levels: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    levels.push(at);
    if (at === top || at === path.dirname(at)) break;
  }
  let watch: FileWatch | null = null;
  let level = -1;
  let closed = false;
  const attach = (): boolean => {
    // Moved down as long as a deeper directory exists: one created while the
    // watch above it was being set is found here.
    for (;;) {
      const deepest = levels.findIndex(isDirectory);
      if (deepest === -1) return false;
      if (deepest === level) return true;
      let next: FileWatch;
      try {
        next = watchDir(levels[deepest] ?? "", (changedName) => {
          // A watch replaced by a deeper one may still notify: not its turn.
          if (closed || deepest !== level) return;
          if (level === 0) {
            if (accept(changedName)) changed();
            return;
          }
          if (attach() && level === 0) changed();
        });
      } catch (error) {
        log.error(`agy: ${levels[deepest] ?? ""}: not watched: ${errorText(error)}`);
        return false;
      }
      watch?.close();
      watch = next;
      level = deepest;
    }
  };
  if (!attach()) {
    log.error(`agy: ${dir}: no directory to watch`);
    return null;
  }
  return {
    close: () => {
      closed = true;
      watch?.close();
    },
  };
}

/** Watches for changes of the transcript of `target` (a write, or a file put
 * in its place), calling `changed` for each: the directory the transcript is
 * in (`logs/`), or the nearest one above it that exists, up to agy's brain
 * root (watchDirectoryBelow). Null, with why in the log, when no directory
 * can be watched. */
export function watchTranscript(
  target: AgyTranscriptTarget,
  changed: () => void,
  log: { error(msg: string): void },
  watchDir: WatchDirectory = watchDirectory(log),
): FileWatch | null {
  const name = path.basename(target.file);
  return watchDirectoryBelow(
    path.dirname(target.file),
    target.brainRoot,
    (changedName) => changedName === null || changedName === name,
    changed,
    log,
    watchDir,
  );
}

export class AgyTranscriptFollows<C> {
  /** By agyid, each connection's subscription. */
  private readonly subscriptions = new Map<string, Map<C, Subscription<C>>>();
  /** By agyid, the watch of a followed descendant's transcript. */
  private readonly watches = new Map<string, FileWatch>();

  constructor(private readonly deps: AgyTranscriptFollowDeps<C>) {}

  /** Follow conversation `agyid` on `conn`, for the Timeline of session
   * `sid`: `reply` gets the transcript's size now, where the events start,
   * before any event of the subscription goes out. A subscribe of a
   * conversation `conn` already follows takes the place of the one before
   * (follows from the size again, or, when refused, leaves `conn` following
   * nothing of it). */
  async subscribe(
    sid: string,
    agyid: string,
    conn: C,
    reply: (answer: AgyAnswer<{ size: number }>) => void,
  ): Promise<void> {
    const subscription: Subscription<C> = { sid, target: null, follow: null };
    this.byConnOf(agyid).set(conn, subscription);
    this.syncWatch(agyid);
    const current = () => this.subscriptions.get(agyid)?.get(conn) === subscription;
    const end = () => {
      if (current()) this.unsubscribe(agyid, conn);
    };
    const found = await this.deps.fileOf(sid, agyid);
    if (!found.ok) {
      end();
      reply(found);
      return;
    }
    const target = found.value;
    if (current()) {
      subscription.target = target;
      // Watched before the size is stated, so no write after it goes
      // unnoticed.
      if (!this.syncWatch(agyid)) {
        end();
        reply({ ok: false, code: "internal", msg: `agyid ${agyid} の transcript を監視できない` });
        return;
      }
    }
    let size: number;
    try {
      size = await this.deps.size(target.file);
    } catch (error) {
      end();
      reply({ ok: false, code: "internal", msg: errorText(error) });
      return;
    }
    reply({ ok: true, value: { size } });
    // Unsubscribed (or subscribed again) while it started: nothing to follow.
    if (!current()) return;
    const follow: Follow<C> = {
      conn,
      sid,
      file: target.file,
      offset: size,
      running: null,
      again: false,
    };
    subscription.follow = follow;
    // A write notified between the stat of the size and the follow above (a
    // line of the root's output, or a change of a descendant's transcript)
    // found no one to read for: read on once, which sends nothing if nothing
    // was written.
    this.readOn(agyid, follow);
  }

  unsubscribe(agyid: string, conn: C): void {
    const byConn = this.subscriptions.get(agyid);
    if (byConn === undefined) return;
    byConn.delete(conn);
    if (byConn.size === 0) this.subscriptions.delete(agyid);
    this.syncWatch(agyid);
  }

  /** A connection that closed follows nothing. */
  unsubscribeAll(conn: C): void {
    // A Map's iteration goes on past the entries deleted on the way.
    for (const agyid of this.subscriptions.keys()) this.unsubscribe(agyid, conn);
  }

  /** Whether conversation `agyid` has a watch of its transcript. */
  watching(agyid: string): boolean {
    return this.watches.has(agyid);
  }

  private byConnOf(agyid: string): Map<C, Subscription<C>> {
    let byConn = this.subscriptions.get(agyid);
    if (byConn === undefined) {
      byConn = new Map();
      this.subscriptions.set(agyid, byConn);
    }
    return byConn;
  }

  /** Sets the watch of `agyid` to match its subscriptions: one while any of
   * them is of a descendant, none otherwise. False when one is needed and
   * cannot be set. */
  private syncWatch(agyid: string): boolean {
    let needed: AgyTranscriptTarget | undefined;
    for (const subscription of this.subscriptions.get(agyid)?.values() ?? []) {
      if (subscription.target?.descendant === true) needed = subscription.target;
    }
    const watch = this.watches.get(agyid);
    if (needed === undefined) {
      watch?.close();
      this.watches.delete(agyid);
      return true;
    }
    if (watch !== undefined) return true;
    const made = this.deps.watch(needed, () => this.wrote(agyid));
    if (made === null) return false;
    this.watches.set(agyid, made);
    return true;
  }

  /** agy wrote a line of conversation `agyid`'s output, or the transcript of
   * a followed descendant changed: each tab following it is sent what the
   * transcript grew by. */
  wrote(agyid: string): void {
    const byConn = this.subscriptions.get(agyid);
    if (byConn === undefined) return;
    for (const subscription of byConn.values()) {
      if (subscription.follow !== null) this.readOn(agyid, subscription.follow);
    }
  }

  private readOn(agyid: string, follow: Follow<C>): void {
    if (follow.running !== null) {
      follow.again = true;
      return;
    }
    follow.running = (async () => {
      do {
        follow.again = false;
        try {
          const read = await this.deps.read(follow.file, follow.offset);
          if (this.subscriptions.get(agyid)?.get(follow.conn)?.follow !== follow) return;
          follow.offset = read.end;
          if (read.lines.length > 0 || read.start !== read.end) {
            this.deps.push(follow.conn, follow.sid, agyid, read);
          }
        } catch (error) {
          this.deps.log.error(`agy: ${agyid}: transcript not read on: ${errorText(error)}`);
          return;
        }
      } while (follow.again);
    })().finally(() => {
      follow.running = null;
    });
  }
}
