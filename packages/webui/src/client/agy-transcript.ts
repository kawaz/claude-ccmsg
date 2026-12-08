// agy's own transcript of a conversation (`transcript_full.jsonl`, one step a
// line), read into the Timeline's model (transcript-model.ts's ParsedLine), so
// an agy conversation's Timeline draws with the parts a Claude Code one does.
// Pure: AgyTimeline groups and draws what this returns.
//
// A step is one of (measured 2026-11-29 over 189 conversations of agy 1.5):
//
// - USER_INPUT: what agy was asked. `content` holds it inside
//   `<USER_REQUEST>`, with metadata agy adds after it
// - PLANNER_RESPONSE: the model's turn: `thinking`, `content` (the words to the
//   asker) and `tool_calls` (`{name, args}`), any of them
// - GENERIC: the result of one tool call. The calls of a PLANNER_RESPONSE are
//   answered in order by the GENERIC steps that follow it, up to the next
//   PLANNER_RESPONSE (every conversation but one, whose turn was cut off
//   between). `content` starts with the call's `Created At:` / `Completed At:`
//   lines, `status` is `ERROR` for a call that failed, with `error`. A long
//   result is cut short: its content says the whole output is in
//   `file://…/brain/<agyid>/.system_generated/steps/<n>/output.txt` (`n` the
//   GENERIC step's own index, 13 of 13 such steps) and goes on with a preview.
//   The file holds the content as it would have been, time lines first
// - SYSTEM_MESSAGE, CHECKPOINT, ERROR_MESSAGE: what agy's harness added
import * as v from "valibot";
import {
  JsonObjectSchema,
  type JsonObject,
  jsonText,
  type Output,
  parseWith,
} from "@ccmsg/protocol";
import { agyName } from "./agy-note.ts";
import {
  type FileToolResult,
  lineByteOffsets,
  type ParsedLine,
  type Segment,
} from "./transcript-model.ts";

const StepSchema = v.looseObject({
  step_index: v.pipe(v.number(), v.integer(), v.minValue(0)),
  type: v.string(),
  status: v.optional(v.string()),
  created_at: v.optional(v.string()),
  content: v.optional(v.string()),
  thinking: v.optional(v.string()),
  error: v.optional(v.string()),
  tool_calls: v.optional(v.array(v.looseObject({ name: v.string(), args: JsonObjectSchema }))),
});
const StepTextSchema = jsonText(StepSchema);
type Step = Output<typeof StepSchema>;
type ToolCall = NonNullable<Step["tool_calls"]>[number];

/** What a tool call was answered with: the text and whether the call failed. */
interface CallResult {
  text: string;
  isError: boolean;
}

/** The lines of one agy conversation's Timeline, with a key each that stays
 * the same across reads of a transcript that only grew, and across older
 * lines read in front of them (`offsets`, as groupTimelineLines takes them). */
export interface AgyTimelineLines {
  lines: ParsedLine[];
  offsets: number[];
  /** The byte offset in the transcript of the step's line each line is drawn
   * from (the raw view's key of that line, rawTranscriptRowsFrom). */
  sources: number[];
  /** The position of the step a result step (GENERIC) is drawn in, by the
   * result step's position: a call's result is drawn in its call's card, so
   * the result step has no line of its own (DR-0073 §7). */
  drawnAt: ReadonlyMap<string, string>;
}

/** The text between `<USER_REQUEST>` and its end, or the whole content when
 * agy did not wrap it. */
function userRequest(content: string): string {
  const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return match?.[1] ?? content;
}

/** A GENERIC step's content without the call's time lines agy puts first. */
function resultText(content: string): string {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  let start = 0;
  while (start < lines.length && /^(Created|Completed) At: /.test(lines[start] ?? "")) start++;
  return lines.slice(start).join("\n");
}

/** The whole output of a tool call agy cut short, as read from the daemon
 * (`agy_step_output_read`): the file's text, or why it could not be read. */
export type StepOutput = { kind: "text"; text: string } | { kind: "failed"; reason: string };

const TRUNCATED_OUTPUT =
  /The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/\S*?\/brain\/([^/\s]+)\/\.system_generated\/steps\/(\d+)\/output\.txt\./;

/** The step whose `steps/<n>/output.txt` holds the whole output a GENERIC
 * step's `content` was cut short of, or null when it was not cut short or
 * names a file of another conversation than `agyid`. */
export function truncatedOutputStep(content: string, agyid: string): number | null {
  const match = TRUNCATED_OUTPUT.exec(content);
  if (match === null || match[1] !== agyid) return null;
  return Number(match[2]);
}

/** The steps of transcript `raws` of conversation `agyid` whose whole output
 * is kept in a file (truncatedOutputStep), in the transcript's order. */
export function truncatedOutputSteps(raws: readonly string[], agyid: string): number[] {
  const found: number[] = [];
  for (const raw of raws) {
    const read = parseWith(StepTextSchema, raw);
    if (!read.ok || read.value.type !== "GENERIC") continue;
    const step = truncatedOutputStep(read.value.content ?? "", agyid);
    if (step !== null) found.push(step);
  }
  return found;
}

function callResult(
  step: Step,
  agyid: string,
  outputs: ReadonlyMap<number, StepOutput>,
): CallResult {
  const isError = step.status === "ERROR";
  const content = step.content ?? step.error ?? "";
  const kept = truncatedOutputStep(content, agyid);
  const output = kept === null ? undefined : outputs.get(kept);
  if (output?.kind === "text") return { text: resultText(output.text), isError };
  if (output?.kind === "failed") {
    return {
      text: `${resultText(content)}\n\n(全文を読めなかった: ${output.reason})`,
      isError,
    };
  }
  return { text: resultText(content), isError };
}

const RunCommandArgsSchema = v.looseObject({
  CommandLine: v.string(),
  toolSummary: v.optional(v.string()),
});
const PathArgsSchema = v.looseObject({
  Path: v.string(),
  StartLine: v.optional(v.number()),
  EndLine: v.optional(v.number()),
});
const WriteFileArgsSchema = v.looseObject({ Path: v.string(), Content: v.string() });
const InvokeSubagentArgsSchema = v.looseObject({
  Role: v.string(),
  TypeName: v.string(),
  Prompt: v.string(),
  Model: v.optional(v.string()),
});
const SendMessageArgsSchema = v.looseObject({ Recipient: v.string(), Message: v.string() });
const EditFileArgsSchema = v.looseObject({
  Path: v.string(),
  Target: v.string(),
  Replacement: v.string(),
});

/** A read_file result's text (`Showing lines <a>-<b> of <n>`, then each line
 * as `<k>: <text>`) as the file's text and the lines it covers; null for any
 * other text. */
function readFileText(text: string): { content: string; start: number; end: number } | null {
  const [head, ...rest] = text.split("\n");
  const range = /^Showing lines (\d+)-(\d+) of \d+$/.exec(head ?? "");
  if (range === null) return null;
  const start = Number(range[1]);
  const lines: string[] = [];
  for (const [i, line] of rest.entries()) {
    const prefix = `${String(start + i)}: `;
    if (line.startsWith(prefix)) lines.push(line.slice(prefix.length));
    else if (line === `${String(start + i)}:`) lines.push("");
    else if (i === rest.length - 1 && line === "") break;
    else return null;
  }
  return { content: lines.join("\n"), start, end: Number(range[2]) };
}

function readFileSegment(id: string, args: JsonObject, result: CallResult | null): Segment | null {
  const read = parseWith(PathArgsSchema, args);
  if (!read.ok) return null;
  const { Path, StartLine, EndLine } = read.value;
  const file = result === null || result.isError ? null : readFileText(result.text);
  const offset = file?.start ?? StartLine ?? null;
  const end = file?.end ?? EndLine;
  const fileResult: FileToolResult | null =
    result === null
      ? null
      : file !== null
        ? { kind: "text", content: file.content }
        : result.isError
          ? { kind: "error", message: result.text }
          : { kind: "text", content: result.text };
  return {
    kind: "file-read",
    toolUseId: id,
    path: Path,
    offset,
    limit: offset !== null && end !== undefined ? end - offset + 1 : null,
    result: fileResult,
  };
}

/** The segments one tool call is drawn as: the Timeline's card of the tool it
 * is like (run_command as Bash, read_file / write_file / edit_file as Read /
 * Write / Edit, invoke_subagent / send_message as Agent / SendMessage), or the
 * card of a tool with no card of its own. A Write or Edit card shows no
 * result, so one that failed has its result after it; an Agent or SendMessage
 * card's result is after it, as a Claude Code session's is. agy names a
 * subagent by its role and the recipient of a message by its conversation
 * id, drawn as an agy conversation is named (agyName). */
function callSegments(id: string, call: ToolCall, result: CallResult | null): Segment[] {
  const generic: Segment = {
    kind: "tool-use",
    toolUseId: id,
    name: call.name,
    input: call.args,
    result,
  };
  const after: Segment[] =
    result === null
      ? []
      : [{ kind: "tool-result", toolUseId: id, isError: result.isError, text: result.text }];
  const failed = result?.isError === true ? after : [];
  switch (call.name) {
    case "run_command": {
      const read = parseWith(RunCommandArgsSchema, call.args);
      if (!read.ok) return [generic];
      return [
        {
          kind: "bash-use",
          toolUseId: id,
          command: read.value.CommandLine,
          description: read.value.toolSummary ?? "",
          background: false,
          result,
          hasResult: result !== null,
        },
      ];
    }
    case "read_file":
      return [readFileSegment(id, call.args, result) ?? generic];
    case "write_file": {
      const read = parseWith(WriteFileArgsSchema, call.args);
      if (!read.ok) return [generic];
      return [
        { kind: "file-write", path: read.value.Path, content: read.value.Content },
        ...failed,
      ];
    }
    case "edit_file": {
      const read = parseWith(EditFileArgsSchema, call.args);
      if (!read.ok) return [generic];
      return [
        {
          kind: "file-edit",
          path: read.value.Path,
          oldString: read.value.Target,
          newString: read.value.Replacement,
        },
        ...failed,
      ];
    }
    case "invoke_subagent": {
      const read = parseWith(InvokeSubagentArgsSchema, call.args);
      if (!read.ok) return [generic];
      return [
        {
          kind: "agent-spawn",
          name: read.value.Role,
          agentType: read.value.TypeName,
          model: read.value.Model ?? "",
          description: "",
          prompt: read.value.Prompt,
          background: false,
        },
        ...after,
      ];
    }
    case "send_message": {
      const read = parseWith(SendMessageArgsSchema, call.args);
      if (!read.ok) return [generic];
      return [
        {
          kind: "agent-send",
          to: agyName(read.value.Recipient),
          summary: null,
          message: read.value.Message,
          messageType: "message",
        },
        ...after,
      ];
    }
    default:
      return [generic];
  }
}

/** The position on the Timeline of the lines step `step` is drawn as: its
 * `step_index`, in decimal (DR-0073 §2). Each line of the step has it, as the
 * rows of a Claude Code transcript have their uuid. */
function stepPosition(step: Step): string {
  return String(step.step_index);
}

/** A step drawn as a one-line fold with its text under it. */
function stepMeta(step: Step, raw: string): ParsedLine {
  const status = step.status !== undefined && step.status !== "DONE" ? `: ${step.status}` : "";
  return {
    kind: "meta",
    uuid: stepPosition(step),
    ts: step.created_at ?? null,
    type: step.type,
    summary: `${step.type}${status}`,
    raw: step.content ?? step.error ?? raw,
  };
}

/**
 * The lines of agy's transcript `raws` of conversation `agyid` as the
 * Timeline draws them: what agy was asked as the asker's bubble, its
 * thinking, its words to the asker as the agent's bubble, each tool call with
 * its result as a card, and what agy's harness added as a fold. Each line is
 * at the position of its step (`uuid`, the step's `step_index`). A result agy
 * cut short is its whole output from `outputs` (by the step it is kept
 * under) once read, and agy's preview till then. A line that does not read as
 * a step is shown as unreadable; an empty line is not shown.
 *
 * `start` is the byte offset in the transcript of `raws[0]` (the Timeline's
 * cache reads the tail and pages older, DR-0073 §11): each line's key is the
 * byte offset of its step's line, plus the line's place among the lines of
 * the step. Design rationale: keyed by byte offset as the session's own
 * Timeline is (transcript-model.ts's lineByteOffsets), so a key stays the same
 * when older lines are read in front, and the raw view's rows line up. A step
 * is drawn as at most 3 + its tool calls lines, fewer than the bytes of its
 * line (each tool call alone is more than 20 bytes of JSON), so the keys of
 * one step never reach the next line's offset.
 */
export function agyTimelineLines(
  raws: readonly string[],
  agyid: string,
  outputs: ReadonlyMap<number, StepOutput> = new Map(),
  start = 0,
): AgyTimelineLines {
  const lineOffsets = lineByteOffsets(start, raws);
  const steps = raws.map((raw) => parseWith(StepTextSchema, raw));
  // Each call's result: the GENERIC steps after a PLANNER_RESPONSE answer its
  // calls in order.
  const results = new Map<string, CallResult>();
  const answered = new Set<number>();
  const drawnAt = new Map<string, string>();
  let waiting: Array<{ id: string; call: Step }> = [];
  steps.forEach((read, i) => {
    if (!read.ok) return;
    const step = read.value;
    if (step.type === "PLANNER_RESPONSE") {
      waiting = (step.tool_calls ?? []).map((_, j) => ({
        id: `${String(step.step_index)}-${String(j)}`,
        call: step,
      }));
    } else if (step.type === "GENERIC") {
      const next = waiting.shift();
      if (next === undefined) return;
      results.set(next.id, callResult(step, agyid, outputs));
      answered.add(i);
      drawnAt.set(stepPosition(step), stepPosition(next.call));
    } else {
      waiting = [];
    }
  });

  const lines: ParsedLine[] = [];
  const offsets: number[] = [];
  const sources: number[] = [];
  let current = start;
  const push = (key: number, line: ParsedLine) => {
    lines.push(line);
    offsets.push(key);
    sources.push(current);
  };
  steps.forEach((read, i) => {
    const raw = raws[i] ?? "";
    const base = lineOffsets[i] ?? start;
    current = base;
    if (raw === "") return;
    if (!read.ok) {
      push(base, { kind: "broken", raw, error: read.failure.summary });
      return;
    }
    const step = read.value;
    const ts = step.created_at ?? null;
    switch (step.type) {
      case "USER_INPUT":
        // What the session that called the tool agy asked, not a person's
        // prompt: no person writes into a conversation the tool started, so
        // it is drawn as an agent's spawn prompt is, a message from the parent.
        push(base, {
          kind: "turn",
          uuid: stepPosition(step),
          ts,
          role: "user",
          segments: [{ kind: "text", role: "user", text: userRequest(step.content ?? "") }],
          userMessageKind: "spawn-prompt",
        });
        return;
      case "PLANNER_RESPONSE": {
        const assistant = (key: number, segments: Segment[]) =>
          push(base + key, {
            kind: "turn",
            uuid: stepPosition(step),
            ts,
            role: "assistant",
            segments,
          });
        if (step.thinking !== undefined && step.thinking.trim() !== "") {
          assistant(0, [{ kind: "thinking", text: step.thinking }]);
        }
        if (step.content !== undefined && step.content.trim() !== "") {
          assistant(1, [{ kind: "text", role: "assistant", text: step.content }]);
        }
        (step.tool_calls ?? []).forEach((call, j) => {
          const id = `${String(step.step_index)}-${String(j)}`;
          assistant(2 + j, callSegments(id, call, results.get(id) ?? null));
        });
        if (step.status === "ERROR")
          push(base + 2 + (step.tool_calls?.length ?? 0), stepMeta(step, raw));
        return;
      }
      case "GENERIC":
        if (!answered.has(i)) push(base, stepMeta(step, raw));
        return;
      default:
        push(base, stepMeta(step, raw));
    }
  });
  return { lines, offsets, sources, drawnAt };
}
