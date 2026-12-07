// The webui tabs that follow an agy conversation's Timeline (DR-0066 §12):
// each subscription gets the transcript agy keeps of the conversation
// (agy-view.ts's agyTranscriptFile) whole in its reply, and then, as an
// `ev:"agy_transcript"`, the complete lines it grew by.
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
// on). agy writes the transcript with no handle kept open between writes: a
// child's transcript notified each of its 9 appends, with or before the size
// seen by stat (macOS, Bun, docs/findings/2026-12-08-agy-child-transcript-watch.md),
// unlike agy's output, which is written through a handle kept open and
// notified only as it closes (DR-0066 §5).
//
// Each subscription reads from where it left off, one read at a time; a line
// of the output while one runs reads once more after it. The reply and then the
// events go out in the order the file was read, so a tab appends each event to
// what it has.
import * as fs from "node:fs";
import * as path from "node:path";
import { errorText } from "@ccmsg/protocol/parse";
import type { AgyTranscriptTarget, AgyViewAnswer } from "./agy-view.ts";

/** What a tab is sent: the whole transcript in the subscribe's reply, then the
 * lines it grew by. `end` is the byte offset past the last line sent. */
export interface AgyTranscriptLines {
  lines: string[];
  start: number;
  end: number;
}

interface Follow<C> {
  conn: C;
  file: string;
  offset: number;
  /** The read under way, if any. */
  running: Promise<void> | null;
  /** agy wrote while a read ran: read once more after it. */
  again: boolean;
}

/** A watch of a file, stopped by `close`. */
export interface FileWatch {
  close(): void;
}

export interface AgyTranscriptFollowDeps<C> {
  /** The transcript file of conversation `agyid`, for the Timeline of session
   * `sid`: a conversation `sid` started or one of its descendants
   * (agy-view.ts's agyTranscriptFile). */
  fileOf(sid: string, agyid: string): Promise<AgyViewAnswer<AgyTranscriptTarget>>;
  /** Call `changed` whenever `file` may have changed, until closed
   * (watchTranscript). Null when it cannot be watched. */
  watch(file: string, changed: () => void): FileWatch | null;
  /** Send `conn` the lines conversation `agyid`'s transcript grew by. */
  push(conn: C, agyid: string, read: AgyTranscriptLines): void;
  log: { error(msg: string): void };
}

/** The complete lines of `file` from byte `from`: the lines (empty ones left
 * out) and the offset past the last newline read. A file shorter than `from`
 * (replaced by one that is not its continuation) is read from its start. */
async function readFrom(file: string, from: number): Promise<AgyTranscriptLines> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(file, "r");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { lines: [], start: 0, end: 0 };
    }
    throw error;
  }
  try {
    const { size } = await handle.stat();
    const start = size < from ? 0 : from;
    if (size === start) return { lines: [], start, end: start };
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const last = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (last === -1) return { lines: [], start, end: start };
    const text = buffer.subarray(0, last).toString("utf8");
    return {
      lines: text.split("\n").filter((line) => line !== ""),
      start,
      end: start + last + 1,
    };
  } finally {
    await handle.close();
  }
}

/** Watches the directory `file` is in for changes of `file` (a write, or a
 * file put in its place), calling `changed` for each. Null, with why in the
 * log, when the directory cannot be watched (not made yet). */
export function watchTranscript(
  file: string,
  changed: () => void,
  log: { error(msg: string): void },
): FileWatch | null {
  const name = path.basename(file);
  try {
    const watcher = fs.watch(path.dirname(file), (_event, changedName) => {
      if (changedName === null || changedName === name) changed();
    });
    watcher.on("error", (error) => log.error(`agy: ${file}: watch: ${errorText(error)}`));
    return watcher;
  } catch (error) {
    log.error(`agy: ${file}: not watched: ${errorText(error)}`);
    return null;
  }
}

export class AgyTranscriptFollows<C> {
  /** By agyid, each connection's subscription. */
  private readonly follows = new Map<string, Map<C, Follow<C>>>();
  /** By agyid, the watch of a followed descendant's transcript. */
  private readonly watches = new Map<string, FileWatch>();

  constructor(private readonly deps: AgyTranscriptFollowDeps<C>) {}

  /** Follow conversation `agyid` on `conn`, for the Timeline of session
   * `sid`: `reply` gets the transcript as it is now, before any event of the
   * subscription goes out. A subscribe of a conversation `conn` already
   * follows reads it whole again. */
  async subscribe(
    sid: string,
    agyid: string,
    conn: C,
    reply: (answer: AgyViewAnswer<AgyTranscriptLines>) => void,
  ): Promise<void> {
    const target = await this.deps.fileOf(sid, agyid);
    if (!target.ok) {
      reply(target);
      return;
    }
    const { file, descendant } = target.value;
    // Watched before the first read, so no write after it goes unnoticed.
    if (descendant && !this.watches.has(agyid)) {
      const watch = this.deps.watch(file, () => this.wrote(agyid));
      if (watch !== null) this.watches.set(agyid, watch);
    }
    let read: AgyTranscriptLines;
    try {
      read = await readFrom(file, 0);
    } catch (error) {
      this.stopWatchIfUnfollowed(agyid);
      reply({ ok: false, code: "internal", msg: errorText(error) });
      return;
    }
    let byConn = this.follows.get(agyid);
    if (byConn === undefined) {
      byConn = new Map();
      this.follows.set(agyid, byConn);
    }
    const follow: Follow<C> = { conn, file, offset: read.end, running: null, again: false };
    byConn.set(conn, follow);
    reply({ ok: true, value: read });
    // A write notified between the watch and the follow above found no one
    // to read for: read on once, which sends nothing if nothing was written.
    if (descendant) this.readOn(agyid, follow);
  }

  unsubscribe(agyid: string, conn: C): void {
    const byConn = this.follows.get(agyid);
    if (byConn === undefined) return;
    byConn.delete(conn);
    if (byConn.size === 0) this.follows.delete(agyid);
    this.stopWatchIfUnfollowed(agyid);
  }

  private stopWatchIfUnfollowed(agyid: string): void {
    if (this.follows.has(agyid)) return;
    this.watches.get(agyid)?.close();
    this.watches.delete(agyid);
  }

  /** A connection that closed follows nothing. */
  unsubscribeAll(conn: C): void {
    // A Map's iteration goes on past the entries deleted on the way.
    for (const agyid of this.follows.keys()) this.unsubscribe(agyid, conn);
  }

  /** agy wrote a line of conversation `agyid`'s output, or the transcript of
   * a followed descendant changed: each tab following it is sent what the
   * transcript grew by. */
  wrote(agyid: string): void {
    const byConn = this.follows.get(agyid);
    if (byConn === undefined) return;
    for (const follow of byConn.values()) this.readOn(agyid, follow);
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
          const read = await readFrom(follow.file, follow.offset);
          if (this.follows.get(agyid)?.get(follow.conn) !== follow) return;
          follow.offset = read.end;
          if (read.lines.length > 0 || read.start !== read.end) {
            this.deps.push(follow.conn, agyid, read);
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
