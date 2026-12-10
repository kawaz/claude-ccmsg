// What the watch child (`ccmsg sidecar watch`, DR-0077 §15) does to a run's
// output, as it comes in chunks: strip ANSI escapes (AnsiStripper), cut the
// standard output into pieces by the boundary (PieceCutter), keep each piece
// in memory or, past WATCH_INLINE_MAX_BYTES, in a file of at most
// WATCH_FILE_MAX_BYTES (PieceSink), hash the piece trimmed (TrimmedHash), and
// keep the first lines of the standard error (StderrHead).
//
// Each takes text as it arrives, split anywhere: inside a line, inside an
// escape sequence. A character split between two reads is whole by then
// (the reader decodes UTF-8 as a stream).
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  WATCH_FILE_MAX_BYTES,
  WATCH_IDLE_CUT_MAX_MS,
  WATCH_INLINE_MAX_BYTES,
  WATCH_STDERR_HEAD_LINES,
  WATCH_STDERR_HEAD_MAX_BYTES,
  type WatchBody,
  type WatchBoundary,
} from "@ccmsg/protocol";

// --- ANSI escapes ----------------------------------------------------------

const ESC = 0x1b;
const BEL = 0x07;
/** The 8-bit controls: CSI, and ST that ends a control string. */
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
/** The 8-bit controls that open a control string: DCS, SOS, OSC, PM, APC. */
const C1_STRING_OPENERS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
/** What follows ESC to open a control string: `P` (DCS), `X` (SOS), `]`
 * (OSC), `^` (PM), `_` (APC). */
const ESC_STRING_OPENERS = new Set([0x50, 0x58, 0x5d, 0x5e, 0x5f]);

type AnsiState = "text" | "esc" | "esc_inter" | "csi" | "string" | "string_esc";

/** Strips ANSI escape sequences (ECMA-48) from text that comes in chunks:
 * CSI sequences (`ESC [` or 8-bit CSI, through the final byte), control
 * strings (OSC, DCS, SOS, PM, APC, through BEL or ST), and the other escapes
 * (`ESC`, intermediate bytes, a final byte). A sequence split between chunks
 * is stripped whole. A sequence broken off by a character it cannot hold
 * (a newline inside a CSI) ends there, and the character is kept. Other
 * control characters (`\r`, `\t`, BEL outside a string) are text and kept. */
export class AnsiStripper {
  private state: AnsiState = "text";

  push(text: string): string {
    const kept: string[] = [];
    let from = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      switch (this.state) {
        case "text": {
          let next: AnsiState | undefined;
          if (c === ESC) next = "esc";
          else if (c === C1_CSI) next = "csi";
          else if (C1_STRING_OPENERS.has(c)) next = "string";
          else if (c === C1_ST) next = "text";
          if (next === undefined) continue;
          if (i > from) kept.push(text.slice(from, i));
          this.state = next;
          from = i + 1;
          continue;
        }
        case "esc":
          if (c === 0x5b) this.state = "csi";
          else if (ESC_STRING_OPENERS.has(c)) this.state = "string";
          else if (c >= 0x20 && c <= 0x2f) this.state = "esc_inter";
          else if (c >= 0x30 && c <= 0x7e) this.state = "text";
          else if (c !== ESC) {
            i = this.brokenOff(i);
            from = i + 1;
            continue;
          }
          from = i + 1;
          continue;
        case "esc_inter":
          if (c >= 0x30 && c <= 0x7e) this.state = "text";
          else if (c === ESC) this.state = "esc";
          else if (c < 0x20 || c > 0x2f) {
            i = this.brokenOff(i);
            from = i + 1;
            continue;
          }
          from = i + 1;
          continue;
        case "csi":
          if (c >= 0x40 && c <= 0x7e) this.state = "text";
          else if (c === ESC) this.state = "esc";
          else if (c < 0x20 || c > 0x3f) {
            i = this.brokenOff(i);
            from = i + 1;
            continue;
          }
          from = i + 1;
          continue;
        case "string":
          if (c === BEL || c === C1_ST) this.state = "text";
          else if (c === ESC) this.state = "string_esc";
          from = i + 1;
          continue;
        case "string_esc":
          // ESC \ is ST; ESC and anything else ends the string and opens
          // another escape, read from that character on.
          if (c === 0x5c) {
            this.state = "text";
            from = i + 1;
          } else {
            this.state = "esc";
            i--;
          }
          continue;
      }
    }
    if (this.state === "text" && from < text.length) kept.push(text.slice(from));
    return kept.join("");
  }

  /** The sequence open at `i` ends without the character there: the
   * character is read again as text. Returns the index to go on from (the
   * loop's next step reads `i` again). */
  private brokenOff(i: number): number {
    this.state = "text";
    return i - 1;
  }
}

// --- the hash ----------------------------------------------------------------

/** Whitespace as String.prototype.trim takes it (the same set as `\s`). */
const WHITESPACE = /\s/;
const NON_WHITESPACE = /\S/;

/** How much whitespace text a pending run gives the hash at once. */
const PENDING_FEED_CHARS = 64 * 1024;

/** The SHA-256 (hex) of text that comes in chunks, taken as if the whole
 * text were trimmed first. Leading whitespace is dropped; whitespace after
 * the last other character so far is held, as runs of one character, until
 * another character shows it is inside the text. Held runs take memory by
 * how many times the character changes, not by their length. */
export class TrimmedHash {
  private readonly hasher = crypto.createHash("sha256");
  private started = false;
  private pending: { char: string; count: number }[] = [];

  push(text: string): void {
    let rest = text;
    if (!this.started) {
      const first = rest.search(NON_WHITESPACE);
      if (first < 0) return;
      this.started = true;
      rest = rest.slice(first);
    }
    let last = rest.length - 1;
    while (last >= 0 && WHITESPACE.test(rest.charAt(last))) last--;
    if (last >= 0) {
      this.feedPending();
      this.hasher.update(rest.slice(0, last + 1), "utf8");
    }
    this.hold(rest.slice(last + 1));
  }

  digest(): string {
    return this.hasher.digest("hex");
  }

  private hold(whitespace: string): void {
    for (const char of whitespace) {
      const run = this.pending.at(-1);
      if (run !== undefined && run.char === char) run.count++;
      else this.pending.push({ char, count: 1 });
    }
  }

  private feedPending(): void {
    for (const { char, count } of this.pending) {
      for (let left = count; left > 0; left -= PENDING_FEED_CHARS) {
        this.hasher.update(char.repeat(Math.min(left, PENDING_FEED_CHARS)), "utf8");
      }
    }
    this.pending = [];
  }
}

// --- one piece ---------------------------------------------------------------

/** A piece as it goes into a `message` line. */
export interface FinishedPiece {
  readonly bytes: number;
  readonly hash: string;
  readonly body: WatchBody;
}

/** Where a sink puts a piece that outgrows its line: a new file under `dir`,
 * named after the registration. */
export interface SpillPlace {
  readonly dir: string;
  readonly id: string;
}

/** `<id>-<UTC yyyymmddThhmmssZ>-<8 hex>.txt`: the registration, when the
 * file was made, and 8 random hex digits so two pieces of one second do not
 * share a name. */
export function spillFileName(id: string, now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${id}-${stamp}-${crypto.randomBytes(4).toString("hex")}.txt`;
}

/** One piece of output, as it grows: in memory while it fits
 * WATCH_INLINE_MAX_BYTES, then in a file (mode 0600) that keeps its first
 * WATCH_FILE_MAX_BYTES, cut at a character's end. Every byte counts towards
 * `bytes` and the hash, kept or not. A file that cannot be made or written
 * keeps what it has so far, and `kept_bytes` says how much that is.
 *
 * Design rationale: the file is written with blocking calls. The child does
 * nothing else that waits on it, a write is at most a chunk of the pipe, and
 * the order of the writes is then the order of the output without a queue. */
export class PieceSink {
  private readonly hash = new TrimmedHash();
  private parts: string[] = [];
  private memoryBytes = 0;
  private total = 0;
  private file: { fd: number | undefined; readonly path: string; kept: number } | undefined;
  private full = false;

  constructor(private readonly place: SpillPlace) {}

  get isEmpty(): boolean {
    return this.total === 0;
  }

  write(text: string): void {
    if (text === "") return;
    const size = Buffer.byteLength(text, "utf8");
    this.total += size;
    this.hash.push(text);
    if (this.file === undefined) {
      if (this.memoryBytes + size <= WATCH_INLINE_MAX_BYTES) {
        this.parts.push(text);
        this.memoryBytes += size;
        return;
      }
      const held = this.parts.join("");
      this.parts = [];
      this.memoryBytes = 0;
      this.spill();
      this.keep(held);
    }
    this.keep(text);
  }

  finish(): FinishedPiece {
    const hash = this.hash.digest();
    if (this.file === undefined) {
      return { bytes: this.total, hash, body: { text: this.parts.join("") } };
    }
    if (this.file.fd !== undefined) fs.closeSync(this.file.fd);
    return {
      bytes: this.total,
      hash,
      body: { file: this.file.path, kept_bytes: this.file.kept },
    };
  }

  private spill(): void {
    const filePath = path.join(this.place.dir, spillFileName(this.place.id, new Date()));
    try {
      this.file = { fd: fs.openSync(filePath, "wx", 0o600), path: filePath, kept: 0 };
    } catch {
      this.file = { fd: undefined, path: filePath, kept: 0 };
      this.full = true;
    }
  }

  private keep(text: string): void {
    const file = this.file;
    if (file === undefined || file.fd === undefined || this.full || text === "") return;
    const room = WATCH_FILE_MAX_BYTES - file.kept;
    let bytes = Buffer.from(text, "utf8");
    if (bytes.length > room) {
      // encodeInto writes whole characters only, so the cut is at one's end.
      const cut = new Uint8Array(room);
      const { written } = new TextEncoder().encodeInto(text, cut);
      bytes = Buffer.from(cut.buffer, 0, written);
      this.full = true;
    }
    try {
      fs.writeSync(file.fd, bytes);
      file.kept += bytes.length;
    } catch {
      this.full = true;
    }
  }
}

// --- the boundary ------------------------------------------------------------

/** The timers a cutter sets: the real ones, or a test's. */
export interface Timers {
  after(ms: number, fn: () => void): { cancel(): void };
}

export const realTimers: Timers = {
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface CutterOptions {
  readonly boundary: WatchBoundary;
  readonly place: SpillPlace;
  /** Called with each piece, in order. */
  readonly emit: (piece: FinishedPiece) => void;
  readonly timers?: Timers;
}

/** Cuts a run's standard output, ANSI escapes stripped, into pieces by its
 * boundary (DR-0077 §4):
 *
 * - `line`: a piece per line, its newline kept. What follows the last
 *   newline is a piece of its own when the run ends.
 * - `run`: one piece, the whole output, when the run ends (empty too).
 * - `{ idle_ms }`: a piece when the output paused for `idle_ms`, or went on
 *   for WATCH_IDLE_CUT_MAX_MS since the piece began. The cut is after the
 *   last newline: a line still coming stays for the next piece. A line
 *   longer than WATCH_INLINE_MAX_BYTES is not held back; a cut due inside
 *   it is made at its end. What is left is a piece when the run ends.
 */
export class PieceCutter {
  private sink: PieceSink;
  private readonly timers: Timers;
  /** idle: the line still coming, not in the sink yet. */
  private tail = "";
  /** idle: the sink ends inside a line too long to hold back. */
  private insideLine = false;
  /** idle: a cut is due at the end of that line. */
  private cutAtLineEnd = false;
  private idleTimer: { cancel(): void } | undefined;
  private capTimer: { cancel(): void } | undefined;

  constructor(private readonly options: CutterOptions) {
    this.sink = new PieceSink(options.place);
    this.timers = options.timers ?? realTimers;
  }

  push(text: string): void {
    const boundary = this.options.boundary;
    if (boundary === "run") this.sink.write(text);
    else if (boundary === "line") this.pushLines(text);
    else this.pushIdle(text, boundary.idle_ms);
  }

  /** The run's output ended: what is left is the last piece. */
  end(): void {
    this.idleTimer?.cancel();
    this.capTimer?.cancel();
    this.sink.write(this.tail);
    this.tail = "";
    if (this.options.boundary === "run" || !this.sink.isEmpty) this.cut();
  }

  private cut(): void {
    this.options.emit(this.sink.finish());
    this.sink = new PieceSink(this.options.place);
  }

  private pushLines(text: string): void {
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      if (newline < 0) break;
      this.sink.write(text.slice(from, newline + 1));
      this.cut();
      from = newline + 1;
    }
    this.sink.write(text.slice(from));
  }

  private pushIdle(text: string, idleMs: number): void {
    let rest = text;
    if (this.insideLine) {
      const newline = rest.indexOf("\n");
      if (newline < 0) {
        this.sink.write(rest);
        rest = "";
      } else {
        this.sink.write(rest.slice(0, newline + 1));
        rest = rest.slice(newline + 1);
        this.insideLine = false;
        if (this.cutAtLineEnd) {
          this.cutAtLineEnd = false;
          this.cutIdle();
        }
      }
    }
    if (rest !== "") {
      const held = this.tail + rest;
      const newline = held.lastIndexOf("\n");
      this.sink.write(held.slice(0, newline + 1));
      this.tail = held.slice(newline + 1);
      if (Buffer.byteLength(this.tail, "utf8") > WATCH_INLINE_MAX_BYTES) {
        this.sink.write(this.tail);
        this.tail = "";
        this.insideLine = true;
      }
    }
    if (this.sink.isEmpty && this.tail === "") return;
    this.startCap();
    this.idleTimer?.cancel();
    this.idleTimer = this.timers.after(idleMs, () => {
      this.idleTimer = undefined;
      this.cutIdle();
    });
  }

  /** The output paused, or went on too long: cut after the last newline. */
  private cutIdle(): void {
    if (this.insideLine) {
      this.cutAtLineEnd = true;
      return;
    }
    if (this.sink.isEmpty) return;
    this.idleTimer?.cancel();
    this.idleTimer = undefined;
    this.capTimer?.cancel();
    this.capTimer = undefined;
    this.cut();
    // The line still coming begins the next piece now.
    if (this.tail !== "") this.startCap();
  }

  private startCap(): void {
    this.capTimer ??= this.timers.after(WATCH_IDLE_CUT_MAX_MS, () => {
      this.capTimer = undefined;
      this.cutIdle();
    });
  }
}

// --- the standard error ----------------------------------------------------

/** The first WATCH_STDERR_HEAD_LINES lines of the standard error, at most
 * WATCH_STDERR_HEAD_MAX_BYTES of them (cut at a character's end). What
 * comes after is read and dropped. */
export class StderrHead {
  private head = "";
  private full = false;

  push(text: string): void {
    if (this.full || text === "") return;
    let head = this.head + text;
    let newlines = 0;
    for (let i = head.indexOf("\n"); i >= 0; i = head.indexOf("\n", i + 1)) {
      if (++newlines === WATCH_STDERR_HEAD_LINES) {
        head = head.slice(0, i + 1);
        this.full = true;
        break;
      }
    }
    if (Buffer.byteLength(head, "utf8") > WATCH_STDERR_HEAD_MAX_BYTES) {
      const cut = new Uint8Array(WATCH_STDERR_HEAD_MAX_BYTES);
      const { read } = new TextEncoder().encodeInto(head, cut);
      head = head.slice(0, read);
      this.full = true;
    }
    this.head = head;
  }

  text(): string {
    return this.head;
  }
}
