// The Status tab's session forms (DR-0028 「restart」, DR-0018 §3.9): 新セッションを起動
// (a new session in this session's cwd), 再起動 and fork. Pure: what the forms
// open with, what they send, what the person saved as their defaults and how
// that is stored. The storage I/O and the sends are the components'
// (StatusSessionForms.tsx).
//
// The saved defaults are one for the whole webui: what is wanted of these
// prompts does not change with the session or its directory. The model and
// effort are not among them: each opening starts on what the session runs as.
import {
  LaunchInputSchema,
  jsonText,
  namedRunsAs,
  parseWith,
  type LaunchEffort,
  type LaunchInput,
  type LaunchModel,
  type LaunchRunsAs,
  type Output,
  type Parsed,
  type SpelledRunsAs,
} from "@ccmsg/protocol";
import * as v from "valibot";
import { DEFAULT_LAUNCH_EFFORT, type SessionCreatorForm } from "./session-creator.ts";
import type { SessionRestartAsk } from "./ws.ts";

/** The new session's first prompt when nothing was saved. */
export const LAUNCH_DEFAULT_PROMPT = "準備して待て";

/** The fork's first prompt when nothing was saved: RESTART_PROMPT turned to a
 * fork, where the session it came from goes on and keeps what it runs. */
export const FORK_PROMPT =
  "fork (--fork-session) しました。元のセッションは動いたまま。teammate/subagent・workflow・background・cron/schedule は元のセッションのものなので、再開・貼り直しはしない。";

/** What a form saved: its first prompt. The model and effort are not saved:
 * every form opens on what the session runs as. A stored model or effort (an
 * older save) is dropped as it is read. */
const PromptDefaultSchema = v.object({ prompt: v.string() });
export type PromptDefault = Output<typeof PromptDefaultSchema>;

/** The stored defaults, in a versioned envelope so a later shape
 * adds an option here and keeps reading what was written before. */
const StatusFormDefaultsSchema = v.object({
  v: v.literal(1),
  launch: v.optional(PromptDefaultSchema),
  restart: v.optional(PromptDefaultSchema),
  fork: v.optional(PromptDefaultSchema),
});
export type StatusFormDefaults = Output<typeof StatusFormDefaultsSchema>;

/** The forms whose prompt is saved, each under its own key. */
export type StatusFormName = "launch" | "restart" | "fork";

const StatusFormDefaultsTextSchema = jsonText(StatusFormDefaultsSchema);

/** localStorage key of the defaults (`ccmsg.<feature>`). */
export const STATUS_FORM_DEFAULTS_STORAGE_KEY = "ccmsg.statusForms";

/** Reads a raw `localStorage.getItem(STATUS_FORM_DEFAULTS_STORAGE_KEY)`.
 * Nothing stored is nothing saved; a value that does not read as the
 * defaults (a manual edit, storage corruption) is ignored as a whole, and the
 * console says so with why. */
export function parseStatusFormDefaults(raw: string | null): StatusFormDefaults {
  if (raw === null) return { v: 1 };
  const read = parseWith(StatusFormDefaultsTextSchema, raw);
  if (read.ok) return read.value;
  console.warn(`ccmsg: ignored the stored Status form defaults: ${read.failure.summary}`);
  return { v: 1 };
}

/** The localStorage text for `defaults`, read back by `parseStatusFormDefaults`. */
export function serializeStatusFormDefaults(defaults: StatusFormDefaults): string {
  return JSON.stringify(defaults);
}

/** A model and an effort in the launch's vocabulary, each absent when there
 * is none to name: what a session runs as (`namedRunsAs` of what the daemon
 * answers), or what the person chose in a restart or fork form
 * (`chooseModel` / `chooseEffort`). */
export type RunsAs = LaunchRunsAs;

/** A model chosen in a restart or fork form: the effort becomes that model's
 * `DEFAULT_LAUNCH_EFFORT`, over an effort chosen before. */
export function chooseModel(model: LaunchModel): RunsAs {
  return { model, effort: DEFAULT_LAUNCH_EFFORT[model] };
}

/** An effort chosen in a restart or fork form; the model chosen stays. */
export function chooseEffort(chosen: RunsAs, effort: LaunchEffort): RunsAs {
  return { ...chosen, effort };
}

/** What a restart or fork form's selects show: the person's choice over what
 * the session runs as. A field absent shows as 元の model / 元の effort. */
export function shownRunsAs(runsAs: RunsAs, chosen: RunsAs): RunsAs {
  return { ...runsAs, ...chosen };
}

/** A form's prompt as the request carries it: the text as written, or none
 * when it is blank (only whitespace). A prompt is not required (kawaz
 * 2026-12-08): the session then starts without one, waiting for its first
 * input. */
function promptField(prompt: string): { prompt?: string } {
  return prompt.trim() !== "" ? { prompt } : {};
}

/** The restart asked for: the prompt (none when blank, `promptField`), and
 * the model and effort the form shows (`shownRunsAs`), so the session is
 * resumed on what the person saw, whatever moves between the form's opening
 * and the send. A field the form cannot name (元の model / 元の effort) is
 * left out, for the daemon to fill with what the session runs as at the
 * restart (DR-0028 step 3), which names none of it either and leaves it to
 * the launch command. */
export function restartAsk(prompt: string, shown: RunsAs): SessionRestartAsk {
  return { ...promptField(prompt), ...shown };
}

/** The fork's launch: `session_launch` resuming `sid` with `fork_session`, in
 * `cwd`, under the session's `name` (the launch command marks it a fork), and
 * the model and effort the form shows (`shownRunsAs`), as a restart's
 * (`restartAsk`): a fork is a restart's resume with `fork_session`, so it goes
 * on on what the person saw. A field the form cannot name (元の model /
 * 元の effort) is left out, for the daemon to fill (DR-0018 §3.2), and so is
 * a blank prompt (`promptField`). */
export function forkLaunch(fork: {
  sid: string;
  cwd: string;
  name: string;
  prompt: string;
  shown: RunsAs;
}): Parsed<LaunchInput> {
  const name = fork.name.trim();
  return parseWith(LaunchInputSchema, {
    cwd: fork.cwd,
    resume: fork.sid,
    fork_session: true,
    ...fork.shown,
    ...(name !== "" ? { name } : {}),
    ...promptField(fork.prompt),
  });
}

/** The 再起動 of a session that ended (DR-0028 restart): the
 * launch that resumes `sid` where it ran (`cwd`) under its `name` with the
 * form's `prompt` (none when blank, `promptField`), as `session_launch` — there is no process to stop, so not
 * `session_restart`. `resume` names the session itself rather than
 * `continue`, which would take whichever session is the cwd's last (another
 * one, or a live one woken twice). No model nor effort: the resumed session
 * goes on on its own, the launch command taking the session's. */
export function endedRestartLaunch(restart: {
  sid: string;
  cwd: string;
  name: string;
  prompt: string;
}): Parsed<LaunchInput> {
  const name = restart.name.trim();
  return parseWith(LaunchInputSchema, {
    cwd: restart.cwd,
    resume: restart.sid,
    ...(name !== "" ? { name } : {}),
    ...promptField(restart.prompt),
  });
}

/** One field of 新セッションを起動 as what the session runs as seeds it: the
 * picklist value its spelling names; "" for a spelling that names none, which
 * the select shows as asking for a choice (`model を選ぶ`) and the launch
 * refuses until one is chosen, rather than offer the default in place of what
 * the session runs as; undefined, the select showing the default (`fable`,
 * the model's `DEFAULT_LAUNCH_EFFORT`), only when nothing names the field. */
function seededField(spelled: string | undefined, named: string | undefined): string | undefined {
  if (spelled === undefined) return undefined;
  return named ?? "";
}

/** The new-session form 新セッションを起動 opens with: its
 * model and effort on what the session runs as (`runsAs`, the daemon's
 * `session_runs_as`, per field — see `seededField`), never on what was saved
 * nor on the defaults while the session names a value; and the prompt saved,
 * else 準備して待て. Only cwd, model, effort and prompt are of this form; the
 * rest stays off. */
export function initialLaunchForm(
  cwd: string,
  saved: PromptDefault | undefined,
  runsAs: SpelledRunsAs,
): SessionCreatorForm {
  const named = namedRunsAs(runsAs);
  return {
    cwd,
    model: seededField(runsAs.model, named.model),
    effort: seededField(runsAs.effort, named.effort),
    continue: false,
    resume: "",
    fork_session: false,
    name: "",
    prompt: saved?.prompt ?? LAUNCH_DEFAULT_PROMPT,
  };
}
