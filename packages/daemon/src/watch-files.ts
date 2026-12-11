// The directories of the tool `watch`'s files (DR-0077 §19, W13): under
// `<state dir>/watch/`, one directory a Claude Code process, named
// `<pid>-<start>`, which holds the registrations' state files and the
// pieces of output too long for a notice. The daemon makes the directory
// when the process registers, and removes it an hour after the process
// ended.
//
// When the process ended is kept in the directory itself (`owner.json`), not
// in the daemon's memory, so a removal outlives the daemon's restarts: once
// the daemon learns the process ended it writes the time there and schedules
// the removal; a daemon that starts reads every directory and goes on with
// the removals written, and a directory whose process is found gone without
// a time written is given the time it was found (later than the end, which
// a daemon that was not running could not see).
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import { errorText, jsonText, parseWith, WATCH_FILE_KEEP_MS } from "@ccmsg/protocol";
import type { WatchOwner } from "./watch-registry.ts";

/** The record of a directory's owner (`owner.json`). */
const OwnerFileTextSchema = jsonText(
  v.object({
    pid: v.pipe(v.number(), v.integer(), v.minValue(1)),
    started_at: v.number(),
    ended_at: v.optional(v.number()),
  }),
);

const OWNER_FILE = "owner.json";
/** `<pid>-<start>`: a name of another form is not one of these
 * directories, and is never removed. */
const DIR_NAME_RE = /^([1-9][0-9]*)-([0-9]+)$/;

export function watchDirName(owner: WatchOwner): string {
  return `${String(owner.pid)}-${String(owner.startedAt)}`;
}

export interface WatchFilesDeps {
  /** `<state dir>/watch`. */
  root: string;
  now(): number;
  after(ms: number, fn: () => void): { cancel(): void };
  log: { info(msg: string): void; warn(msg: string): void };
}

/** A directory the daemon knows: its owner, and the removal scheduled once
 * the owner ended. */
interface Known {
  owner: WatchOwner;
  endedAt?: number;
  removal?: { cancel(): void };
  /** Its removal was due and failed: tried again by retryRemovals. */
  due?: boolean;
}

export class WatchFiles {
  readonly #deps: WatchFilesDeps;
  readonly #known = new Map<string, Known>();

  constructor(deps: WatchFilesDeps) {
    this.#deps = deps;
  }

  /** The directory of `owner`'s files, made (0700) with its record when it
   * is not there yet. Throws when it cannot be made. */
  ensure(owner: WatchOwner): string {
    const name = watchDirName(owner);
    const dir = path.join(this.#deps.root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, OWNER_FILE);
    if (!fs.existsSync(file)) {
      writeOwner(file, owner, undefined);
    }
    if (!this.#known.has(name)) this.#known.set(name, { owner });
    return dir;
  }

  /** Read every directory under the root: one whose owner ended is removed
   * an hour after that (now, when that is past); one whose owner has not
   * ended is kept until the owner is found gone (ownersEnded). */
  scan(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.#deps.root);
    } catch {
      return;
    }
    for (const name of names) {
      const m = DIR_NAME_RE.exec(name);
      if (m === null) continue;
      const read = readOwner(path.join(this.#deps.root, name, OWNER_FILE));
      const owner: WatchOwner = { pid: Number(m[1]), startedAt: Number(m[2]) };
      const known: Known = { owner };
      this.#known.set(name, known);
      if (read?.ended_at !== undefined) this.#schedule(name, known, read.ended_at);
    }
  }

  /** The owners of the directories whose owner has not been found gone. */
  liveOwners(): WatchOwner[] {
    return [...this.#known.values()].filter((k) => k.endedAt === undefined).map((k) => k.owner);
  }

  /** `owner` ended at `at`: write it in its directory's record, and remove
   * the directory an hour later. */
  ended(owner: WatchOwner, at: number): void {
    const name = watchDirName(owner);
    const known = this.#known.get(name);
    if (known === undefined || known.endedAt !== undefined) return;
    const dir = path.join(this.#deps.root, name);
    try {
      writeOwner(path.join(dir, OWNER_FILE), owner, at);
    } catch (e) {
      this.#deps.log.warn(`watch files: the end of ${name} is not written: ${errorText(e)}`);
    }
    this.#schedule(name, known, at);
  }

  #schedule(name: string, known: Known, endedAt: number): void {
    known.endedAt = endedAt;
    known.removal?.cancel();
    const wait = Math.max(0, endedAt + WATCH_FILE_KEEP_MS - this.#deps.now());
    known.removal = this.#deps.after(wait, () => {
      this.#remove(name);
    });
  }

  /** Remove the directory `name`. One that cannot be removed is kept
   * known, and tried again at the next retryRemovals. */
  #remove(name: string): void {
    if (!DIR_NAME_RE.test(name)) return;
    const known = this.#known.get(name);
    try {
      fs.rmSync(path.join(this.#deps.root, name), { recursive: true, force: true });
    } catch (e) {
      if (known !== undefined) known.due = true;
      this.#deps.log.warn(`watch files: ${name} is not removed: ${errorText(e)}`);
      return;
    }
    this.#known.delete(name);
    this.#deps.log.info(`watch files: removed ${name}`);
  }

  /** Try again the removals that were due and failed (each round of the
   * agents poll). */
  retryRemovals(): void {
    for (const [name, known] of this.#known) {
      if (known.due === true) this.#remove(name);
    }
  }

  /** Cancel every scheduled removal (the daemon shuts down; the next one
   * reads the records again). */
  stop(): void {
    for (const known of this.#known.values()) known.removal?.cancel();
  }
}

function readOwner(file: string): { ended_at?: number } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const read = parseWith(OwnerFileTextSchema, text);
  return read.ok ? read.value : undefined;
}

function writeOwner(file: string, owner: WatchOwner, endedAt: number | undefined): void {
  const body = {
    pid: owner.pid,
    started_at: owner.startedAt,
    ...(endedAt !== undefined ? { ended_at: endedAt } : {}),
  };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
