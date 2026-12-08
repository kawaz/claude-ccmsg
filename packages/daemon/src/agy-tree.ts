// The descendants of the agy conversations the daemon started (DR-0072 §8):
// the subagents agy started in each conversation, and the ones they started
// in turn, kept by the daemon as a part of the starting session's state. The
// session's status carries them (agy_conversations' `descendants`), and the
// Timeline's reads of an agy conversation are allowed by them (DR-0073 §1,
// §10): a conversation the session started or one of its descendants.
//
// agy writes a subagent it starts as a record under its parent's brain
// directory (`brain/<parent>/.system_generated/subagents/<child>.json`: its
// `subagentDescriptor`, `state`) and the child's steps as its own transcript
// (`brain/<child>/.system_generated/logs/transcript_full.jsonl`). A tree is
// read once when it is first wanted and then again on events alone, never by
// time: a line of its root's output (agy.ts's `wrote`), and, while its root
// has a process (the descendants run in it and change only then), a change
// notified in a `subagents/` directory or a descendant's `logs/`. Each read
// reads the whole tree from agy's records, so a change the runtime's fs.watch
// did not notify (one right after the watch was created,
// docs/findings/2026-12-08-agy-child-transcript-watch.md) is taken in with
// the next notification. A transcript is read on from where the last read
// ended.
//
// Reads follow symbolic links, the paths judged as named (DR-0008, DR-0073
// §13). A child the daemon has a record of as another session's conversation
// is not followed as a descendant.
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import { type AgyConversationSummary, type AgyDescendant, AgyIdSchema } from "@ccmsg/protocol";
import { JsonValueSchema } from "@ccmsg/protocol/json-value";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import {
  type FileWatch,
  type WatchDirectory,
  watchDirectory,
  watchDirectoryBelow,
} from "./agy-transcript-follow.ts";

/** Where agy keeps its own conversations under the HOME it runs with. */
const AGY_BRAIN_DIR = [".gemini", "antigravity-cli", "brain"] as const;

/** agy's brain root under `agyHome`, the HOME agy runs with. */
export function agyBrainRoot(agyHome: string): string {
  return path.join(agyHome, ...AGY_BRAIN_DIR);
}

/** A read answered, or refused with the wire's code and why. */
export type AgyTreeAnswer<T> = { ok: true; value: T } | { ok: false; code: string; msg: string };

/** The directory of conversation `id` right under `parent`, or null when the
 * id does not name one directory right under it (`.`, `..`, a `/`). */
export function conversationDir(parent: string, id: string): string | null {
  const dir = path.join(parent, id);
  return path.dirname(dir) === path.resolve(parent) ? dir : null;
}

/** A conversation the Timeline of a session reads: its directory in agy's
 * brain, agy's brain root, and whether it is a descendant of a conversation
 * the session started rather than one of those. */
export interface AgyScope {
  dir: string;
  brainRoot: string;
  descendant: boolean;
}

/** The daemon's record of a conversation (agy.ts's), read for who started
 * it. */
const StartedByTextSchema = jsonText(v.looseObject({ agyid: v.string(), created_by: v.string() }));

/** agy's record of a subagent a conversation started. */
const SubagentRecordTextSchema = jsonText(
  v.looseObject({
    conversationId: v.string(),
    subagentDescriptor: v.optional(
      v.looseObject({ typeName: v.optional(v.string()), role: v.optional(v.string()) }),
    ),
    state: v.optional(v.string()),
  }),
);

/** A line of a transcript, read for what the tree shows of it. */
const TranscriptLineTextSchema = jsonText(
  v.looseObject({
    type: v.optional(v.string()),
    created_at: v.optional(v.string()),
    model: v.optional(v.nullable(v.string())),
    tool_calls: v.optional(v.nullable(v.array(JsonValueSchema))),
  }),
);

/** How much of a transcript is read at once. */
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

/** What the reads of one transcript found so far, and where they ended. */
interface TranscriptScan {
  ino: number;
  /** Bytes read, up to the last newline. */
  offset: number;
  model?: string;
  lastAt?: string;
  inTurn: boolean;
}

/** A line that ends a turn: the model's answer with no tool to call, or
 * agy's word of an error. Every other line is inside a turn: the turn's
 * input, a tool's call or its result (DR-0072 §15). */
function endsTurn(line: { type?: string; tool_calls?: readonly unknown[] | null }): boolean {
  if (line.type === "ERROR_MESSAGE") return true;
  return line.type === "PLANNER_RESPONSE" && (line.tool_calls ?? []).length === 0;
}

function takeLine(scan: TranscriptScan, text: string): void {
  if (text.trim() === "") return;
  const read = parseWith(TranscriptLineTextSchema, text);
  if (!read.ok) return;
  const line = read.value;
  if (line.type === "PLANNER_RESPONSE" && typeof line.model === "string" && line.model !== "") {
    scan.model = line.model;
  }
  if (line.created_at !== undefined) scan.lastAt = line.created_at;
  scan.inTurn = !endsTurn(line);
}

/** Reads `file` on from where `scan` ended (from its start when it is new,
 * replaced or shorter), its complete lines alone. */
async function readOn(file: string, scan: TranscriptScan | undefined): Promise<TranscriptScan> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return { ino: 0, offset: 0, inTurn: true };
  }
  const next: TranscriptScan =
    scan !== undefined && scan.ino === stat.ino && stat.size >= scan.offset
      ? { ...scan }
      : { ino: stat.ino, offset: 0, inTurn: true };
  if (stat.size <= next.offset) return next;
  const handle = await fs.promises.open(file, "r");
  try {
    let carry = Buffer.alloc(0);
    let at = next.offset;
    while (at < stat.size) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, stat.size - at));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
      if (bytesRead === 0) break;
      at += bytesRead;
      const data = Buffer.concat([carry, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (;;) {
        const newline = data.indexOf(0x0a, start);
        if (newline < 0) break;
        takeLine(next, data.toString("utf8", start, newline));
        start = newline + 1;
      }
      next.offset = at - (data.length - start);
      carry = Buffer.from(data.subarray(start));
    }
  } finally {
    await handle.close();
  }
  return next;
}

/** One descendant as found: its parent's id, what agy's record of it says,
 * and what its transcript says. */
interface Found {
  parent: string;
  role?: string;
  typeName?: string;
  state?: string;
  scan: TranscriptScan;
}

/** A conversation the daemon started, and its descendants as last read. */
interface Root {
  sid: string;
  /** Whether it has a process now: its descendants are watched meanwhile. */
  running: boolean;
  /** By id, each descendant, in the order found (parents before children). */
  found: Map<string, Found>;
  /** Set once the tree was read. */
  read: Promise<void> | null;
  /** The read under way, and whether another is wanted after it. */
  reading: Promise<void> | null;
  again: boolean;
  /** By directory, its watch while the root has a process. */
  watches: Map<string, FileWatch>;
  /** The descendants as last shown, to tell a change. */
  shown: string | undefined;
}

export interface AgyTreeDeps {
  /** `<stateDir>/agy`, the daemon's records of its conversations. */
  agyDir: string;
  /** The HOME agy runs with now, under which agy keeps its brain (absent:
   * no descendant is read). */
  agyHome(): string | undefined;
  /** The tree of a conversation session `sid` started changed. */
  changed(sid: string): void;
  log: { error(msg: string): void };
  /** The watch of a directory (the runtime's fs.watch by default). */
  watchDir?: WatchDirectory;
}

export class AgyTrees {
  /** By agyid, each conversation the daemon started that was asked of. */
  private readonly roots = new Map<string, Root>();
  private readonly watchDir: WatchDirectory;

  constructor(private readonly deps: AgyTreeDeps) {
    this.watchDir = deps.watchDir ?? watchDirectory(deps.log);
  }

  private brainRoot(): string | undefined {
    const home = this.deps.agyHome();
    return home === undefined ? undefined : agyBrainRoot(home);
  }

  private rootOf(agyid: string, sid: string): Root {
    let root = this.roots.get(agyid);
    if (root === undefined) {
      root = {
        sid,
        running: false,
        found: new Map(),
        read: null,
        reading: null,
        again: false,
        watches: new Map(),
        shown: undefined,
      };
      this.roots.set(agyid, root);
    }
    return root;
  }

  /** The record of conversation `agyid` was saved or read (agy.ts's
   * `recorded`): the descendants are watched while it has a process, and
   * read again as it gets or loses one. */
  recorded(agyid: string, sid: string, running: boolean): void {
    const root = this.rootOf(agyid, sid);
    if (root.running === running) return;
    root.running = running;
    if (!running) this.unwatch(root);
    if (root.read !== null || running) void this.readAgain(agyid, root);
  }

  /** agy wrote a line of conversation `agyid`'s output: its tree is read
   * again, when it was read before. Resolves once that read is done. */
  wrote(agyid: string): Promise<void> {
    const root = this.roots.get(agyid);
    return root !== undefined && root.read !== null
      ? this.readAgain(agyid, root)
      : Promise.resolve();
  }

  /** The conversations session `sid` started, each with its descendants. */
  async withDescendants(
    sid: string,
    conversations: readonly AgyConversationSummary[],
  ): Promise<AgyConversationSummary[]> {
    const shown: AgyConversationSummary[] = [];
    for (const conversation of conversations) {
      const root = this.rootOf(conversation.agyid, sid);
      await this.readOnce(conversation.agyid, root);
      const descendants = this.nest(conversation.agyid, root);
      shown.push(descendants.length > 0 ? { ...conversation, descendants } : conversation);
    }
    return shown;
  }

  /** The conversation `agyid` for the Timeline of session `sid`: one `sid`
   * started, or one of its descendants (DR-0073 §1). A descendant is looked
   * for in the trees kept; one not in them yet (a child just started) is
   * looked for once more in agy's records, read at this request. */
  async scope(sid: string, agyid: string): Promise<AgyTreeAnswer<AgyScope>> {
    if (conversationDir(this.deps.agyDir, agyid) === null) {
      return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
    }
    const brainRoot = this.brainRoot();
    if (brainRoot === undefined) {
      return { ok: false, code: "not_found", msg: "agy に渡す HOME が無い" };
    }
    const dir = conversationDir(brainRoot, agyid);
    if (dir === null) return { ok: false, code: "bad_request", msg: `agyid ${agyid}` };
    const notInScope = {
      ok: false,
      code: "not_found",
      msg: `agyid ${agyid} はセッション ${sid} が開始した会話でもその子孫でもない`,
    } as const;
    const startedBy = this.roots.get(agyid)?.sid ?? (await this.startedBy(agyid));
    if (startedBy !== undefined) {
      if (startedBy !== sid) return notInScope;
      this.rootOf(agyid, sid);
      return { ok: true, value: { dir, brainRoot, descendant: false } };
    }
    if (await this.inTreesOf(sid, agyid)) {
      return { ok: true, value: { dir, brainRoot, descendant: true } };
    }
    for (const id of await this.startedOnDisk(sid)) {
      const root = this.rootOf(id, sid);
      if (root.read === null) await this.readOnce(id, root);
      else await this.readAgain(id, root);
    }
    if (this.inTrees(sid, agyid)) {
      return { ok: true, value: { dir, brainRoot, descendant: true } };
    }
    return notInScope;
  }

  /** Whether `agyid` is a descendant in a tree of a conversation session
   * `sid` started, the trees not read yet read first. */
  private async inTreesOf(sid: string, agyid: string): Promise<boolean> {
    for (const [id, root] of this.roots) {
      if (root.sid === sid) await this.readOnce(id, root);
    }
    return this.inTrees(sid, agyid);
  }

  private inTrees(sid: string, agyid: string): boolean {
    for (const root of this.roots.values()) {
      if (root.sid === sid && root.found.has(agyid)) return true;
    }
    return false;
  }

  /** The session that started conversation `agyid` by the daemon's record,
   * when it has one. A record that does not read is no session's (one being
   * written or removed), and its conversation no one's to read. */
  private async startedBy(agyid: string): Promise<string | undefined> {
    const text = await readText(path.join(this.deps.agyDir, agyid, "conversation.json"));
    if (text === null) return undefined;
    const read = parseWith(StartedByTextSchema, text);
    if (!read.ok || read.value.agyid !== agyid) return "";
    return read.value.created_by;
  }

  /** The conversations session `sid` started, by the daemon's records. */
  private async startedOnDisk(sid: string): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.deps.agyDir);
    } catch {
      return [];
    }
    const found: string[] = [];
    for (const name of names) {
      if (name.startsWith(".")) continue;
      if ((await this.startedBy(name)) === sid) found.push(name);
    }
    return found;
  }

  /** The tree read, once: the first read of it, or the one under way. */
  private readOnce(agyid: string, root: Root): Promise<void> {
    root.read ??= this.readAgain(agyid, root);
    return root.read;
  }

  /** The tree read again, after the read under way when there is one. */
  private readAgain(agyid: string, root: Root): Promise<void> {
    if (root.reading !== null) {
      root.again = true;
      return root.reading;
    }
    root.reading = (async () => {
      do {
        root.again = false;
        try {
          await this.readTree(agyid, root);
        } catch (error) {
          this.deps.log.error(`agy: ${agyid}: descendants not read: ${errorText(error)}`);
        }
      } while (root.again);
    })().finally(() => {
      root.reading = null;
    });
    root.read ??= root.reading;
    return root.reading;
  }

  private async readTree(agyid: string, root: Root): Promise<void> {
    const brainRoot = this.brainRoot();
    const found = new Map<string, Found>();
    if (brainRoot !== undefined) {
      const seen = new Set([agyid]);
      let level = [agyid];
      while (level.length > 0) {
        const next: string[] = [];
        for (const parent of level) {
          for (const child of await this.subagentsOf(brainRoot, parent, root.sid)) {
            if (seen.has(child.id)) continue;
            seen.add(child.id);
            const file = path.join(
              brainRoot,
              child.id,
              ".system_generated",
              "logs",
              "transcript_full.jsonl",
            );
            const scan = await readOn(file, root.found.get(child.id)?.scan);
            found.set(child.id, {
              parent,
              ...(child.role !== undefined ? { role: child.role } : {}),
              ...(child.typeName !== undefined ? { typeName: child.typeName } : {}),
              ...(child.state !== undefined ? { state: child.state } : {}),
              scan,
            });
            next.push(child.id);
          }
        }
        level = next;
      }
    }
    root.found = found;
    if (root.running && brainRoot !== undefined && this.watch(agyid, root, brainRoot)) {
      // A change between this read and the watches just set is read now.
      root.again = true;
    }
    const shown = JSON.stringify(this.nest(agyid, root));
    const before = root.shown;
    root.shown = shown;
    if (before !== undefined && before !== shown) this.deps.changed(root.sid);
  }

  /** The subagents conversation `id` started, by agy's records of them, in
   * the order of their ids: each a file in its `subagents/` named by the id
   * of the child it names (a symbolic link read through). A child the daemon
   * has a record of as another session's conversation is left out. */
  private async subagentsOf(
    brainRoot: string,
    id: string,
    sid: string,
  ): Promise<Array<{ id: string; role?: string; typeName?: string; state?: string }>> {
    const dir = path.join(brainRoot, id, ".system_generated", "subagents");
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const found: Array<{ id: string; role?: string; typeName?: string; state?: string }> = [];
    // By name, so that a listing in another order is the same tree.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith(".json")) continue;
      const child = entry.name.slice(0, -".json".length);
      if (!parseWith(AgyIdSchema, child).ok || conversationDir(brainRoot, child) === null) continue;
      if (conversationDir(this.deps.agyDir, child) === null) continue;
      const text = await readText(path.join(dir, entry.name));
      const read = text === null ? null : parseWith(SubagentRecordTextSchema, text);
      if (!read?.ok || read.value.conversationId !== child) continue;
      const startedBy = await this.startedBy(child);
      if (startedBy !== undefined && startedBy !== sid) continue;
      const { subagentDescriptor: descriptor, state } = read.value;
      found.push({
        id: child,
        ...(descriptor?.role !== undefined ? { role: descriptor.role } : {}),
        ...(descriptor?.typeName !== undefined ? { typeName: descriptor.typeName } : {}),
        ...(state !== undefined ? { state } : {}),
      });
    }
    return found;
  }

  /** Sets the watches of `root`'s tree to its directories: the `subagents/`
   * of the root and of each descendant, and each descendant's `logs/`. True
   * when one was added. */
  private watch(agyid: string, root: Root, brainRoot: string): boolean {
    const wanted = new Map<string, { top: string; accept: (name: string | null) => boolean }>();
    const any = () => true;
    const transcript = (name: string | null) => name === null || name === "transcript_full.jsonl";
    for (const id of [agyid, ...root.found.keys()]) {
      const top = path.join(brainRoot, id);
      wanted.set(path.join(top, ".system_generated", "subagents"), { top, accept: any });
      if (id !== agyid) {
        wanted.set(path.join(top, ".system_generated", "logs"), { top, accept: transcript });
      }
    }
    for (const [dir, watch] of root.watches) {
      if (wanted.has(dir)) continue;
      watch.close();
      root.watches.delete(dir);
    }
    let added = false;
    for (const [dir, { top, accept }] of wanted) {
      if (root.watches.has(dir)) continue;
      const made = watchDirectoryBelow(
        dir,
        top,
        accept,
        () => void this.readAgain(agyid, root),
        this.deps.log,
        this.watchDir,
      );
      if (made === null) continue;
      root.watches.set(dir, made);
      added = true;
    }
    return added;
  }

  private unwatch(root: Root): void {
    for (const watch of root.watches.values()) watch.close();
    root.watches.clear();
  }

  /** Whether conversation `agyid`'s tree has a watch of `dir`. */
  watching(agyid: string, dir: string): boolean {
    return this.roots.get(agyid)?.watches.has(dir) === true;
  }

  /** `root`'s descendants as the session's status carries them. */
  private nest(agyid: string, root: Root): AgyDescendant[] {
    const childrenOf = (parent: string): AgyDescendant[] =>
      [...root.found]
        .filter(([, f]) => f.parent === parent)
        .map(([id, f]) => ({
          agyid: id,
          ...(f.role !== undefined ? { role: f.role } : {}),
          ...(f.typeName !== undefined ? { type_name: f.typeName } : {}),
          ...(f.state !== undefined ? { state: f.state } : {}),
          ...(f.scan.model !== undefined ? { model: f.scan.model } : {}),
          ...(f.scan.lastAt !== undefined ? { last_at: f.scan.lastAt } : {}),
          in_turn: f.scan.inTurn,
          children: childrenOf(id),
        }));
    return childrenOf(agyid);
  }

  /** Every watch closed: the daemon is stopping. */
  close(): void {
    for (const root of this.roots.values()) this.unwatch(root);
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch {
    return null;
  }
}
