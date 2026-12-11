// session_restart (DR-0028 「restart」): stop a session's process as
// session_kill does and, once it is seen gone, resume the same id through the
// launch command — with where it ran, what it runs as, its name and the
// request's prompt, none when the request names none. Every reason to refuse is checked before the stop; a
// process not seen gone is not resumed; a session in a config dir the launch
// command does not start claude in is not stopped.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  LaunchCommandInputSchema,
  jsonText,
  namedRunsAs,
  parseWith,
  type LaunchCommandInput,
  type LaunchInput,
  type LaunchRunsAs,
  type RequestOverride,
  type SessionFacts,
  type SpelledRunsAs,
  type SessionRestartResponse,
  type SidecarRequest,
} from "@ccmsg/protocol";
import { assistantMessage, assistantRow, line } from "../../protocol/test/transcript-rows.ts";
import type { SessionLauncherConfig } from "../src/config.ts";
import type { SessionKillDeps } from "../src/session-kill.ts";
import type { LaunchSettingsOutcome } from "../src/project-auto-mode.ts";
import { restartSession, type SessionRestartDeps } from "../src/session-restart.ts";
import { createLoginWatch } from "../src/server.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { openModuleRun } from "./module-run.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import {
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
} from "./helpers.ts";

const tmp = perTestTmpDir();
const SID = "dddddddd-0000-4000-8000-000000000004";

const CommandInputText = jsonText(LaunchCommandInputSchema);

/** What a launch command that prints its standard input read. */
function commandInput(stdout: string): LaunchCommandInput {
  const read = parseWith(CommandInputText, stdout);
  if (!read.ok) throw new Error(`not a launch command input: ${read.failure.summary}`);
  return read.value;
}

/** A process whose argv[0] reads as claude's (`<dir>/claude`), standing in for the session's: it must never be a real
 * one. It is the running bun under a symlink named `claude`, holding a timer:
 * bun does not pick its program by argv[0] (a multi-call coreutils such as
 * uutils does, and dies on `claude`), and a `#!/bin/sh` script would show
 * the interpreter as argv[0], which the pid check refuses. */
function fakeClaude(): Bun.Subprocess {
  const bin = path.join(tmp("fake-claude-"), "claude");
  fs.symlinkSync(process.execPath, bin);
  return Bun.spawn([bin, "-e", "setTimeout(() => {}, 600_000)"]);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A Claude config dir holding the session's `sessions/<pid>.json` and its
 * transcript, whose newest main-context assistant row ran as `answered`
 * (`claude-opus-5-5[1m]` at `high` unless given; null for a transcript with
 * no answer yet). */
function claudeConfigDir(
  pid: number,
  cwd: string,
  record: { name?: string } = {},
  answered: { model: string; effort: string } | null = {
    model: "claude-opus-5-5[1m]",
    effort: "high",
  },
): { dir: string; transcript: string } {
  const dir = fs.realpathSync(tmp("claude-config-"));
  fs.mkdirSync(path.join(dir, "sessions"));
  fs.writeFileSync(
    path.join(dir, "sessions", `${String(pid)}.json`),
    JSON.stringify({ pid, sessionId: SID, cwd, kind: "interactive", ...record }),
  );
  const project = path.join(dir, "projects", "-w");
  fs.mkdirSync(project, { recursive: true });
  const transcript = path.join(project, `${SID}.jsonl`);
  fs.writeFileSync(
    transcript,
    answered === null
      ? ""
      : line(
          assistantRow({
            effort: answered.effort,
            message: assistantMessage({ model: answered.model }),
          }),
        ) + "\n",
  );
  return { dir, transcript };
}

/** A launch command that prints its standard input, and on stderr whether
 * `pid` was still there when it ran. */
function launchCommand(dir: string, pid: number, exit = 0): string {
  return writeMockBin(
    path.join(dir, "resume-launch"),
    `#!/bin/sh\ncat\nif kill -0 ${String(pid)} 2>/dev/null; then echo alive >&2; else echo gone >&2; fi\nexit ${String(exit)}\n`,
  );
}

/** A launch command for a test that never reaches the launch. */
function noLaunch(): string {
  return writeMockBin(path.join(tmp("restart-bin-"), "no-launch"), "#!/bin/sh\nexit 99\n");
}

/** A daemon whose launch command is `launchCommand` (none: no launcher), and
 * whose own CLAUDE_CONFIG_DIR is `claudeConfig`. */
async function withDaemon(
  launchCommand: string | undefined,
  claudeConfig: string,
  run: (ctx: InProcessDaemon) => Promise<void>,
): Promise<void> {
  const ctx = await startInProcessDaemon({
    ...(launchCommand !== undefined
      ? {
          config: {
            session_launcher: { launch_command: [launchCommand], root_dirs: [claudeConfig] },
          },
        }
      : {}),
    env: { CLAUDE_CONFIG_DIR: claudeConfig },
  });
  try {
    await run(ctx);
  } finally {
    await stopInProcessDaemon(ctx);
  }
}

function launcher(command: string, root: string): SessionLauncherConfig {
  return {
    launch_command: [command],
    root_dirs: [root],
    dir_tree_depth: 2,
    launch_timeout_seconds: 10,
    launch_max_concurrency: 4,
    clean_env: [],
    keep_env: [],
  };
}

function restartLogLines(ctx: InProcessDaemon): string[] {
  return fs
    .readFileSync(ctx.daemon.paths.log, "utf8")
    .split("\n")
    .filter((text) => text.includes("session_restart: "));
}

describe("session_restart over the wire", () => {
  test("stops the process, then resumes the same id where it ran, as what it runs as, with no prompt when the request names none", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd, { name: "🤖restart-test" });
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      await withDaemon(command, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, {
          cwd,
          config_dir: config.dir,
          transcript_path: config.transcript,
        });
        const user = await userConn(ctx);
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
        });
        expect(reply.restarted).toBe(true);
        expect(reply.session_id).toBe(SID);
        expect(reply.exit_code).toBe(0);
        // The launch command ran only after the process was gone.
        expect(reply.stderr.trim()).toBe("gone");
        expect(commandInput(reply.stdout)).toEqual({
          cwd,
          resume: SID,
          model: "opus",
          effort: "high",
          name: "🤖restart-test",
        });
        await proc.exited;
        const logged = restartLogLines(ctx);
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(
          `session_restart: session_id=${SID} pid=${String(proc.pid)} terminated=true exit_code=0`,
        );
        // The stopped session is forgotten: the resumed one comes back with
        // its own hello.
        expect(ctx.daemon.sessions.has(SID)).toBe(false);
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });

  // What the session runs as (launchRunsAs) at the restart: the transcript's
  // newest answer is opus / high (claudeConfigDir), under what the module
  // says. The daemon is a fresh one, as one started again: it holds no
  // session override until the module's facts come (DR-0041 §3), and the
  // facts alone carry the override's values the resume keeps.
  for (const { label, facts, expected } of [
    {
      label:
        "under a session override the daemon had forgotten, the override's values the module reports",
      facts: {
        at: 1,
        model: "fable[1m]",
        effort: "low",
        request_override: {
          session: { model: "sonnet", effort: "xhigh" },
          once: { model: null, effort: null },
        },
      },
      expected: { model: "sonnet", effort: "xhigh" },
    },
    {
      label: "own fable, the module holding the opus the transcript ran on: opus",
      facts: {
        at: 1,
        model: "fable[1m]",
        effort: "low",
        request_override: {
          session: { model: "opus", effort: "high" },
          once: { model: null, effort: null },
        },
      },
      expected: { model: "opus", effort: "high" },
    },
    // The module says what its next request goes with; the transcript says
    // what the last one went with (a module started again holds no override).
    {
      label:
        "own fable, the module holding no override any more though the transcript ran on opus: fable",
      facts: {
        at: 1,
        model: "fable[1m]",
        effort: "low",
        request_override: {
          session: { model: "fable[1m]", effort: "low" },
          once: { model: null, effort: null },
        },
      },
      expected: { model: "fable", effort: "low" },
    },
    {
      label: "without an override, the session's own as the module names it, over the transcript",
      facts: {
        at: 1,
        model: "haiku",
        effort: "medium",
        request_override: {
          session: { model: "haiku", effort: "medium" },
          once: { model: null, effort: null },
        },
      },
      expected: { model: "haiku", effort: "medium" },
    },
    {
      label: "from a module without the overrides, its model / effort",
      facts: { at: 1, model: "fable", effort: "max" },
      expected: { model: "fable", effort: "max" },
    },
  ] as const) {
    test(`a field the request leaves out: ${label}`, async () => {
      const proc = fakeClaude();
      try {
        const cwd = fs.realpathSync(tmp("restart-cwd-"));
        const config = claudeConfigDir(proc.pid, cwd);
        const command = launchCommand(tmp("restart-bin-"), proc.pid);
        await withDaemon(command, config.dir, async (ctx) => {
          const session = await sessionConn(ctx, SID, {
            cwd,
            config_dir: config.dir,
            transcript_path: config.transcript,
          });
          expect(ctx.daemon.sessionOverrides.has(SID)).toBe(false);
          await session.requestOk({ op: "session_facts", facts });
          const user = await userConn(ctx);
          const reply: SessionRestartResponse = await user.requestOk({
            op: "session_restart",
            session_id: SID,
          });
          expect(reply.exit_code).toBe(0);
          expect(commandInput(reply.stdout)).toEqual({
            cwd,
            resume: SID,
            ...expected,
          });
          await proc.exited;
          session.close();
          user.close();
        });
      } finally {
        proc.kill("SIGKILL");
      }
    });
  }

  test("the request's fields go as they are, over a session override the module reports", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      await withDaemon(command, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, {
          cwd,
          config_dir: config.dir,
          transcript_path: config.transcript,
        });
        await session.requestOk({
          op: "session_facts",
          facts: {
            at: 1,
            model: "fable[1m]",
            effort: "low",
            request_override: {
              session: { model: "sonnet", effort: "xhigh" },
              once: { model: null, effort: null },
            },
          },
        });
        const user = await userConn(ctx);
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
          effort: "medium",
        });
        expect(commandInput(reply.stdout)).toMatchObject({ model: "sonnet", effort: "medium" });
        await proc.exited;
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });

  test("a non-zero launch command is answered as such: stopped, not resumed", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const command = launchCommand(tmp("restart-bin-"), proc.pid, 2);
      await withDaemon(command, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
          prompt: "再起動した。続きを",
        });
        expect(reply.exit_code).toBe(2);
        expect(reply.session_id).toBe(SID);
        expect(commandInput(reply.stdout).name).toBeUndefined();
        // The request's prompt, as it is.
        expect(commandInput(reply.stdout).prompt).toBe("再起動した。続きを");
        await proc.exited;
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });

  // Which config dir the resume runs in is the launch command's (DR-0028
  // 「restart」): a session in another config dir than the daemon's is
  // restarted like any other.
  test("a session in another config dir than the daemon's is restarted", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const daemonConfig = fs.realpathSync(tmp("daemon-claude-config-"));
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      await withDaemon(command, daemonConfig, async (ctx) => {
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
        });
        expect(reply.exit_code).toBe(0);
        expect(reply.stderr.trim()).toBe("gone");
        await proc.exited;
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });

  test("without a launcher it is refused before anything, and the process stays", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      await withDaemon(undefined, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        const reply = await user.requestError({ op: "session_restart", session_id: SID });
        expect(reply.error.code).toBe("launcher_not_configured");
        expect(isAlive(proc.pid)).toBe(true);
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  });

  // DR-0063 §5: the resumed run is handed the settings file of its
  // project's autoMode, made before the stop.
  test("the resume carries the daemon's settings file of the session's project", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      await withDaemon(command, config.dir, async (ctx) => {
        fs.mkdirSync(path.dirname(ctx.daemon.paths.projectAutoMode), { recursive: true });
        fs.writeFileSync(
          ctx.daemon.paths.projectAutoMode,
          JSON.stringify({
            projects: { [`cwd:${cwd}`]: { soft_deny: ["never push"] } },
          }),
        );
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        const reply = await user.requestOk({ op: "session_restart", session_id: SID });
        const settings = commandInput(reply.stdout).settings ?? "";
        expect(path.dirname(settings)).toBe(ctx.daemon.paths.launchSettingsDir);
        expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({
          autoMode: { soft_deny: ["$defaults", "never push"] },
        });
        await proc.exited;
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });

  // Refused before the stop: restarting without the file would drop the
  // person's entries.
  test("a project-auto-mode.json that does not read refuses the restart, and the process stays", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      await withDaemon(noLaunch(), config.dir, async (ctx) => {
        fs.mkdirSync(path.dirname(ctx.daemon.paths.projectAutoMode), { recursive: true });
        fs.writeFileSync(ctx.daemon.paths.projectAutoMode, "{ not json");
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        const reply = await user.requestError({ op: "session_restart", session_id: SID });
        expect(reply.error.code).toBe("project_auto_mode_unreadable");
        expect(isAlive(proc.pid)).toBe(true);
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
      await proc.exited;
    }
  });

  test("a session with no process is not_found", async () => {
    const cwd = fs.realpathSync(tmp("restart-cwd-"));
    const config = fs.realpathSync(tmp("claude-config-"));
    await withDaemon(noLaunch(), config, async (ctx) => {
      const session = await sessionConn(ctx, SID, { cwd, config_dir: config });
      const user = await userConn(ctx);
      const reply = await user.requestError({ op: "session_restart", session_id: SID });
      expect(reply.error.code).toBe("not_found");
      session.close();
      user.close();
    });
  });

  test("a session role is refused with bad_request", async () => {
    const cwd = fs.realpathSync(tmp("restart-cwd-"));
    const config = fs.realpathSync(tmp("claude-config-"));
    await withDaemon(noLaunch(), config, async (ctx) => {
      const session = await sessionConn(ctx, SID, { cwd, config_dir: config });
      const reply = await session.requestError({ op: "session_restart", session_id: SID });
      expect(reply.error.code).toBe("bad_request");
      session.close();
    });
  });
});

// DR-0041 §3: a restart resumes the session with the values its session
// override put on its requests as the session's own, and takes the fields it
// resumes with out of the override, so a model the person chose for the
// restart, and the terminal's `/model` after it, are not overridden by it. A
// field the launch leaves to the launch command keeps its override.
// session_runs_as (DR-0018 §3.9): what the webui's Status forms 新セッションを
// 起動 and 再起動 open on is what the daemon reads the session as running
// as, the reading a restart is filled with. The guarantee these cases hold
// (kawaz 2026-11-17: the forms open on the session's current model / effort,
// or the transcript's for a session not running): a restart sent as the form
// opened — the form's fields named (what the webui's 再起動 sends), or left
// out for the daemon to fill (what a client naming nothing sends) — is
// launched on exactly the model and effort the form showed, never the other
// (the form saying mythos and the session resumed on fable, or the reverse).
//
// The cases are the sessions a mythos session can be:
// - a module of protocol 2.6 (one that knows mythos) started on mythos
// - a module of 2.6 whose own model is fable, run on mythos by the person's
//   session override (DR-0041), which it reports as its requests' value
// - a module of 2.5 (mythos unknown to it) switched to mythos by `/model`
//   in the terminal: the module reads the model again after /model and
//   reports it as the session's own, a spelling it never checks
// - a module of 2.5 whose own model is fable, the person's mythos override
//   held by the daemon but refused by the module (its picklist has no
//   mythos): its requests run on fable, and the form says so
// - no facts (no module, or a daemon started again before the module named
//   itself): the transcript's newest answer
// - nothing to read: no facts and no answer yet, every field absent (the
//   launch form then opens on the defaults, the restart leaves the fields to
//   the launch command)
describe("session_runs_as and the restart it stands for", () => {
  const NO_ONCE = { model: null, effort: null };
  const cases: {
    label: string;
    answered: { model: string; effort: string } | null;
    facts?: SessionFacts;
    /** A session override a person set, which no module took. */
    unheldOverride?: { model: "mythos" };
    read: SpelledRunsAs;
    launched: LaunchRunsAs;
  }[] = [
    {
      label: "a 2.6 module started on mythos",
      answered: { model: "claude-mythos-5-2", effort: "low" },
      facts: {
        at: 1,
        model: "mythos",
        effort: "low",
        request_override: { session: { model: "mythos", effort: "low" }, once: NO_ONCE },
      },
      read: { model: "mythos", effort: "low" },
      launched: { model: "mythos", effort: "low" },
    },
    {
      label: "a 2.6 module of own fable run on mythos by the session override",
      answered: { model: "claude-fable-5-2", effort: "low" },
      facts: {
        at: 1,
        model: "fable[1m]",
        effort: "low",
        request_override: { session: { model: "mythos", effort: "high" }, once: NO_ONCE },
      },
      read: { model: "mythos", effort: "high" },
      launched: { model: "mythos", effort: "high" },
    },
    {
      label: "a 2.5 module switched to mythos by /model",
      answered: { model: "claude-mythos-5-2", effort: "medium" },
      facts: {
        at: 1,
        model: "mythos",
        effort: "medium",
        request_override: { session: { model: "mythos", effort: "medium" }, once: NO_ONCE },
      },
      read: { model: "mythos", effort: "medium" },
      launched: { model: "mythos", effort: "medium" },
    },
    {
      label: "a 2.5 module of own fable that refused the person's mythos override",
      answered: { model: "claude-fable-5-2", effort: "low" },
      facts: {
        at: 1,
        model: "fable[1m]",
        effort: "low",
        request_override: { session: { model: "fable[1m]", effort: "low" }, once: NO_ONCE },
      },
      unheldOverride: { model: "mythos" },
      read: { model: "fable[1m]", effort: "low" },
      launched: { model: "fable", effort: "low" },
    },
    {
      label: "no facts: the transcript's newest answer",
      answered: { model: "claude-mythos-5-2", effort: "low" },
      read: { model: "claude-mythos-5-2", effort: "low" },
      launched: { model: "mythos", effort: "low" },
    },
    {
      label: "no facts and no answer yet: nothing",
      answered: null,
      read: {},
      launched: {},
    },
  ];
  for (const c of cases) {
    for (const sent of ["the form's fields", "nothing"] as const) {
      test(`${c.label}: read, then restarted with ${sent}`, async () => {
        const proc = fakeClaude();
        try {
          const cwd = fs.realpathSync(tmp("restart-cwd-"));
          const config = claudeConfigDir(proc.pid, cwd, {}, c.answered);
          const command = launchCommand(tmp("restart-bin-"), proc.pid);
          await withDaemon(command, config.dir, async (ctx) => {
            const session = await sessionConn(ctx, SID, {
              cwd,
              config_dir: config.dir,
              transcript_path: config.transcript,
            });
            const user = await userConn(ctx);
            if (c.unheldOverride !== undefined) {
              const set = await user.requestOk({
                op: "request_override",
                session_id: SID,
                ...c.unheldOverride,
              });
              // No module took it: the daemon holds it, the requests do not run on it.
              expect(set.delivery).toBe("no_module");
              expect(ctx.daemon.sessionOverrides.get(SID)).toEqual(c.unheldOverride);
            }
            if (c.facts !== undefined) {
              await session.requestOk({ op: "session_facts", facts: c.facts });
            }
            const read = await user.requestOk({ op: "session_runs_as", session_id: SID });
            const { ok: _ok, ...spelled } = read;
            expect(spelled).toEqual(c.read);
            const shown = namedRunsAs(spelled);
            expect(shown).toEqual(c.launched);
            const reply: SessionRestartResponse = await user.requestOk({
              op: "session_restart",
              session_id: SID,
              ...(sent === "nothing" ? {} : shown),
            });
            expect(reply.exit_code).toBe(0);
            expect(commandInput(reply.stdout)).toEqual({
              cwd,
              resume: SID,
              ...c.launched,
            });
            await proc.exited;
            session.close();
            user.close();
          });
        } finally {
          proc.kill("SIGKILL");
        }
      });
    }
  }

  // A session without a process (rule 2 of kawaz 2026-11-17): the daemon has
  // forgotten its facts with its process, and finds its transcript under the
  // home's config dirs by its id, as a resume of it would.
  test("a session that is not running: the transcript found under the home's config dirs", async () => {
    await withDaemon(noLaunch(), fs.realpathSync(tmp("claude-config-")), async (ctx) => {
      const project = path.join(ctx.daemon.home, ".claude-t", "projects", "-w");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(
        path.join(project, `${SID}.jsonl`),
        line(
          assistantRow({
            effort: "xhigh",
            message: assistantMessage({ model: "claude-mythos-5-2" }),
          }),
        ) + "\n",
      );
      const user = await userConn(ctx);
      expect(await user.requestOk({ op: "session_runs_as", session_id: SID })).toEqual({
        ok: true,
        model: "claude-mythos-5-2",
        effort: "xhigh",
      });
      user.close();
    });
  });

  // What a session runs as is the person's to read (the webui), as its
  // restart is the person's.
  test("a session role is refused with bad_request", async () => {
    await withDaemon(noLaunch(), fs.realpathSync(tmp("claude-config-")), async (ctx) => {
      const session = await sessionConn(ctx, SID);
      const refused = await session.requestError({ op: "session_runs_as", session_id: SID });
      expect(refused.error.code).toBe("bad_request");
      session.close();
    });
  });
});

describe("session_restart and the session override", () => {
  /** Restart SID, whose session override is `override` (set by a person
   * here) over its own fable[1m] / low, asking for `ask`; then name a run
   * of the resumed session and change its effort to max, and answer what
   * the launch command read, the override held after the restart, and the
   * first request the named run was written: the override handed to it, or
   * the change if none was. */
  async function restartOverridden(
    override: { model?: "opus"; effort?: "high" },
    ask: { model?: "sonnet" },
  ): Promise<{ input: LaunchCommandInput; held: RequestOverride; first: SidecarRequest }> {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      let result:
        | { input: LaunchCommandInput; held: RequestOverride; first: SidecarRequest }
        | undefined;
      await withDaemon(command, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, {
          cwd,
          config_dir: config.dir,
          transcript_path: config.transcript,
        });
        const user = await userConn(ctx);
        await user.requestOk({ op: "request_override", session_id: SID, ...override });
        await session.requestOk({
          op: "session_facts",
          facts: {
            at: 1,
            model: "fable[1m]",
            effort: "low",
            request_override: {
              session: { model: override.model ?? "fable[1m]", effort: override.effort ?? "low" },
              once: { model: null, effort: null },
            },
          },
        });
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
          ...ask,
        });
        await proc.exited;
        const held = ctx.daemon.sessionOverrides.get(SID);
        // The resumed session's run names itself.
        const run = await openModuleRun(ctx, SID, { configDir: config.dir, cwd });
        try {
          const changed = user.request({ op: "request_override", session_id: SID, effort: "max" });
          const first = await run.nextRequest();
          await run.reply({ id: first.id, ok: true, result: { outcome: "applied" } });
          // A resend comes before the change; the change names the field.
          if (first.op === "request.override" && !("clear_once" in first.args)) {
            const second = await run.nextRequest();
            await run.reply({ id: second.id, ok: true, result: { outcome: "applied" } });
          }
          await changed;
          result = { input: commandInput(reply.stdout), held, first };
        } finally {
          await run.close();
        }
        session.close();
        user.close();
      });
      if (result === undefined) throw new Error("the restart did not run");
      return result;
    } finally {
      proc.kill("SIGKILL");
    }
  }

  test("left as it runs: resumed on the override's model, the override gone and not handed to the resumed run", async () => {
    const { input, held, first } = await restartOverridden({ model: "opus" }, {});
    expect(input).toMatchObject({ model: "opus", effort: "low" });
    expect(held).toEqual({});
    expect(first.args).toEqual({ effort: "max", clear_once: ["effort"] });
  });

  test("another model chosen: resumed on it, and the override's model is not handed over it", async () => {
    const { input, held, first } = await restartOverridden({ model: "opus" }, { model: "sonnet" });
    expect(input).toMatchObject({ model: "sonnet" });
    expect(input.effort).toBeUndefined();
    expect(held).toEqual({});
    expect(first.args).toEqual({ effort: "max", clear_once: ["effort"] });
  });

  test("an effort the launch leaves to the launch command keeps its override, handed to the resumed run", async () => {
    const { input, held, first } = await restartOverridden(
      { model: "opus", effort: "high" },
      { model: "sonnet" },
    );
    expect(input).toMatchObject({ model: "sonnet" });
    expect(input.effort).toBeUndefined();
    expect(held).toEqual({ effort: "high" });
    expect(first.args).toEqual({ effort: "high" });
  });
});

/** Inert kill effects for restartSession's own branches: the process is
 * found and verified, and `alive` decides whether it outlives the signals. */
function fakeKill(alive: boolean, signals: string[]): SessionKillDeps {
  return {
    configDirs: () => ["/fake/.claude"],
    sessionsIn: () => Promise.resolve([{ sessionId: SID, pid: 4242, cwd: "/w", name: "n" }]),
    readArgv0: () => Promise.resolve("claude"),
    sendSignal: (_pid, sig) => {
      signals.push(sig);
    },
    isAlive: () => alive,
    sleep: () => Promise.resolve(),
    timing: { secondSignalAfterMs: 100, pollIntervalMs: 20, totalGraceMs: 300 },
  };
}

function restartDeps(
  kill: SessionKillDeps,
  calls: { launches: LaunchInput[]; stopped: number },
): SessionRestartDeps {
  return {
    launcher: launcher("/bin/true", "/w"),
    kill,
    runsAs: () => Promise.resolve({ model: "sonnet", effort: "low" }),
    stopped: () => {
      calls.stopped += 1;
    },
    launchSettings: () => Promise.resolve({ ok: true, settings: undefined }),
    launch: (launch) => {
      calls.launches.push(launch);
      return Promise.resolve({
        ok: true,
        response: { ok: true, exit_code: 0, stdout: "", stderr: "" },
      });
    },
    log: { info: () => {} },
  };
}

describe("restartSession", () => {
  test("a process not seen gone after the signals is restart_timeout, and is not resumed", async () => {
    const signals: string[] = [];
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(SID, {}, restartDeps(fakeKill(true, signals), calls));
    if (outcome.ok) throw new Error("a process not seen gone was restarted");
    expect(outcome.code).toBe("restart_timeout");
    expect(outcome.msg).toContain("was not seen gone");
    // The kill's two SIGTERMs, never SIGKILL (DR-0028).
    expect(signals).toEqual(["SIGTERM", "SIGTERM"]);
    expect(calls).toEqual({ launches: [], stopped: 0 });
  });

  // The launch command refuses a resume of a session ccmsg peers lists, so
  // the stopped session is out of the daemon's registry (stopped) before the
  // command runs.
  test("the stopped session is forgotten before the launch command is run", async () => {
    const order: string[] = [];
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const base = restartDeps(fakeKill(false, []), calls);
    const outcome = await restartSession(
      SID,
      {},
      {
        ...base,
        stopped: (resume) => {
          order.push("stopped");
          base.stopped(resume);
        },
        launch: (launch, settings) => {
          order.push("launch");
          return base.launch(launch, settings);
        },
      },
    );
    expect(outcome.ok).toBe(true);
    expect(order).toEqual(["stopped", "launch"]);
  });

  test("the resume carries the request's prompt", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(
      SID,
      { prompt: "再起動した。続きを" },
      restartDeps(fakeKill(false, []), calls),
    );
    expect(outcome.ok).toBe(true);
    expect(calls.launches.map((launch) => launch.prompt)).toEqual(["再起動した。続きを"]);
  });

  test("the request's model and effort go to the resume as they are, over what the session runs as", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    let runsAsAsked = 0;
    const deps = {
      ...restartDeps(fakeKill(false, []), calls),
      runsAs: () => {
        runsAsAsked += 1;
        return Promise.resolve({ model: "sonnet" as const, effort: "low" as const });
      },
    };
    const outcome = await restartSession(SID, { model: "opus", effort: "max" }, deps);
    expect(outcome.ok).toBe(true);
    expect(calls.launches).toEqual([
      { cwd: "/w", resume: SID, model: "opus", effort: "max", name: "n" },
    ]);
    // Both named: what the session runs as is not needed.
    expect(runsAsAsked).toBe(0);
  });

  test("a field the request leaves out is what the session runs as", async () => {
    const sameModel: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    await restartSession(SID, { model: "sonnet" }, restartDeps(fakeKill(false, []), sameModel));
    expect(sameModel.launches.map(({ model, effort }) => ({ model, effort }))).toEqual([
      { model: "sonnet", effort: "low" },
    ]);
    const onlyEffort: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    await restartSession(SID, { effort: "xhigh" }, restartDeps(fakeKill(false, []), onlyEffort));
    expect(onlyEffort.launches.map(({ model, effort }) => ({ model, effort }))).toEqual([
      { model: "sonnet", effort: "xhigh" },
    ]);
  });

  // DR-0018 §3.9: a model chosen anew takes its own effort, the launch
  // command's to choose; the session's effort is not carried onto it.
  test("another model named alone leaves the effort to the launch command", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    await restartSession(SID, { model: "haiku" }, restartDeps(fakeKill(false, []), calls));
    expect(calls.launches).toEqual([{ cwd: "/w", resume: SID, model: "haiku", name: "n" }]);
  });

  // 何を保証するか: 再起動の model がフルモデル名なら、そのまま resume へ渡す
  // (2026-12-01)。読み替えないため、稼働中の簡易名と同系列でも別モデルとして扱い、
  // 未指定の effort は起動コマンドに任せる。
  test("a full model name goes to the resume as it is written", async () => {
    for (const model of ["claude-opus-5-5", "opus[1m]"]) {
      const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
      const deps = {
        ...restartDeps(fakeKill(false, []), calls),
        runsAs: () => Promise.resolve({ model: "opus" as const, effort: "high" as const }),
      };
      await restartSession(SID, { model }, deps);
      expect(calls.launches).toEqual([{ cwd: "/w", resume: SID, model, name: "n" }]);
    }
  });

  // A restart without a prompt is resumed without one (kawaz 2026-12-08): the
  // daemon adds no prompt of its own, and the launch command starts the
  // session waiting for its first input. The webui's form opens on
  // RESTART_PROMPT and sends it unless the person clears it.
  test("without a prompt in the request the resume carries none", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(SID, {}, restartDeps(fakeKill(false, []), calls));
    expect(outcome.ok).toBe(true);
    expect(calls.stopped).toBe(1);
    expect(calls.launches).toEqual([
      { cwd: "/w", resume: SID, model: "sonnet", effort: "low", name: "n" },
    ]);
  });

  // Both are not_found (DR-0028); the msg says whether no record names the
  // session or the pid it names could not be confirmed to be claude.
  test("no record of the session is not_found that says so, before any signal", async () => {
    const signals: string[] = [];
    const kill = { ...fakeKill(false, signals), sessionsIn: () => Promise.resolve([]) };
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(SID, {}, restartDeps(kill, calls));
    expect(outcome).toEqual({
      ok: false,
      code: "not_found",
      msg: `no process for session ${SID}`,
    });
    expect(signals).toEqual([]);
    expect(calls).toEqual({ launches: [], stopped: 0 });
  });

  test("a pid not confirmed to be claude is not_found that names the pid, before any signal", async () => {
    const signals: string[] = [];
    const kill = { ...fakeKill(false, signals), readArgv0: () => Promise.resolve("/usr/bin/vim") };
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(SID, {}, restartDeps(kill, calls));
    expect(outcome).toEqual({
      ok: false,
      code: "not_found",
      msg: `the process of session ${SID} (pid 4242) could not be confirmed to be claude`,
    });
    expect(signals).toEqual([]);
    expect(calls).toEqual({ launches: [], stopped: 0 });
  });

  test("a record without a cwd is restart_unavailable, before any signal", async () => {
    const signals: string[] = [];
    const kill = {
      ...fakeKill(false, signals),
      sessionsIn: () => Promise.resolve([{ sessionId: SID, pid: 4242 }]),
    };
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const outcome = await restartSession(SID, {}, restartDeps(kill, calls));
    expect(outcome.ok ? undefined : outcome.code).toBe("restart_unavailable");
    expect(signals).toEqual([]);
  });

  // DR-0063 §5: the settings file is made before the stop, so a project
  // whose autoMode does not read leaves the session running.
  test("a project autoMode that does not read is project_auto_mode_unreadable, before any signal", async () => {
    const signals: string[] = [];
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const asked: string[] = [];
    const deps: SessionRestartDeps = {
      ...restartDeps(fakeKill(false, signals), calls),
      launchSettings: (cwd) => {
        asked.push(cwd);
        return Promise.resolve({ ok: false, msg: "project-auto-mode.json does not read" });
      },
    };
    const outcome = await restartSession(SID, {}, deps);
    expect(outcome).toEqual({
      ok: false,
      code: "project_auto_mode_unreadable",
      msg: "project-auto-mode.json does not read",
    });
    expect(asked).toEqual(["/w"]);
    expect(signals).toEqual([]);
    expect(calls).toEqual({ launches: [], stopped: 0 });
  });

  test("the settings file made before the stop is the one the resume is launched with", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const made = {
      ok: true,
      settings: { path: "/state/launch-settings/ab.json", entries: 2 },
    } as const;
    const handed: LaunchSettingsOutcome[] = [];
    const deps: SessionRestartDeps = {
      ...restartDeps(fakeKill(false, []), calls),
      launchSettings: () => Promise.resolve(made),
      launch: (_launch, settings) => {
        handed.push(settings);
        return Promise.resolve({
          ok: true,
          response: { ok: true, exit_code: 0, stdout: "", stderr: "" },
        });
      },
    };
    expect((await restartSession(SID, {}, deps)).ok).toBe(true);
    expect(handed).toEqual([made]);
  });

  test("a model or effort the session runs as names none of is left to the launch command, and logged", async () => {
    const calls: { launches: LaunchInput[]; stopped: number } = { launches: [], stopped: 0 };
    const logged: string[] = [];
    const deps = {
      ...restartDeps(fakeKill(false, []), calls),
      runsAs: () => Promise.resolve({}),
      log: { info: (msg: string) => logged.push(msg) },
    };
    await restartSession(SID, {}, deps);
    expect(calls.launches).toEqual([{ cwd: "/w", resume: SID, name: "n" }]);
    expect(logged).toContain(
      `resume-runs-as: ${SID} runs as no model or effort that a launch can name; left to the launch command`,
    );
  });
});

describe("session_restart and the current login", () => {
  // 何を保証するか: daemon がセッションを起動し直す直前に、現在のログインを
  // 読み直す (DR-0074 §9 の契機)。起動したセッションの警告の判定に、その時点の
  // 現在のログインを使うため。読み取りは差し替え (createLoginWatch) で数える。
  test("a restart reads the current login again", async () => {
    const proc = fakeClaude();
    try {
      const cwd = fs.realpathSync(tmp("restart-cwd-"));
      const config = claudeConfigDir(proc.pid, cwd);
      const command = launchCommand(tmp("restart-bin-"), proc.pid);
      await withDaemon(command, config.dir, async (ctx) => {
        const session = await sessionConn(ctx, SID, { cwd, config_dir: config.dir });
        const user = await userConn(ctx);
        let reads = 0;
        ctx.daemon.login = createLoginWatch(
          () => ctx.daemon,
          { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 100023 },
          async () => {
            reads += 1;
            return { state: "known", asid: 100023 };
          },
        );
        const reply: SessionRestartResponse = await user.requestOk({
          op: "session_restart",
          session_id: SID,
        });
        expect(reply.exit_code).toBe(0);
        expect(reads).toBe(1);
        await proc.exited;
        session.close();
        user.close();
      });
    } finally {
      proc.kill("SIGKILL");
    }
  });
});
