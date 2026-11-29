// The models agy has, as the tool `agy` names them (DR-0066 §3, K2): the
// daemon reads `agy models` and makes a series name of each model id, so a
// caller names `carbon` and an effort, and the daemon gives agy the id of the
// series' newest version at that effort (`gemini-4-carbon-high`).
//
// The list is read when the daemon starts and kept in a file of the state
// dir, which the next start answers from until its own read is done; a run
// that names a series or an effort the list does not have reads it once more
// before it is refused. Nothing reads it on a timer.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import { AGY_EFFORTS, type AgyEffort, AgyEffortSchema } from "@ccmsg/protocol/agy";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { AgyConfig } from "./config.ts";
import { withoutEnvPatterns } from "./env-patterns.ts";
import { userTempDir, withTmpdir } from "./user-temp-dir.ts";

/** How long `agy models` may take before it is stopped and counted as not
 * read (it answers in about 3 s). */
export const AGY_MODELS_WAIT_MS = 15_000;

// --- the series of the ids (pure) ---------------------------------------------------

/** The model ids `agy models` printed: the first field of each line of
 * `<id>\t<name>`. Its other lines (`Fetching available models...`) have no
 * tab. */
export function agyModelIds(stdout: string): string[] {
  const ids: string[] = [];
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    if (id !== "") ids.push(id);
  }
  return ids;
}

/** A word of an id that is a version: digits and dots alone. */
const VERSION_WORD = /^[0-9][0-9.]*$/;

function isEffort(word: string): word is AgyEffort {
  return parseWith(AgyEffortSchema, word).ok;
}

/** What an id says: its series, its version's numbers and its effort. The
 * last `-` word is the effort when it is one of agy's; of the words before
 * it, the first (the provider: `gemini`, `claude`, `gpt`) and the version
 * words are left out, and the rest joined by `-` is the series. An id with
 * no word left for a series says none. */
export function agyIdParts(
  id: string,
): { series: string; version: number[]; effort?: AgyEffort } | undefined {
  const words = id.split("-");
  const last = words.at(-1);
  const effort = words.length > 1 && last !== undefined && isEffort(last) ? last : undefined;
  const rest = (effort !== undefined ? words.slice(0, -1) : words).slice(1);
  const version = rest
    .filter((w) => VERSION_WORD.test(w))
    .flatMap((w) => w.split("."))
    .filter((n) => n !== "")
    .map(Number);
  const series = rest.filter((w) => !VERSION_WORD.test(w)).join("-");
  if (series === "") return undefined;
  return { series, version, ...(effort !== undefined ? { effort } : {}) };
}

/** The version `a` is newer than `b` by: positive when newer, 0 when the
 * same. Compared number by number; of two that agree as far as the shorter
 * goes, the longer is newer. */
function versionOrder(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x !== y) return x - y;
  }
  return 0;
}

/** One series as the tool offers it: the ids of its newest version, by
 * effort, and the id without an effort when there is one. */
export interface AgySeries {
  readonly version: readonly number[];
  readonly byEffort: ReadonlyMap<AgyEffort, string>;
  readonly bare: string | undefined;
}

/** The series of `ids`, in the order their first id comes, each of its
 * newest version only. Two ids of one series and one version at the same
 * effort (two providers giving one series name) keep the first. */
export function agySeriesOf(ids: readonly string[]): Map<string, AgySeries> {
  const series = new Map<string, AgySeries>();
  for (const id of ids) {
    const parts = agyIdParts(id);
    if (parts === undefined) continue;
    const had = series.get(parts.series);
    const order = had === undefined ? 1 : versionOrder(parts.version, had.version);
    if (order < 0) continue;
    const base: AgySeries =
      had === undefined || order > 0
        ? { version: parts.version, byEffort: new Map(), bare: undefined }
        : had;
    if (parts.effort === undefined) {
      series.set(parts.series, { ...base, bare: base.bare ?? id });
      continue;
    }
    const byEffort = new Map(base.byEffort);
    if (!byEffort.has(parts.effort)) byEffort.set(parts.effort, id);
    series.set(parts.series, { ...base, byEffort });
  }
  return series;
}

/** The series the tool offers, of those agy has (kawaz 2026-11-29: hydrogen,
 * neon and carbon, and none of the others). */
export const AGY_OFFERED_SERIES: readonly string[] = ["hydrogen", "neon", "carbon"];

/** The series of `ids` the tool offers: those named in `names`, in its
 * order; every series when `names` is `"all"`. */
export function agyOfferedSeriesOf(
  ids: readonly string[],
  names: readonly string[] | "all",
): Map<string, AgySeries> {
  const all = agySeriesOf(ids);
  if (names === "all") return all;
  const offered = new Map<string, AgySeries>();
  for (const name of names) {
    const s = all.get(name);
    if (s !== undefined) offered.set(name, s);
  }
  return offered;
}

/** A series' efforts, in agy's order. */
export function agyEffortsOf(s: AgySeries): AgyEffort[] {
  return AGY_EFFORTS.filter((e) => s.byEffort.has(e));
}

/** The model id a run of series `model` at `effort` goes to agy as, or why
 * there is none. Without an effort: `medium` when the series has it, its one
 * effort when it has one, its id without an effort when it has that. */
export function agyModelFor(
  series: ReadonlyMap<string, AgySeries>,
  model: string,
  effort: AgyEffort | undefined,
): { ok: true; id: string } | { ok: false; msg: string } {
  const s = series.get(model);
  if (s === undefined) {
    return {
      ok: false,
      msg: `model ${model} は agy の一覧に無い。${[...series.keys()].join(" / ")} のどれかにする`,
    };
  }
  const efforts = agyEffortsOf(s);
  if (effort !== undefined) {
    const id = s.byEffort.get(effort);
    if (id !== undefined) return { ok: true, id };
    return {
      ok: false,
      msg:
        efforts.length === 0
          ? `${model} は effort を持たない。effort を外す`
          : `${model} に effort ${effort} は無い。${efforts.join(" / ")} のどれかにする`,
    };
  }
  const medium = s.byEffort.get("medium");
  if (medium !== undefined) return { ok: true, id: medium };
  const only =
    efforts.length === 1 && efforts[0] !== undefined ? s.byEffort.get(efforts[0]) : undefined;
  if (only !== undefined) return { ok: true, id: only };
  if (s.bare !== undefined) return { ok: true, id: s.bare };
  return { ok: false, msg: `${model} は effort を書く。${efforts.join(" / ")} のどれかにする` };
}

/** What a recorded model id says to a reader of status: its series and its
 * effort, the effort recorded beside it when the id has none. An id of no
 * series is said as it is. */
export function agyModelView(
  id: string,
  effort: AgyEffort | undefined,
): { model: string; effort?: AgyEffort } {
  const parts = agyIdParts(id);
  const shown = parts?.effort ?? effort;
  return { model: parts?.series ?? id, ...(shown !== undefined ? { effort: shown } : {}) };
}

/** `agy models` started without a shell, its output read through pipes. */
function spawnModels(argv: string[], env: Record<string, string>) {
  return Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
}
type ModelsProcess = ReturnType<typeof spawnModels>;

// --- the list, read and kept --------------------------------------------------------

const ModelsFileSchema = v.object({ ids: v.array(v.string()), read_at: v.string() });
const ModelsFileTextSchema = jsonText(ModelsFileSchema);

export interface AgyModelsDeps {
  /** The file the list is kept in. */
  file: string;
  config: AgyConfig | undefined;
  /** The series the tool offers (AGY_OFFERED_SERIES), or `"all"`. */
  offered: readonly string[] | "all";
  baseEnv: Readonly<Record<string, string | undefined>>;
  now(): number;
  log: { info(msg: string): void; error(msg: string): void };
  waitMs?: number;
}

/** The daemon's list of agy's models. */
export class AgyModels {
  private series: Map<string, AgySeries> | undefined;
  private reading: Promise<void> | undefined;
  /** Why the last read gave no list, for a refusal when there is none. */
  private lastFailure: string | undefined;

  constructor(private readonly deps: AgyModelsDeps) {}

  /** At the daemon's start: the kept list, then a read of `agy models` in the
   * background. */
  async load(): Promise<void> {
    try {
      const kept = parseWith(
        ModelsFileTextSchema,
        await fs.promises.readFile(this.deps.file, "utf8"),
      );
      if (kept.ok) this.series = agyOfferedSeriesOf(kept.value.ids, this.deps.offered);
      else this.deps.log.error(`agy models: ${this.deps.file} unreadable: ${kept.failure.summary}`);
    } catch {
      // none kept yet
    }
    void this.read();
  }

  /** Read `agy models` once, or join the read under way. A read that gives
   * no id leaves the list as it was. */
  read(): Promise<void> {
    if (this.reading !== undefined) return this.reading;
    const reading = this.readOnce().finally(() => {
      this.reading = undefined;
    });
    this.reading = reading;
    return reading;
  }

  /** The list: the one there is, or, while the first read is under way with
   * none kept, the one it gives. */
  async list(): Promise<ReadonlyMap<string, AgySeries> | undefined> {
    if (this.series === undefined && this.reading !== undefined) await this.reading;
    return this.series;
  }

  /** Why there is no list, in words. */
  missing(): string {
    if (this.deps.config === undefined) return "config に agy の節が無い";
    return this.lastFailure ?? "agy models をまだ読んでいない";
  }

  /** The model id of series `model` at `effort`, the list read once more
   * when it has neither; `undefined` when there is no list at all. */
  async resolve(
    model: string,
    effort: AgyEffort | undefined,
  ): Promise<{ ok: true; id: string } | { ok: false; msg: string } | undefined> {
    const first = await this.list();
    const found = first !== undefined ? agyModelFor(first, model, effort) : undefined;
    if (found?.ok === true) return found;
    await this.read();
    const again = this.series;
    return again !== undefined ? agyModelFor(again, model, effort) : found;
  }

  private async readOnce(): Promise<void> {
    const config = this.deps.config;
    if (config === undefined) return;
    const out = await this.run([...config.command, "models"], config);
    if (!out.ok) {
      this.lastFailure = out.why;
      this.deps.log.error(`agy models: ${out.why}`);
      return;
    }
    const ids = agyModelIds(out.stdout);
    if (ids.length === 0) {
      this.lastFailure = "agy models がモデルを 1 つも出さなかった";
      this.deps.log.error(`agy models: no model in its output`);
      return;
    }
    this.series = agyOfferedSeriesOf(ids, this.deps.offered);
    this.lastFailure = undefined;
    this.deps.log.info(`agy models: ${String(ids.length)} ids, ${String(this.series.size)} series`);
    await this.save(ids);
  }

  /** Run `argv` without a shell, in the environment agy's conversations get
   * (§2), stopped after the wait. */
  private async run(
    argv: string[],
    config: AgyConfig,
  ): Promise<{ ok: true; stdout: string } | { ok: false; why: string }> {
    let proc: ModelsProcess;
    try {
      proc = spawnModels(
        argv,
        withTmpdir(
          withoutEnvPatterns(this.deps.baseEnv, config.clean_env, config.keep_env),
          userTempDir(),
        ),
      );
    } catch (e) {
      return { ok: false, why: `agy models を起こせなかった: ${errorText(e)}` };
    }
    const waitMs = this.deps.waitMs ?? AGY_MODELS_WAIT_MS;
    const timer = setTimeout(() => proc.kill(), waitMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code === 0) return { ok: true, stdout };
    const said = stderr.trim().split("\n").at(-1) ?? "";
    return {
      ok: false,
      why: `agy models が終了コード ${String(code)} で終わった${said !== "" ? `: ${said}` : ""}`,
    };
  }

  /** Keep `ids` in the file whole (a temporary file renamed over it). */
  private async save(ids: readonly string[]): Promise<void> {
    const text = JSON.stringify({ ids, read_at: new Date(this.deps.now()).toISOString() });
    const tmp = `${this.deps.file}.${String(process.pid)}-${randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(this.deps.file), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(tmp, text, { mode: 0o600 });
      await fs.promises.rename(tmp, this.deps.file);
    } catch (e) {
      this.deps.log.error(`agy models: ${this.deps.file} not written: ${errorText(e)}`);
      await fs.promises.rm(tmp, { force: true });
    }
  }
}
