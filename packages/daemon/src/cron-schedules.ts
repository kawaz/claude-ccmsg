// The Cron schedules of a session, put together from its transcript: Claude
// Code keeps them nowhere else, and restores them from the transcript on a
// resume (docs/findings/2026-10-25-cron-schedule-persistence.md). Read for the
// dump's context (session-dump.ts) and for the daemon's own restart, which
// holds a session with a live schedule out (auto-restart.ts, DR-0079 §9).
//
// A schedule is made by a CronCreate whose result names its id, and goes with
// a CronDelete of that id, and, for a one-shot, with the row Claude Code
// writes as it fires. The id is read off the result Claude Code records
// (`toolUseResult`), else off the result's text (`Scheduled one-shot task
// <id>`, `Scheduled recurring job <id>`); both forms are in transcripts.
import * as v from "valibot";
import {
  isKnownContentBlock,
  isKnownToolResultContentBlock,
  isKnownToolUse,
  isKnownTranscriptRow,
  parseWith,
  ToolUseSchema,
  type ContentBlock,
  type ToolResultBlock,
  type TranscriptRow,
} from "@ccmsg/protocol";

/** One schedule as its CronCreate made it: its id, the call's cron and
 * prompt, whether it recurs, when its result was written (epoch ms, absent
 * when the row's time does not read), and how many days a recurring one
 * lives as its result says (absent when it says none). */
export interface CronSchedule {
  taskId: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  createdAt?: number;
  expiresInDays?: number;
}

/** The result CronCreate records (`toolUseResult`): the schedule's id and
 * whether it recurs. */
const CronCreateResultSchema = v.looseObject({
  id: v.pipe(v.string(), v.nonEmpty()),
  recurring: v.optional(v.boolean()),
});

/** The row Claude Code writes as a schedule fires, read for the schedule's
 * id. Versions that write no `taskId` there leave the one-shot live. */
const ScheduledFireSchema = v.looseObject({
  type: v.literal("system"),
  subtype: v.literal("scheduled_task_fire"),
  taskId: v.pipe(v.string(), v.nonEmpty()),
});

/** The result's text: the kind and the id (`task` / `job`, both written). */
const CREATED_TEXT_RE = /Scheduled (one-shot|recurring) (?:task|job) ([A-Za-z0-9_-]+)/;

/** How long a recurring schedule lives, as the result's text says it. */
const EXPIRY_TEXT_RE = /Auto-expires after (\d+) days?\b/;

/** What a line must hold for CronSchedules to read it, before it is parsed:
 * a call, a fire, or (while a call waits) a result. */
export function isCronCandidate(line: string, waiting: boolean): boolean {
  return (
    line.includes('"name":"Cron') ||
    line.includes('"scheduled_task_fire"') ||
    (waiting && line.includes('"tool_result"'))
  );
}

/** A call of CronCreate or CronDelete waiting for its result. */
type PendingCron =
  | { name: "CronCreate"; cron: string; prompt: string; recurring: boolean }
  | { name: "CronDelete"; id: string };

function resultText(block: ToolResultBlock): string {
  const content = block.content;
  if (typeof content === "string") return content;
  return content
    .flatMap((item) =>
      isKnownToolResultContentBlock(item) && item.type === "text" ? [item.text] : [],
    )
    .join("\n");
}

function toolResults(content: string | readonly ContentBlock[]): ToolResultBlock[] {
  if (typeof content === "string") return [];
  return content.flatMap((block) =>
    isKnownContentBlock(block) && block.type === "tool_result" ? [block] : [],
  );
}

/** The schedules of one transcript, row by row in its order. */
export class CronSchedules {
  readonly #pending = new Map<string, PendingCron>();
  readonly #schedules = new Map<string, CronSchedule>();
  #unidentified = 0;

  /** Whether a call is waiting for its result (isCronCandidate). */
  get waiting(): boolean {
    return this.#pending.size > 0;
  }

  take(row: TranscriptRow): void {
    const fire = parseWith(ScheduledFireSchema, row);
    if (fire.ok) {
      if (this.#schedules.get(fire.value.taskId)?.recurring === false) {
        this.#schedules.delete(fire.value.taskId);
      }
      return;
    }
    if (!isKnownTranscriptRow(row)) return;
    if (row.type === "assistant") {
      for (const block of row.message.content) {
        if (!isKnownContentBlock(block) || block.type !== "tool_use") continue;
        const tool = parseWith(ToolUseSchema, block);
        if (!tool.ok || !isKnownToolUse(tool.value)) continue;
        const use = tool.value;
        if (use.name === "CronCreate") {
          const { cron, prompt, recurring } = use.input;
          this.#pending.set(use.id, { name: "CronCreate", cron, prompt, recurring });
        } else if (use.name === "CronDelete") {
          this.#pending.set(use.id, { name: "CronDelete", id: use.input.id });
        }
      }
      return;
    }
    if (row.type !== "user") return;
    const results = toolResults(row.message.content);
    for (const block of results) {
      const pending = this.#pending.get(block.tool_use_id);
      if (pending === undefined) continue;
      this.#pending.delete(block.tool_use_id);
      if (block.is_error === true) continue;
      if (pending.name === "CronDelete") {
        this.#schedules.delete(pending.id);
        continue;
      }
      const text = resultText(block);
      // The row's toolUseResult is the result of its one tool_result.
      const recorded =
        results.length === 1 ? parseWith(CronCreateResultSchema, row.toolUseResult) : undefined;
      const written = CREATED_TEXT_RE.exec(text);
      const taskId = recorded?.ok === true ? recorded.value.id : written?.[2];
      if (taskId === undefined) {
        this.#unidentified += 1;
        continue;
      }
      const recurring =
        (recorded?.ok === true ? recorded.value.recurring : undefined) ??
        (written !== null ? written[1] === "recurring" : pending.recurring);
      const days = recurring ? EXPIRY_TEXT_RE.exec(text)?.[1] : undefined;
      const createdAt = Date.parse(row.timestamp);
      this.#schedules.set(taskId, {
        taskId,
        cron: pending.cron,
        prompt: pending.prompt,
        recurring,
        ...(!Number.isNaN(createdAt) ? { createdAt } : {}),
        ...(days !== undefined ? { expiresInDays: Number(days) } : {}),
      });
    }
  }

  /** The schedules made and not deleted (nor, for a one-shot, fired), by id. */
  schedules(): CronSchedule[] {
    return [...this.#schedules.values()];
  }

  /** Whether a schedule may be live at `now`: one not expired by the days its
   * result names, or a CronCreate that succeeded without an id to read
   * (taken as live, its end unknown). */
  live(now: number): boolean {
    if (this.#unidentified > 0) return true;
    for (const schedule of this.#schedules.values()) {
      const { createdAt, expiresInDays } = schedule;
      if (createdAt === undefined || expiresInDays === undefined) return true;
      if (createdAt + expiresInDays * DAY_MS > now) return true;
    }
    return false;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
