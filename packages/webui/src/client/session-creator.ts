// Pure derivations for SessionCreator (DR-0018 §3.9). Kept out of utils.ts as
// a standalone module, same convention as in-view-search.ts —
// the form model and its projection onto a launch are exercised in isolation
// by session-creator.test.ts, and nothing here does I/O (that's
// SessionCreator.tsx's job, per DR-0005 §1).
//
// The form has every field of a launch at once, each one of claude's options
// (DR-0018 §3.2). Which combinations are refused, and why, is read off the
// protocol's LaunchInputSchema: the form holds what the user entered, builds
// the launch the schema reads, and sends only what the schema accepted. A new
// session's effort, which a launch may leave to the launch command (DR-0078),
// is asked for by the form itself (checkSessionCreatorForm).
import {
  LAUNCH_CHOOSE_MESSAGE,
  LaunchEffortSchema,
  LaunchInputSchema,
  LaunchModelSchema,
  launchContinues,
  launchEffortFromTranscript,
  launchMakesSession,
  launchModelFromTranscript,
  parseWith,
  type LaunchEffort,
  type LaunchInput,
  type LaunchModel,
} from "@ccmsg/protocol";
import {
  LAUNCH_FORM_FIELDS,
  type LaunchFormField,
  type LaunchSeed,
  type SidebarUrlState,
} from "./sidebar-url.ts";

/** The model / effort select options: the protocol's picklists, verbatim. */
export const LAUNCH_MODELS: readonly LaunchModel[] = LaunchModelSchema.options;
export const LAUNCH_EFFORTS: readonly LaunchEffort[] = LaunchEffortSchema.options;

/** The model a new session's select opens on. */
export const DEFAULT_LAUNCH_MODEL: LaunchModel = "fable";

/** Per model, the effort its select shows until one is chosen, and the one a
 * model chosen takes. ccmsg's own table, the one place every launch form reads
 * it from (DR-0018 §3.9). */
export const DEFAULT_LAUNCH_EFFORT: Readonly<Record<LaunchModel, LaunchEffort>> = {
  mythos: "low",
  fable: "low",
  opus: "medium",
  sonnet: "medium",
  haiku: "low",
};

export interface SessionCreatorForm {
  cwd: string;
  /** The model / effort the user (or the link, or what a session runs as)
   * chose: a picklist value, or "" for none named (指定しない; a new launch
   * then asks for one). Undefined while nothing was chosen, and the select
   * then shows the default (`shownModel` / `shownEffort`). Choosing a model clears
   * the effort's choice, so the effort becomes the new model's default, even
   * after an effort was chosen. */
  model: string | undefined;
  effort: string | undefined;
  continue: boolean;
  resume: string;
  fork_session: boolean;
  name: string;
  prompt: string;
}

/** The form's options as a launch names them: `resume` only when written. */
function optionsOf(form: SessionCreatorForm): {
  continue: boolean;
  resume?: string;
  fork_session: boolean;
} {
  return {
    continue: form.continue,
    ...(form.resume.trim() !== "" ? { resume: form.resume } : {}),
    fork_session: form.fork_session,
  };
}

/** Whether the form carries on from a session (`--continue` or `--resume`).
 * Only then may model and effort be left to the launch command. */
export function formContinues(form: SessionCreatorForm): boolean {
  return launchContinues(optionsOf(form));
}

/** Whether the daemon chooses the id of the session the form starts (a new
 * session, or `--fork-session`), which the `--session-id` field says. */
export function formMakesSession(form: SessionCreatorForm): boolean {
  return launchMakesSession(optionsOf(form));
}

/** The model the select shows: the choice, or for a new session `fable`, and
 * 指定しない ("") when the form carries on from a session. */
export function shownModel(form: SessionCreatorForm): string {
  return form.model ?? (formContinues(form) ? "" : DEFAULT_LAUNCH_MODEL);
}

/** The effort the select shows: the choice, or the shown model's
 * `DEFAULT_LAUNCH_EFFORT`, and 指定しない ("") when the select shows no model
 * (a form carrying on from a session, until a model is chosen). */
export function shownEffort(form: SessionCreatorForm): string {
  if (form.effort !== undefined) return form.effort;
  const model = parseWith(LaunchModelSchema, shownModel(form));
  return model.ok ? DEFAULT_LAUNCH_EFFORT[model.value] : "";
}

/** A seed model / effort the select can show as a choice, or undefined (the
 * default) when the seed names none the select offers. */
function seededModel(value: string | undefined): string | undefined {
  const read = parseWith(LaunchModelSchema, value);
  return read.ok ? read.value : undefined;
}

function seededEffort(value: string | undefined): string | undefined {
  const read = parseWith(LaunchEffortSchema, value);
  return read.ok ? read.value : undefined;
}

/** The form a URL seed opens (`sb.<field>`). A model or effort outside the
 * picklists opens on the default, since the select has no option to show it;
 * an option is on when its seed is `true`. Everything else is text the user
 * can see and edit, and the schema judges it on submit. */
export function initialSessionCreatorForm(seed: LaunchSeed): SessionCreatorForm {
  return {
    cwd: seed.cwd ?? "",
    model: seededModel(seed.model),
    effort: seededEffort(seed.effort),
    continue: seed.continue === "true",
    resume: seed.resume ?? "",
    fork_session: seed.fork_session === "true",
    name: seed.name ?? "",
    prompt: seed.prompt ?? "",
  };
}

/** The launch the form stands for, before the schema reads it. A blank field
 * and an option left off are left out — "not given" is the field's absence
 * (DR-0018 §3.2) — except `cwd`, which goes in even blank so the schema says
 * what is wrong with it. Values are trimmed except the prompt, whose spacing
 * is the user's text. */
export function launchCandidate(form: SessionCreatorForm): Record<string, string | boolean> {
  const candidate: Record<string, string | boolean> = { cwd: form.cwd.trim() };
  const text = (field: string, value: string): void => {
    if (value.trim() !== "") candidate[field] = field === "prompt" ? value : value.trim();
  };
  text("model", shownModel(form));
  text("effort", shownEffort(form));
  if (form.continue) candidate.continue = true;
  text("resume", form.resume);
  if (form.fork_session) candidate.fork_session = true;
  text("name", form.name);
  text("prompt", form.prompt);
  return candidate;
}

/** The form read with LaunchInputSchema: the launch to send, or the reasons it
 * cannot be sent, by field (the first reason per field) plus any reason that
 * names no field. */
export type LaunchFormCheck =
  | { ok: true; launch: LaunchInput }
  | {
      ok: false;
      issues: Readonly<Partial<Record<LaunchFormField, string>>>;
      general: readonly string[];
    };

export function checkSessionCreatorForm(form: SessionCreatorForm): LaunchFormCheck {
  const candidate = launchCandidate(form);
  const read = parseWith(LaunchInputSchema, candidate);
  const issues: Partial<Record<LaunchFormField, string>> = {};
  const general: string[] = [];
  // The form's own rule: a new session's effort is chosen in the form (its
  // select always offers one), not left to the launch command.
  if (!formContinues(form) && candidate.effort === undefined) {
    issues.effort = LAUNCH_CHOOSE_MESSAGE;
  }
  if (read.ok && issues.effort === undefined) return { ok: true, launch: read.value };
  if (!read.ok) {
    for (const issue of read.failure.issues) {
      const field = LAUNCH_FORM_FIELDS.find((name) => name === issue.path);
      if (field === undefined) general.push(issue.message);
      else issues[field] ??= issue.message;
    }
  }
  return { ok: false, issues, general };
}

/** What the Session Search result row's "resume" hands to the form: the
 * session, where it ran, what it last ran as (raw transcript spellings, from
 * the end of its transcript) and its title. */
export interface ResumePrefill {
  sessionId: string;
  cwd?: string;
  model?: string;
  effort?: string;
  /** The title the session already carries. `claude --resume` does not restore
   * one, so a resume without `name` would come back under a derived name. */
  title?: string;
}

/** The sidebar URL state (`sb.*`) the form opens on for a session the user
 * already chose. Everything the opener knows goes into the URL, so the form
 * opens on the same values reloaded or after the session disconnected.
 * The session is `--resume <id>`. A blank or unmappable value is left out,
 * and its field opens blank. */
export function prefillSidebarState(prefill: ResumePrefill): SidebarUrlState {
  const cwd = prefill.cwd?.trim();
  const model = prefill.model === undefined ? undefined : launchModelFromTranscript(prefill.model);
  const effort =
    prefill.effort === undefined ? undefined : launchEffortFromTranscript(prefill.effort);
  const title = prefill.title?.trim();
  return {
    search: null,
    launch: {
      ...(cwd ? { cwd } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      resume: prefill.sessionId,
      ...(title ? { name: title } : {}),
    },
  };
}

/** docs/issue/archive/2026-07-17-session-creator-cwd-picker-unify.md: the cwd
 * picker has two display modes — "editing" shows the unified
 * search/direct-entry input plus CwdTree, "confirmed" shows the picked path as
 * text with an edit (✎) button. Kept beside the form rather than in it — mode
 * is presentation state, not part of the launch. */
export type CwdPickerMode = "editing" | "confirmed";

/** "confirmed" only when a cwd is already set (a prefill or a URL brought it). */
export function initialCwdPickerMode(cwd: string): CwdPickerMode {
  return cwd.trim() === "" ? "editing" : "confirmed";
}

/** Direct-entry commit for the unified cwd input: the input that filters
 * CwdTree also takes a full path typed by hand and confirmed with Enter. An
 * empty Enter is a no-op rather than a confirm-with-blank-cwd. */
export function commitCwdInput(value: string): { cwd: string; mode: CwdPickerMode } | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  return { cwd: trimmed, mode: "confirmed" };
}
