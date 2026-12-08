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
import { errorText, jsonText, type Output, parseWith } from "@ccmsg/protocol/parse";
import type { AgyAnswer } from "./agy.ts";
import { openFile, readTextOrNull, statFile } from "./agy-files.ts";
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
const TranscriptLineSchema = v.looseObject({
  type: v.optional(v.string()),
  created_at: v.optional(v.string()),
  model: v.optional(v.nullable(v.string())),
  tool_calls: v.optional(v.nullable(v.array(JsonValueSchema))),
});
type TranscriptLine = Output<typeof TranscriptLineSchema>;
const TranscriptLineTextSchema = jsonText(TranscriptLineSchema);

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
function endsTurn(line: TranscriptLine): boolean {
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
  const stated = await statFile(file);
  if (!stated.ok) return { ino: 0, offset: 0, inTurn: true };
  const stat = stated.value;
  const next: TranscriptScan =
    scan !== undefined && scan.ino === stat.ino && stat.size >= scan.offset
      ? { ...scan }
      : { ino: stat.ino, offset: 0, inTurn: true };
  if (stat.size <= next.offset) return next;
  const opened = await openFile(file);
  if (!opened.ok) return next;
  const handle = opened.value;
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

/** What agy's record of a subagent says of it. */
interface ChildRecord {
  role?: string;
  typeName?: string;
  state?: string;
}

/** One descendant as found: its parent's id, what agy's record of it says,
 * and what its transcript says. */
interface Found extends ChildRecord {
  parent: string;
  scan: TranscriptScan;
}

/** A child named in a `subagents/` directory: its record, or null when the
 * file is there but does not read (agy writing it). */
interface Child {
  id: string;
  record: ChildRecord | null;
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
  /** An event came since the last read began (a line of the root's output,
   * a change notified, the process started or ended): what a read at a
   * request may take in. */
  moved: boolean;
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
  /** By agyid, each conversation the daemon started that it knows of. */
  private readonly roots = new Map<string, Root>();
  /** The daemon's records of its conversations, read once for the roots
   * when no record was told (agy.ts's `recorded` tells each at the daemon's
   * start). */
  private known: Promise<void> | null = null;
  /** Whether a record was told. */
  private told = false;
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
        moved: false,
        watches: new Map(),
        shown: undefined,
      };
      this.roots.set(agyid, root);
    }
    return root;
  }

  /** The record of conversation `agyid` was saved or read (agy.ts's
   * `recorded`): the descendants are watched while it has a process. A tree
   * read before is read again as the process starts or ends; one not read yet
   * is read when first wanted (DR-0072 の追加の決定 2). */
  recorded(agyid: string, sid: string, running: boolean): void {
    this.told = true;
    const root = this.rootOf(agyid, sid);
    if (root.running === running) return;
    root.running = running;
    if (!running) this.unwatch(root);
    if (root.read !== null) void this.moved(agyid, root);
  }

  /** agy wrote a line of conversation `agyid`'s output: its tree is read
   * again, when it was read before. Resolves once that read is done. */
  wrote(agyid: string): Promise<void> {
    const root = this.roots.get(agyid);
    return root !== undefined && root.read !== null ? this.moved(agyid, root) : Promise.resolve();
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
      const descendants = nest(conversation.agyid, root.found);
      shown.push(descendants.length > 0 ? { ...conversation, descendants } : conversation);
    }
    return shown;
  }

  /** The conversation `agyid` for the Timeline of session `sid`: one `sid`
   * started, or one of its descendants (DR-0073 §1), in the trees kept. A
   * descendant not in them yet (a child just started) is looked for once
   * more in the trees of `sid`'s conversations an event came for since their
   * last read (DR-0072 の追加の決定 2). */
  async scope(sid: string, agyid: string): Promise<AgyAnswer<AgyScope>> {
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
    await this.knowRoots();
    const startedBy = this.roots.get(agyid)?.sid ?? (await this.startedBy(agyid));
    if (startedBy !== undefined) {
      if (startedBy !== sid) return notInScope;
      this.rootOf(agyid, sid);
      return { ok: true, value: { dir, brainRoot, descendant: false } };
    }
    const descendant = { ok: true, value: { dir, brainRoot, descendant: true } } as const;
    for (const [id, root] of this.roots) {
      if (root.sid === sid) await this.readOnce(id, root);
    }
    if (this.inTrees(sid, agyid)) return descendant;
    for (const [id, root] of this.roots) {
      if (root.sid !== sid) continue;
      if (root.reading !== null) await root.reading;
      else if (root.moved) await this.readAgain(id, root);
    }
    return this.inTrees(sid, agyid) ? descendant : notInScope;
  }

  private inTrees(sid: string, agyid: string): boolean {
    for (const root of this.roots.values()) {
      if (root.sid === sid && root.found.has(agyid)) return true;
    }
    return false;
  }

  /** The roots from the daemon's records, once, when none was told: a
   * daemon that read its records at its start told each of them already. */
  private knowRoots(): Promise<void> {
    if (this.told) return Promise.resolve();
    this.known ??= (async () => {
      let names: string[];
      try {
        names = await fs.promises.readdir(this.deps.agyDir);
      } catch {
        return;
      }
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const sid = await this.startedBy(name);
        if (sid !== undefined && sid !== "") this.rootOf(name, sid);
      }
    })();
    return this.known;
  }

  /** The session that started conversation `agyid` by the daemon's record,
   * when it has one. A record that does not read is no session's (one being
   * written or removed), and its conversation no one's to read. */
  private async startedBy(agyid: string): Promise<string | undefined> {
    const text = await readTextOrNull(path.join(this.deps.agyDir, agyid, "conversation.json"));
    if (text === null) return undefined;
    const read = parseWith(StartedByTextSchema, text);
    if (!read.ok || read.value.agyid !== agyid) return "";
    return read.value.created_by;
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
        root.moved = false;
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

  /** An event for `root`: read its tree again. Resolves once read. */
  private moved(agyid: string, root: Root): Promise<void> {
    root.moved = true;
    return this.readAgain(agyid, root);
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
            const before = root.found.get(child.id);
            // A record agy is writing (empty, cut short) keeps what it said
            // when it last read, with the child's descendants.
            const record = child.record ?? before;
            if (record === undefined) continue;
            seen.add(child.id);
            const file = path.join(
              brainRoot,
              child.id,
              ".system_generated",
              "logs",
              "transcript_full.jsonl",
            );
            const scan = await readOn(file, before?.scan);
            found.set(child.id, {
              parent,
              ...(record.role !== undefined ? { role: record.role } : {}),
              ...(record.typeName !== undefined ? { typeName: record.typeName } : {}),
              ...(record.state !== undefined ? { state: record.state } : {}),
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
    const shown = JSON.stringify(nest(agyid, found));
    const before = root.shown;
    root.shown = shown;
    if (before !== undefined && before !== shown) this.deps.changed(root.sid);
  }

  /** The subagents conversation `id` started, by agy's records of them, in
   * the order of their ids: each a file in its `subagents/` named by the id
   * of the child it names (a symbolic link read through). A child the daemon
   * has a record of as another session's conversation is left out, as is a
   * record that names another conversation than its file. A file that is
   * there but does not read is a child of no record yet. */
  private async subagentsOf(brainRoot: string, id: string, sid: string): Promise<Child[]> {
    const dir = path.join(brainRoot, id, ".system_generated", "subagents");
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    // By name, so that a listing in another order is the same tree.
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const found: Child[] = [];
    for (const entry of entries) {
      if (!(entry.isFile() || entry.isSymbolicLink()) || !entry.name.endsWith(".json")) continue;
      const child = entry.name.slice(0, -".json".length);
      if (!parseWith(AgyIdSchema, child).ok || conversationDir(brainRoot, child) === null) continue;
      if (conversationDir(this.deps.agyDir, child) === null) continue;
      const startedBy = await this.startedBy(child);
      if (startedBy !== undefined && startedBy !== sid) continue;
      const text = await readTextOrNull(path.join(dir, entry.name));
      if (text === null) continue;
      const read = parseWith(SubagentRecordTextSchema, text);
      if (!read.ok) {
        found.push({ id: child, record: null });
        continue;
      }
      if (read.value.conversationId !== child) continue;
      const { subagentDescriptor: descriptor, state } = read.value;
      found.push({
        id: child,
        record: {
          ...(descriptor?.role !== undefined ? { role: descriptor.role } : {}),
          ...(descriptor?.typeName !== undefined ? { typeName: descriptor.typeName } : {}),
          ...(state !== undefined ? { state } : {}),
        },
      });
    }
    return found;
  }

  /** Sets the watches of `root`'s tree to its directories: the `subagents/`
   * of the root and of each descendant, and each descendant's `logs/`. A
   * directory not created yet is watched through the nearest one above it
   * that exists, up to agy's brain root. True when one was added. */
  private watch(agyid: string, root: Root, brainRoot: string): boolean {
    const wanted = new Map<string, (name: string | null) => boolean>();
    const any = () => true;
    const transcript = (name: string | null) => name === null || name === "transcript_full.jsonl";
    for (const id of [agyid, ...root.found.keys()]) {
      wanted.set(path.join(brainRoot, id, ".system_generated", "subagents"), any);
      if (id !== agyid)
        wanted.set(path.join(brainRoot, id, ".system_generated", "logs"), transcript);
    }
    for (const [dir, watch] of root.watches) {
      if (wanted.has(dir)) continue;
      watch.close();
      root.watches.delete(dir);
    }
    let added = false;
    for (const [dir, accept] of wanted) {
      if (root.watches.has(dir)) continue;
      const made = watchDirectoryBelow(
        dir,
        brainRoot,
        accept,
        () => void this.moved(agyid, root),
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

  /** Every watch closed: the daemon is stopping. */
  close(): void {
    for (const root of this.roots.values()) this.unwatch(root);
  }
}

/** The descendants of conversation `agyid` as the session's status carries
 * them, from `found` (each with its parent's id) in one pass. */
function nest(agyid: string, found: ReadonlyMap<string, Found>): AgyDescendant[] {
  const byParent = new Map<string, Array<[string, Found]>>();
  for (const entry of found) {
    const siblings = byParent.get(entry[1].parent);
    if (siblings === undefined) byParent.set(entry[1].parent, [entry]);
    else siblings.push(entry);
  }
  const childrenOf = (parent: string): AgyDescendant[] =>
    (byParent.get(parent) ?? []).map(([id, f]) => ({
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
