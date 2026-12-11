// Restarting a session (DR-0028 「restart」): stop its process as session_kill
// does and, once it is seen gone, resume the same id through the launch
// command (DR-0018 §3.5). Every reason to refuse is checked before the process
// is stopped, so a restart never stops a session it then declines to start.
// The daemon follows the resumed session no further than the launch does.
import {
  ErrorCode,
  LaunchInputSchema,
  parseWith,
  type LaunchEffort,
  type LaunchInput,
  type LaunchModelName,
  type LaunchRunsAs,
  type SessionRestartResponse,
} from "@ccmsg/protocol";
import type { SessionLauncherConfig } from "./config.ts";
import { findVerifiedProcess, killSession, type SessionKillDeps } from "./session-kill.ts";
import type { LaunchSettingsOutcome } from "./project-auto-mode.ts";
import type { SessionLaunchOutcome } from "./session-launch.ts";
import { carriedRunsAs } from "./session-runs-as.ts";

export interface SessionRestartDeps {
  /** `session_launcher` of the config; undefined when there is none. */
  launcher: SessionLauncherConfig | undefined;
  /** Where the session's process is looked up and how it is stopped. */
  kill: SessionKillDeps;
  /** What the session runs as now (session-runs-as.ts' sessionRunsAs): the
   * session override's values, else the session's own as its hooks module
   * names them, else the transcript's newest main-context assistant row's,
   * read before the process is stopped. */
  runsAs(): Promise<LaunchRunsAs>;
  /** Asked with the pid about to be stopped, once every check above has
   * passed and right before the first signal: a reason it returns refuses the
   * restart (`restart_unavailable`) with the process untouched. The daemon's
   * own restart reads the session again here (DR-0079 §10). */
  beforeStop?(pid: number): Promise<string | undefined>;
  /** Once the process is seen gone, before `resume` is launched. */
  stopped(resume: LaunchInput): void;
  /** The settings file of the project of `cwd` (DR-0063 §4), made before
   * the process is stopped. */
  launchSettings(cwd: string): Promise<LaunchSettingsOutcome>;
  /** Run the launch command (DR-0018 §3.5 steps 4–11) with the settings made
   * beforehand. */
  launch(launch: LaunchInput, settings: LaunchSettingsOutcome): Promise<SessionLaunchOutcome>;
  log: { info(msg: string): void };
}

export type SessionRestartOutcome =
  | { ok: true; response: SessionRestartResponse }
  | { ok: false; code: ErrorCode; msg: string };

/** What a restart was asked to resume the session with (the request's
 * fields): the first prompt, absent for none, and the model / effort, each
 * absent for the one the session runs as. */
export interface RestartAsk {
  prompt?: string;
  model?: LaunchModelName;
  effort?: LaunchEffort;
}

/** The launch that resumes `sessionId` where its process ran, with the model
 * and effort `ask` names and, for a field it leaves out, the one the session
 * runs as (carriedRunsAs), starting with `ask`'s prompt, or with none when it
 * names none (the launch command then starts the session without a prompt,
 * waiting for its first input). A field neither names is left to the command,
 * and logged. */
async function resumeLaunch(
  sessionId: string,
  ask: RestartAsk,
  record: { cwd?: string; name?: string },
  deps: SessionRestartDeps,
): Promise<{ ok: true; launch: LaunchInput } | { ok: false; code: ErrorCode; msg: string }> {
  if (record.cwd === undefined) {
    return {
      ok: false,
      code: ErrorCode.restart_unavailable,
      msg: `the process of session ${sessionId} records no cwd to resume it in`,
    };
  }
  const runsAs = ask.model !== undefined && ask.effort !== undefined ? {} : await deps.runsAs();
  const { carried, unread } = carriedRunsAs(ask, runsAs);
  if (unread.length > 0) {
    deps.log.info(
      `resume-runs-as: ${sessionId} runs as no ${unread.join(" or ")} that a launch can name; ` +
        "left to the launch command",
    );
  }
  const read = parseWith(LaunchInputSchema, {
    cwd: record.cwd,
    resume: sessionId,
    ...carried,
    ...(record.name !== undefined && record.name !== "" ? { name: record.name } : {}),
    ...(ask.prompt !== undefined ? { prompt: ask.prompt } : {}),
  });
  if (!read.ok) {
    return { ok: false, code: ErrorCode.invalid_args, msg: read.failure.summary };
  }
  return { ok: true, launch: read.value };
}

/** One restart, DR-0028 「restart」 steps 2–8 (the role, the launcher's
 * shutdown and in-flight bound are the caller's). The resumed session starts
 * as `ask` says (resumeLaunch). */
export async function restartSession(
  sessionId: string,
  ask: RestartAsk,
  deps: SessionRestartDeps,
): Promise<SessionRestartOutcome> {
  const fields: string[] = [`session_id=${sessionId}`];
  const refuse = (code: ErrorCode, msg: string): SessionRestartOutcome => {
    deps.log.info(`session_restart: ${fields.join(" ")} error=${code}`);
    return { ok: false, code, msg };
  };

  const { launcher } = deps;
  if (launcher === undefined) {
    return refuse(ErrorCode.launcher_not_configured, "session launcher is not configured");
  }
  const verified = await findVerifiedProcess(sessionId, deps.kill);
  if (!verified.found) return refuse(ErrorCode.not_found, verified.msg);
  const { record } = verified;
  fields.push(`pid=${String(record.pid)}`);
  const resume = await resumeLaunch(sessionId, ask, record, deps);
  if (!resume.ok) return refuse(resume.code, resume.msg);
  // The settings file is made before the stop (DR-0063 §5): a project whose
  // autoMode does not read refuses the restart with the session still up.
  const settings = await deps.launchSettings(resume.launch.cwd);
  if (!settings.ok) return refuse(ErrorCode.project_auto_mode_unreadable, settings.msg);
  const declined = await deps.beforeStop?.(record.pid);
  if (declined !== undefined) {
    return refuse(
      ErrorCode.restart_unavailable,
      `session ${sessionId} was not stopped: ${declined}`,
    );
  }

  const { terminated } = await killSession(record.pid, deps.kill);
  fields.push(`terminated=${String(terminated)}`);
  if (!terminated) {
    return refuse(
      ErrorCode.restart_timeout,
      `the process of session ${sessionId} (pid ${String(record.pid)}) was not seen gone ` +
        "after the signals; it was not resumed",
    );
  }
  deps.stopped(resume.launch);

  const launched = await deps.launch(resume.launch, settings);
  if (!launched.ok) return refuse(launched.code, launched.msg);
  deps.log.info(
    `session_restart: ${fields.join(" ")} exit_code=${String(launched.response.exit_code)}`,
  );
  const { session_id: _new, ...run } = launched.response;
  return { ok: true, response: { ...run, restarted: true, session_id: sessionId } };
}
