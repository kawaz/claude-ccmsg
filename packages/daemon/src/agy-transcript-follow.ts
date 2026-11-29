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
// Each subscription reads from where it left off, one read at a time; a line
// of the output while one runs reads once more after it. The reply and then the
// events go out in the order the file was read, so a tab appends each event to
// what it has.
import * as fs from "node:fs";
import { errorText } from "@ccmsg/protocol/parse";
import type { AgyViewAnswer } from "./agy-view.ts";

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

export interface AgyTranscriptFollowDeps<C> {
  /** The transcript file of conversation `agyid`, for a conversation the
   * daemon has a record of (agy-view.ts's agyTranscriptFile). */
  fileOf(agyid: string): Promise<AgyViewAnswer<string>>;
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

export class AgyTranscriptFollows<C> {
  /** By agyid, each connection's subscription. */
  private readonly follows = new Map<string, Map<C, Follow<C>>>();

  constructor(private readonly deps: AgyTranscriptFollowDeps<C>) {}

  /** Follow conversation `agyid` on `conn`: `reply` gets the transcript as it
   * is now, before any event of the subscription goes out. A subscribe of a
   * conversation `conn` already follows reads it whole again. */
  async subscribe(
    agyid: string,
    conn: C,
    reply: (answer: AgyViewAnswer<AgyTranscriptLines>) => void,
  ): Promise<void> {
    const file = await this.deps.fileOf(agyid);
    if (!file.ok) {
      reply(file);
      return;
    }
    let read: AgyTranscriptLines;
    try {
      read = await readFrom(file.value, 0);
    } catch (error) {
      reply({ ok: false, code: "internal", msg: errorText(error) });
      return;
    }
    let byConn = this.follows.get(agyid);
    if (byConn === undefined) {
      byConn = new Map();
      this.follows.set(agyid, byConn);
    }
    byConn.set(conn, { conn, file: file.value, offset: read.end, running: null, again: false });
    reply({ ok: true, value: read });
  }

  unsubscribe(agyid: string, conn: C): void {
    const byConn = this.follows.get(agyid);
    if (byConn === undefined) return;
    byConn.delete(conn);
    if (byConn.size === 0) this.follows.delete(agyid);
  }

  /** A connection that closed follows nothing. */
  unsubscribeAll(conn: C): void {
    // A Map's iteration goes on past the entries deleted on the way.
    for (const agyid of this.follows.keys()) this.unsubscribe(agyid, conn);
  }

  /** agy wrote a line of conversation `agyid`'s output: each tab following it
   * is sent what the transcript grew by. */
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
