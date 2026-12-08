// When each connected session last received input *from the user* — the
// ordering the sidebar's Sessions list is sorted by ("TL 上で最後にユーザ入力
// した時間の新しい順").
//
// "From the user" is deliberately narrower than `PeerInfo.last_activity_at`, which every row going into the session's conversation and every ccmsg tool its agent uses moves, and therefore tracks how busy the *agent* is, not when kawaz last said something. Two row kinds count, and nothing else:
//
//   1. a prompt the human typed into that session (`origin.kind === "human"`),
//   2. a standalone-ccmsg envelope from a person (`ccmsg-from="user"`), see
//      @ccmsg/protocol's ccmsg-direct-transcript.
//
// Structurally this is session-errors.ts' twin: the same one-pattern fold over
// the lines the transcript relay reads (DR-0045 §5), for the same reason
// (DR-0020 §2.1 (a) — the sidebar needs a field for *every* peer, so a per-sid
// session_status subscription is too expensive a source). A session is folded
// while its hooks module has a run named, so a prompt lands in the list as it
// is typed.
import {
  DIRECT_DELIVERY_USER_SENDER,
  isKnownTranscriptRow,
  mayContainDirectDelivery,
  parseDirectDeliveries,
  parseWith,
  queuedCommandPrompt,
  queuedPersonPrompt,
  TranscriptRowLineSchema,
  type TranscriptRow,
} from "@ccmsg/protocol";
import type { LineFold } from "./transcript-relay.ts";

/** `<command-args>` whose body holds at least one non-whitespace character —
 * the "the user actually wrote something" half of the slash-command rule in
 * classifyUserInputRow. The body is matched lazily rather than as "no `<`
 * allowed", so args carrying code or markup still count. The webui mirrors
 * this rule for its timeline display (packages/webui/src/client/transcript-model.ts
 * の parseSlashCommandPrompt) — the two are kept in sync so a row shown as a
 * user utterance is the same row counted as a prompt. */
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

function hasNonEmptyCommandArgs(content: string): boolean {
  return (content.match(COMMAND_ARGS_RE)?.[1] ?? "").trim() !== "";
}

/** Cheap string prefilter before JSON.parse, mirroring isApiErrorCandidate's
 * role: only rows that could carry one of the counted kinds are worth
 * parsing. `"kind":"human"` is the typed-prompt marker; the others admit a
 * slash command's arguments and the ccmsg envelopes (a prefilter is allowed
 * to be generous, only cheap). */
export function isUserInputCandidate(line: string): boolean {
  return (
    line.includes('"kind":"human"') ||
    line.includes("<command-args>") ||
    mayContainDirectDelivery(line)
  );
}

/** The timestamp to credit `row` with as user input, or undefined when the row
 * is not user input at all.
 *
 * The accepted kinds are recognized by wire fields, never by a catalog of
 * system-injection text prefixes (the approach webui's `classifyUserMessage`
 * needs because it must name *every* kind): asking only "is this the user
 * talking?" has an inclusion answer, and an inclusion rule cannot rot the way
 * an exclusion list does when the harness invents a new injection wrapper.
 *
 *   - `origin.kind === "human"` covers a typed prompt and a queued one
 *     (`promptSource` "typed"/"queued"), whatever content shape it carries —
 *     plain text, or the array a pasted image arrives as. Measured across the
 *     200 most recently written transcripts: every genuine prompt has it, and
 *     nothing else does (interrupt markers, `! <cmd>` rows, slash-command
 *     plumbing, teammate relays and tool_result echoes all lack `origin`).
 *   - ツールの実行中にユーザが入力したプロンプト: `type:"user"` の行を持たず、
 *     `queued_command` の attachment の行 (`attachment.origin.kind` が
 *     `human`) としてのみ記録される (DR-0035 §5)。Timeline がユーザの吹き出し
 *     として表示する行と同じ判定 (protocol の `queuedPersonPrompt`) で数え、
 *     画像のみのプロンプトも数える。
 *   - a standalone-ccmsg envelope with `ccmsg-from="user"` in a
 *     system-injected row is a person speaking through that route. The
 *     queue-operation copy of the same envelope is not a `type:"user"` row, so
 *     it is never counted. A message that arrived mid-turn is delivered by a
 *     `queued_command` attachment row instead, which counts the same way.
 *
 * Transcripts written before Claude Code carried `origin`/`promptSource` at
 * all (observed through 2026-01) yield nothing here. That is the honest answer
 * for them: those rows have no wire signal separating a prompt from a relay,
 * and a session old enough to predate the field is not one whose ordering is
 * being watched. Sessions with no value sort last (see webui's cmpByTsDesc).
 *
 * The row's own `timestamp` is credited: the question is when the message
 * landed in *this* session's timeline, which is what the reader is ordering
 * by. ただし `queued_command` の attachment の行の `timestamp` は、モデルへの
 * 配送の時刻ではなくキューへの投入の時刻 (ユーザが入力した時刻、DR-0062) で
 * あり、ファイル上で後に書かれる行 (ツールの結果など) より前の時刻になる場合がある。 */
export function classifyUserInputRow(row: TranscriptRow): string | undefined {
  if (!isKnownTranscriptRow(row)) return undefined;
  if (row.type !== "user" && row.type !== "attachment") return undefined;
  if (row.isSidechain) return undefined;
  const timestamp = row.timestamp;
  if (timestamp === "") return undefined;
  // ツールの実行中にユーザが入力したプロンプト (上の JSDoc を参照)。
  if (queuedPersonPrompt(row) !== null) return timestamp;
  const queued = queuedCommandPrompt(row);
  if (queued !== null) return isFromUser(queued) ? timestamp : undefined;
  if (row.type !== "user") return undefined;

  if (row.origin?.kind === "human") return timestamp;

  // A slash command the user typed with arguments (e.g. a /clear
  // whose <command-args> carries the next task's actual prompt). These rows
  // are command plumbing — no origin, no promptSource — but a non-empty args
  // body is text the user wrote, so it counts. A bare command (<command-args>
  // empty or absent) stays out: it repositions the session without saying
  // anything, and the plumbing around it is not the user talking.
  const content = row.message.content;
  if (typeof content !== "string") return undefined;
  if (content.includes("<command-name>") && hasNonEmptyCommandArgs(content)) return timestamp;

  if (row.promptSource !== "system") return undefined;
  return isFromUser(content) ? timestamp : undefined;
}

function isFromUser(text: string): boolean {
  return parseDirectDeliveries(text).some((d) => d.from === DIRECT_DELIVERY_USER_SENDER);
}

interface UserInputFold {
  lastAt?: string;
}

export interface SessionUserInputStore {
  /** The settled fold of each live session. */
  folds: Map<string, UserInputFold>;
}

export function createSessionUserInputStore(): SessionUserInputStore {
  return { folds: new Map() };
}

/** Last user-input time for `sid`, or undefined while the fold has found none
 * (the session is not live, a transcript too old to carry the wire fields,
 * or a session nobody has typed into yet). */
export function lastUserInputAt(store: SessionUserInputStore, sid: string): string | undefined {
  return store.folds.get(sid)?.lastAt;
}

/** The timestamp one transcript line credits as user input (classifyUserInputRow), or undefined when the line is not user input or does not read. Shared by the live fold below and the whole read of a session's transcript when the daemon first knows it (transcript-facts.ts), so both answer the same row the same. */
export function userInputAtOfLine(line: string): string | undefined {
  if (!isUserInputCandidate(line)) return undefined;
  const read = parseWith(TranscriptRowLineSchema, line);
  return read.ok ? classifyUserInputRow(read.value) : undefined;
}

/** Fold one line, returning whether the state moved. Takes the maximum rather
 * than the last match: transcript rows are appended in order, but a resumed or
 * forked session can splice an older turn in behind a newer one, and "when did
 * the user last speak" must not travel backwards because of it. */
function foldLine(fold: UserInputFold, line: string): boolean {
  const at = userInputAtOfLine(line);
  if (at === undefined) return false;
  if (fold.lastAt !== undefined && at <= fold.lastAt) return false;
  fold.lastAt = at;
  return true;
}

/** `sid`'s last-user-input fold, for the transcript relay. Like
 * session-errors.ts' fold, a catch-up folds into a detached state that
 * replaces the settled one only when it lands. `onChange` is told when the
 * session's value may have moved. */
export function sessionUserInputFold(
  store: SessionUserInputStore,
  sid: string,
  onChange: () => void,
): LineFold {
  let settled: UserInputFold | undefined;
  let next: UserInputFold | undefined;
  let moved = false;
  return {
    restart() {
      next = {};
    },
    take(line) {
      const fold = next ?? settled;
      if (fold !== undefined && foldLine(fold, line)) moved = true;
    },
    settle() {
      if (next !== undefined) {
        moved ||= next.lastAt !== settled?.lastAt;
        settled = next;
        next = undefined;
        store.folds.set(sid, settled);
      }
      if (!moved) return;
      moved = false;
      onChange();
    },
    close() {
      if (store.folds.get(sid) === settled) store.folds.delete(sid);
      if (settled?.lastAt !== undefined) onChange();
      settled = undefined;
      next = undefined;
    },
  };
}
