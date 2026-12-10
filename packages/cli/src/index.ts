#!/usr/bin/env bun
// ccmsg CLI. Subcommand style, long options, no-args prints help (per kawaz CLI
// conventions). These go through ensure-daemon, which starts the daemon when
// none runs: `peers`, `agents`, `notify`, `stop`, `daemon start` / `restart`,
// `sidecar begin` and `service run`. `status`, `daemon stop`, `secret` and
// `sidecar pipe` only reach a running one, and `dump`, `origins`,
// `launch-context`, `service register` / `unregister` / `status`,
// `sidecar watch` and `version` do not reach the daemon (DR-0002 §2).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AllowedOriginsTextSchema,
  VERSION,
  errorText,
  isSessionIdShape,
  migrateLegacyConfigFiles,
  parseWith,
  SessionStateFileTextSchema,
  resolvePaths,
  sessionProjectDir,
  type Identity,
  type ReplyOf,
  type RequestInput,
  type SessionStateFile,
} from "@ccmsg/protocol";
import { runDaemon } from "@ccmsg/daemon/run";
import {
  detectConfigDirs,
  dumpSession,
  formatJsonlDump,
  formatTextDump,
  writeSessionDumpFile,
} from "@ccmsg/daemon/session-dump";
import {
  Client,
  connectIfRunning,
  DAEMON_SHUTDOWN_WAIT_MS,
  ensureDaemon,
  isShuttingDown,
  stopRunningDaemon,
  waitDaemonGone,
  type DaemonWaitNotice,
} from "./client.ts";
import {
  getVcsLocation,
  pruneOldSessionFiles,
  resolveBumpSemverBin,
  sessionFilePath,
  writeSessionFile,
} from "./session-begin.ts";
import { runPipe } from "./pipe.ts";
import { runWatchChild } from "./watch-child.ts";
import { type AgentsFormat, agentsTable } from "./agents.ts";
import { runSecretCommand } from "./secret.ts";
import { runLaunchContext } from "./launch-context.ts";
import {
  registerService,
  runServiceJob,
  SERVICE_LABEL,
  serviceStatus,
  systemJobDeps,
  systemServiceDeps,
  unregisterService,
} from "./service.ts";

// --- arg parsing -----------------------------------------------------------

const BOOL_FLAGS = new Set([
  "continue",
  "print",
  "self",
  "foreground",
  "no-thinking",
  "no-agent",
  "force",
  "help",
  "help-full",
  "version",
]);

/** Write ops require a session identity; without one the CLI refuses to run
 * rather than silently acting as the User, which would forge the person's
 * words (docs/issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md).
 * peers/status stay available identity-less because they only observe. */
const WRITE_OPS = new Set(["notify"]);

interface Parsed {
  positionals: string[];
  opts: Record<string, string | boolean>;
}

function parseArgs(args: string[]): Parsed {
  const positionals: string[] = [];
  const opts: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) break;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq >= 0) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (BOOL_FLAGS.has(key)) {
          opts[key] = true;
        } else {
          const next = args[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            opts[key] = next;
            i++;
          } else {
            opts[key] = true;
          }
        }
      }
    } else if (a === "-h") {
      opts.help = true;
    } else {
      positionals.push(a);
    }
  }
  return { positionals, opts };
}

function str(opts: Record<string, string | boolean>, key: string): string | undefined {
  const v = opts[key];
  return typeof v === "string" ? v : undefined;
}

function requireArg(v: string | undefined, name: string, usage: string): string {
  if (v === undefined || v === "") throw new Error(`missing <${name}>\n  usage: ${usage}`);
  return v;
}

// --- identity --------------------------------------------------------------

/** Best-effort read of the session state file `sidecar begin` writes. Missing
 *  file, unreadable, or not of the state file's shape all resolve to undefined —
 *  this is an optional enrichment (cwd/repo_root/branch for a richer hello),
 *  never a hard requirement for `hello` to succeed. */
function readSessionFile(stateDir: string, sid: string): SessionStateFile | undefined {
  let text: string;
  try {
    text = fs.readFileSync(sessionFilePath(stateDir, sid), "utf8");
  } catch {
    return undefined;
  }
  const stored = parseWith(SessionStateFileTextSchema, text);
  return stored.ok ? stored.value : undefined;
}

/** `undefined` and `""` both collapse to `undefined` — an env var
 *  present-but-blank (a CI/shell environment accident) must not shadow a real
 *  value from the session file. */
function strField(v: string | undefined): string | undefined {
  return v !== undefined && v !== "" ? v : undefined;
}

/** Resolve a session identity from flags + env, or null when no sid is
 * available. The CLI intentionally does NOT fall back to `{ role: "user" }`
 * for a missing sid — that fallback forges the User's words when a subprocess
 * inherits an env without CCMSG_SID
 * (docs/issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md).
 * Callers of write ops turn this null into a hard error; observe-only ops
 * (peers/status) treat null as user role. */
function resolveSessionIdentity(
  opts: Record<string, string | boolean>,
  cmd: string,
): Identity | null {
  // `notify` uses --sid for its target, so it must not double as an identity override
  // there; --as-session still works everywhere.
  const sidOverride =
    cmd === "notify" ? str(opts, "as-session") : (str(opts, "sid") ?? str(opts, "as-session"));
  // Env auto-detect: CCMSG_SID first (an explicit override for manual
  // invocation / tests), then CLAUDE_CODE_SESSION_ID (Claude Code's own env,
  // exported into Bash subprocesses, so this is the normal path a `ccmsg
  // notify --self` run from a session's own justfile resolves through). `strField`
  // collapses empty strings to undefined so `CCMSG_SID=""` (a shell/CI env
  // accident) doesn't shadow a real CLAUDE_CODE_SESSION_ID; same pattern used
  // elsewhere in this function for CCMSG_TRANSCRIPT_PATH and friends.
  const sid =
    sidOverride ?? strField(process.env.CCMSG_SID) ?? strField(process.env.CLAUDE_CODE_SESSION_ID);
  // The daemon refuses a session hello whose sid is not a Claude Code session
  // id (the sid names its sidecar's socket and the envelopes it sends); refuse it
  // here first so the reason names the flag or variable it came from.
  if (sid && !isSessionIdShape(sid)) {
    throw new Error(
      `session id must be a Claude Code session id (lowercase UUID), got "${sid}" ` +
        "(from --sid / --as-session / CCMSG_SID / CLAUDE_CODE_SESSION_ID)",
    );
  }
  if (sid) {
    // CCMSG_CWD/CCMSG_REPO_ROOT/CCMSG_BRANCH env vars are an override knob
    // (manual invocation, tests) — when present they win over what `sidecar
    // begin` wrote to the session file. Absent, fall back to the file.
    const stored = readSessionFile(resolvePaths().stateDir, sid);
    // The transcript path is announced only through the override knob: no
    // writer of the state file knows it (the hooks module has no `$` that
    // says it), and without one the daemon finds the session's transcript
    // under its config dir (DR-0039 Consequences). Announced only if the file
    // it names exists — the daemon (DR-0009) checks path *shape*, not
    // existence.
    const transcriptPathCandidate = strField(process.env.CCMSG_TRANSCRIPT_PATH);
    const transcriptPath =
      transcriptPathCandidate !== undefined && fs.existsSync(transcriptPathCandidate)
        ? transcriptPathCandidate
        : undefined;
    // CCMSG_REPO_ROOT: env wins over the session file.
    // No existence/shape check here (unlike transcript_path's fs.existsSync):
    // the daemon's hello-time validation (DR-0008 addendum) is the actual trust
    // boundary (absolute + realpath-resolvable + strict ancestor of cwd + not
    // "/"/$HOME), so this CLI layer only needs to not forward a blank string.
    const repoRoot = strField(process.env.CCMSG_REPO_ROOT) ?? strField(stored?.repo_root);
    // CCMSG_BRANCH: env wins over the session file. Optional like repo_root
    // (branch may be unknown/detached).
    const branch = strField(process.env.CCMSG_BRANCH) ?? strField(stored?.branch);
    // The config dir of THIS process is the session's own: the CLI runs as a
    // child of the Claude Code session, so it inherits whatever face that
    // session was launched under. Unset means Claude Code's default rather
    // than "unknown" (both ends of a comparison fall back to the same path),
    // so the flag still works for the common single-config-dir setup.
    const configDir = strField(process.env.CLAUDE_CONFIG_DIR) ?? path.join(os.homedir(), ".claude");
    // Where the session is, from the fixed sources alone (DR-0003 §3
    // 「所在の正本」): the CCMSG_CWD override knob, then the state file (the
    // session's project root as the hooks module read it), then
    // CLAUDE_PROJECT_DIR for a session whose state file never got written.
    // `process.cwd()` is deliberately not among them: this CLI runs as a child
    // of whichever Bash tool invocation called it, so its working directory is
    // wherever that tool last `cd`'d to — announcing it would move the session
    // there for everyone reading `peers`. Empty means
    // "not stated" and leaves the daemon holding what it registered before.
    const cwd =
      strField(process.env.CCMSG_CWD) ?? strField(stored?.cwd) ?? sessionProjectDir() ?? "";
    return {
      role: "session",
      sid,
      cwd,
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
      ...(repoRoot ? { repo_root: repoRoot } : {}),
      ...(branch ? { branch } : {}),
      config_dir: configDir,
    };
  }
  return null;
}

/** stderr message + exit code for write ops invoked without a sid. Centralized
 * so every write op rejects the same way, and the
 * message names every env var and flag a caller might expect to work. */
function refuseWriteWithoutSid(cmd: string): never {
  process.stderr.write(
    `ccmsg: '${cmd}' requires a session identity; refusing to act as the User.\n` +
      "  Set one of:\n" +
      "    CLAUDE_CODE_SESSION_ID=<sid>  (Claude Code's own env; auto-detected when exported)\n" +
      "    CCMSG_SID=<sid>            (explicit override, manual invocation / tests)\n" +
      "    --as-session <sid>         (explicit override on the command line)\n" +
      "  From a Claude Code session, CLAUDE_CODE_SESSION_ID is normally already set,\n" +
      "  so the bare command is enough.\n",
  );
  process.exit(1);
}

// --- output ----------------------------------------------------------------

function output<R extends { readonly ok?: boolean }>(res: R): number {
  const line = `${JSON.stringify(res)}\n`;
  if (res.ok === false) {
    process.stderr.write(line);
    return 1;
  }
  process.stdout.write(line);
  return 0;
}

/** The wait ensureDaemon tells of (a daemon shutting down), on standard
 * error: standard output carries the command's JSON. */
const toStderr: DaemonWaitNotice = (line) => {
  process.stderr.write(`${line}\n`);
};

// --- commands --------------------------------------------------------------

/** `ccmsg notify`: the result printed on stdout as it came, and the exit
 * status saying whether the notice arrived — a caller that has to know (a
 * justfile step) need not read the JSON. */
async function runNotify(identity: Identity, req: RequestInput & { op: "notify" }): Promise<never> {
  const paths = resolvePaths();
  const client = await ensureDaemon(paths, identity, process.env, toStderr);
  const res = await client.request(req);
  client.close();
  if (!res.ok) process.exit(output(res));
  process.stdout.write(`${JSON.stringify(res)}\n`);
  process.exit(res.result.outcome === "delivered" ? 0 : 1);
}

// --- sidecar ---------------------------------------------------------------

const SIDECAR_HELP = `ccmsg sidecar — what the ccmsg hooks module runs for its session: its
start, its connection to the daemon, and the commands it watches. Not for
direct use.
`;

/** `ccmsg sidecar begin` (DR-0039 §2), `ccmsg sidecar pipe` (DR-0071) and
 * `ccmsg sidecar watch` (DR-0077 §15). All are the hooks module's: it runs
 * the first when the session starts or changes its id, keeps the second open
 * as its connection to the daemon, which carries everything else between
 * them (its tools' requests among them), and keeps the third open to run
 * the commands of its `watch` tool. The help says no more than that on
 * purpose (DR-0035 §4). */
async function runSidecarCommand(args: string[]): Promise<void> {
  const { positionals, opts } = parseArgs(args);
  if (opts.help === true) {
    process.stdout.write(SIDECAR_HELP);
    return;
  }
  if (positionals[0] === "begin") {
    await runSidecarBegin(opts);
    return;
  }
  if (positionals[0] === "pipe") {
    await runSidecarPipe(positionals.slice(1), opts);
    return;
  }
  if (positionals[0] === "watch") {
    await runSidecarWatch(positionals.slice(1), opts);
    return;
  }
  const given = positionals[0] === undefined ? "no subcommand" : `'${positionals[0]}'`;
  process.stderr.write(
    `ccmsg sidecar: ${given}: the subcommands are begin, pipe and watch (see ccmsg sidecar --help)\n`,
  );
  process.exit(2);
}

/** `ccmsg sidecar pipe`: connect to the daemon's socket and pass standard
 * input to it and what it writes to standard output, until either ends
 * (DR-0071 §2). Exits 0 when either ended, 1 with the reason on standard
 * error when no daemon could be reached: none is started (DR-0002 §2), the
 * module that keeps the pipe opens it again later. */
async function runSidecarPipe(
  positionals: string[],
  opts: Record<string, string | boolean>,
): Promise<never> {
  const option = Object.keys(opts)[0];
  const given = positionals[0] ?? (option !== undefined ? `--${option}` : undefined);
  if (given !== undefined) {
    process.stderr.write(`ccmsg sidecar pipe: unexpected argument '${given}'\n`);
    process.exit(2);
  }
  const socketPath = resolvePaths().sock;
  const ended = await runPipe({ socketPath, input: process.stdin, output: process.stdout });
  switch (ended.kind) {
    case "input_ended":
      break;
    case "connection_closed":
      process.stderr.write(`ccmsg sidecar pipe: the daemon closed ${socketPath}\n`);
      break;
    case "unreachable":
      process.stderr.write(`ccmsg sidecar pipe: cannot reach ${socketPath}: ${ended.reason}\n`);
      process.exit(1);
  }
  // What the daemon wrote last goes out before the process does.
  process.stdout.write("", () => process.exit(0));
  return new Promise<never>(() => {});
}

/** `ccmsg sidecar watch`: run the commands of the module's `watch`
 * registrations as its requests on standard input say, and write what they
 * output and how they ended to standard output (DR-0077 §15). Ends when
 * standard input ends or the process is signalled, stopping every command's
 * process group first. Reaches no daemon. */
async function runSidecarWatch(
  positionals: string[],
  opts: Record<string, string | boolean>,
): Promise<never> {
  const option = Object.keys(opts)[0];
  const given = positionals[0] ?? (option !== undefined ? `--${option}` : undefined);
  if (given !== undefined) {
    process.stderr.write(`ccmsg sidecar watch: unexpected argument '${given}'\n`);
    process.exit(2);
  }
  const ended = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(signal, () => ended.abort());
  }
  // A reader gone from standard output (the module's process) ends it too.
  process.stdout.on("error", () => ended.abort());
  await runWatchChild({
    input: process.stdin,
    write: (line) => {
      process.stdout.write(line);
    },
    env: process.env,
    signal: ended.signal,
  });
  process.exit(0);
}

/** `ccmsg sidecar begin --sid <sid> --cwd <dir>`: the session `<sid>` began
 * (its start, or the id it has after /clear or /resume) in `<dir>`, its
 * project root. Writes the session's state file, which every CLI hello of the
 * session reads to name it, brings the daemon up if none is running, and
 * says to it where the session is. The module runs it without waiting on it, so the daemon's start does not
 * hold the session up. */
async function runSidecarBegin(opts: Record<string, string | boolean>): Promise<never> {
  const usage = "ccmsg sidecar begin --sid <sid> --cwd <dir>";
  const sid = str(opts, "sid");
  const cwd = str(opts, "cwd");
  if (sid === undefined || !isSessionIdShape(sid) || cwd === undefined || !path.isAbsolute(cwd)) {
    process.stderr.write(
      `ccmsg sidecar begin: --sid must be a session id and --cwd an absolute path\n  usage: ${usage}\n`,
    );
    process.exit(2);
  }
  const paths = resolvePaths();
  const { repoRoot, branch } = await getVcsLocation(cwd, {
    bin: resolveBumpSemverBin(),
  });
  writeSessionFile(paths.stateDir, sid, {
    cwd,
    ...(repoRoot ? { repo_root: repoRoot } : {}),
    ...(branch ? { branch } : {}),
    updated_at: new Date().toISOString(),
  });
  pruneOldSessionFiles(paths.stateDir);
  // The hello is the session's, from the file just written: the module's pipe
  // starts beside this command, not after it, and may have named the run
  // before the file said where the session is (a new session's first start
  // has no file of its sid yet).
  const identity = resolveSessionIdentity(opts, "sidecar begin") ?? { role: "user" };
  try {
    (await ensureDaemon(paths, identity, process.env, toStderr)).close();
  } catch (e) {
    process.stderr.write(`ccmsg sidecar begin: the daemon did not come up: ${errorText(e)}\n`);
    process.exit(1);
  }
  process.exit(0);
}

/** The daemon, started if none runs; exit 3 with why when none can be had. */
async function daemonOrExit(identity: Identity, command: string): Promise<Client> {
  try {
    return await ensureDaemon(resolvePaths(), identity, process.env, toStderr);
  } catch (e) {
    process.stderr.write(`ccmsg ${command}: the daemon could not be reached: ${errorText(e)}\n`);
    process.exit(3);
  }
}

/** Ping an already-connected client and shape the result the way `status`/`daemon
 * start` report it (used by both so the two commands can't drift apart). Closes
 * `client` before returning. */
async function pingRunningStatus(
  client: Client,
  paths: ReturnType<typeof resolvePaths>,
): Promise<
  ReplyOf<"ping"> & { readonly running: true; readonly stateDir: string; readonly dataDir: string }
> {
  const pong = await client.request({ op: "ping" });
  client.close();
  return { running: true, ...pong, stateDir: paths.stateDir, dataDir: paths.dataDir };
}

async function runStatus(): Promise<never> {
  const paths = resolvePaths();
  const client = await connectIfRunning(paths);
  if (!client) {
    output({ ok: true, running: false, stateDir: paths.stateDir, dataDir: paths.dataDir });
    process.exit(0);
  }
  output(await pingRunningStatus(client, paths));
  process.exit(0);
}

/** `ccmsg daemon start` — idempotent detached bring-up. Spawns the daemon (via
 * `ensureDaemon`'s existing spawn path, same one every other command uses) only
 * when nothing is listening yet, then reports the same shape as `status`. Uses
 * the `{role: "user"}` fallback identity (no session context exists at this
 * entry point, same as `status`/`peers`).
 *
 * A daemon shutting down still answers the ping, so the one listening is
 * reported as running (`started: false`) only when it is not shutting down
 * (isShuttingDown). One that is is waited for by `ensureDaemon`, which
 * connects to the next one, started when none answers (DR-0002 §4):
 * `started: true` says the daemon reported is not the one found listening. */
async function runDaemonStart(): Promise<never> {
  const paths = resolvePaths();
  const existing = await connectIfRunning(paths);
  if (existing) {
    if (!(await isShuttingDown(existing))) {
      output({ ...(await pingRunningStatus(existing, paths)), started: false });
      process.exit(0);
    }
    existing.close();
  }
  const client = await ensureDaemon(paths, { role: "user" }, process.env, toStderr);
  output({ ...(await pingRunningStatus(client, paths)), started: true });
  process.exit(0);
}

/** `ccmsg daemon restart` — stop the running daemon and bring a fresh one up in
 * its place, which is how an edited `<configDir>/config.{ts,js,json}` reaches a
 * live daemon: user configuration is read once at startup (DR-0018 LN-Q4) and
 * the `config.ts` path goes through a dynamic `import()`, whose module cache
 * hands back the first-loaded module for the rest of the process's life (a
 * cache-busting query does not defeat it under bun) — so no in-process reload
 * can observe the edit.
 *
 * The stop→respawn sequence is the same one `ensureDaemon` runs for a
 * client-driven version upgrade (shutdown, waitDaemonGone, spawn), reused here
 * rather than duplicated. Live sessions' hooks modules and webui tabs
 * reattach on their own once the replacement is listening; the modules'
 * no-spawn contract only keeps them from resurrecting a daemon nobody
 * replaced, and here the restarting client is the one putting it back.
 *
 * With nothing running this degrades to `daemon start` (restarted:false,
 * started:true) instead of erroring — "make a current daemon be running" is the
 * ask either way. */
async function runDaemonRestart(): Promise<never> {
  const paths = resolvePaths();
  const existing = await connectIfRunning(paths);
  if (existing) {
    try {
      await existing.request({ op: "shutdown", reason: "restart" });
    } catch {
      // daemon may drop the connection without replying
    }
    existing.close();
    await waitDaemonGone(paths.sock);
  }
  const client = await ensureDaemon(paths, { role: "user" }, process.env, toStderr);
  output({
    ...(await pingRunningStatus(client, paths)),
    restarted: existing !== null,
    started: existing === null,
  });
  process.exit(0);
}

/** `ccmsg daemon stop` — stop the running daemon and wait for it to exit
 * (stopRunningDaemon): `stopped: true` once it has, and `ok: false` with why
 * and what to do when it is still shutting down at the wait's limit. */
async function runDaemonStop(): Promise<never> {
  process.exit(output(await stopRunningDaemon(resolvePaths(), toStderr)));
}

/** `ccmsg stop <session-id> [--force]` — terminate the OS process behind a
 * Claude Code session, via the same daemon op (`session_kill`, DR-0028) the
 * webui's Status tab danger-zone button uses. `session_kill` is user-role
 * only (DR-0028: session-role agents must never kill each other), so this
 * hellos as `{ role: "user" }` unconditionally — same posture as `daemon
 * start`/`stop`/`status` — rather than picking up CLAUDE_CODE_SESSION_ID via
 * resolveSessionIdentity, which would hello as role "session" and get
 * rejected. The reply takes up to ~4s (the daemon's resolve-pid +
 * two-shot-SIGTERM sequence), which `request` simply waits out. */
async function runSessionKill(sessionId: string, force: boolean): Promise<never> {
  const paths = resolvePaths();
  const client = await ensureDaemon(paths, { role: "user" }, process.env, toStderr);
  const reply = await client.request({
    op: "session_kill",
    session_id: sessionId,
    ...(force ? { force: true } : {}),
  });
  client.close();
  process.exit(output(reply));
}

/** `ccmsg agents [--format <json|text>]` — the daemon's agents rows (op
 * `agents`, the webui's Sessions list): every live Claude Code process in the
 * config dirs the daemon serves, with its status. `json` (the default, as every
 * other command prints) is the reply as it came; `text` is a table. The op is
 * user role only, so this hellos as `{ role: "user" }` unconditionally, as
 * `stop` does: inside a Claude Code session the session's own identity would be
 * refused. */
async function runAgents(format: AgentsFormat): Promise<never> {
  const client = await daemonOrExit({ role: "user" }, "agents");
  const res = await client.request({ op: "agents" });
  client.close();
  if (!res.ok || format === "json") process.exit(output(res));
  process.stdout.write(agentsTable(res, os.homedir()));
  process.exit(0);
}

const SERVICE_HELP = `ccmsg service — start the daemon when you log in to macOS (a launchd job, opt-in)

Usage:
  ccmsg service register [--force]
  ccmsg service unregister | status | run

Commands:
  register [--force]   Write ~/Library/LaunchAgents/${SERVICE_LABEL}.plist and
                       load it into your GUI login (launchctl bootstrap). At each
                       login the job starts the daemon unless one of this login
                       and of this build or a newer one runs: it reads your
                       login shell's environment ($SHELL -lic, a shell of the sh
                       family; with another, or past 10 s, launchd's
                       environment) and starts the daemon in it, replacing one
                       left in an earlier login. It is not kept alive: the next
                       client starts a daemon that stops. The job runs ccmsg
                       through the PATH launcher (just install-launcher). The
                       plist keeps this shell's CLAUDE_CONFIG_DIR and the
                       variables that decide where the daemon's files are
                       (CCMSG_STATE_DIR, CCMSG_CONFIG_DIR, CCMSG_DATA_DIR,
                       XDG_STATE_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME), and these
                       win over the login shell's, in the job and in the daemon.
                       Loading it runs the job once now. A plist registered with
                       other values is kept unless --force
  unregister           Unload the job (launchctl bootout) and remove its plist
  status               Whether the plist is there (registered), and what launchd
                       says of the job (service: loaded, running, pid, last_exit)
  run                  What the job runs; it writes to <state dir>/service.log.
                       Not for direct use

Options:
  --force              register: replace a plist registered with other values
  -h, --help           Show this help

macOS only: on another OS each command exits 1 with the reason.
`;

/** `ccmsg service <register|unregister|status|run>` (service.ts). */
async function runServiceCommand(
  positionals: string[],
  opts: Record<string, string | boolean>,
): Promise<void> {
  const sub = positionals[0];
  if (opts["help-full"] === true) {
    printFullHelp();
    return;
  }
  if (sub === undefined || opts.help === true) {
    process.stdout.write(SERVICE_HELP);
    return;
  }
  const usage = sub === "register" ? "ccmsg service register [--force]" : `ccmsg service ${sub}`;
  if (positionals[1] !== undefined) {
    throw new Error(`unexpected argument "${positionals[1]}"\n  usage: ${usage}`);
  }
  const allowed = sub === "register" ? ["force"] : [];
  const unknown = Object.keys(opts).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new Error(`unknown option --${unknown}\n  usage: ${usage}`);
  }
  const deps = systemServiceDeps();
  switch (sub) {
    case "register":
      process.exit(output(await registerService(deps, opts.force === true)));
      return;
    case "unregister":
      process.exit(output(await unregisterService(deps)));
      return;
    case "status":
      process.exit(output(await serviceStatus(deps)));
      return;
    case "run":
      process.exit(output(await runServiceJob(systemJobDeps())));
      return;
    default:
      process.stderr.write(`ccmsg: unknown service command '${sub}'\n\n`);
      process.stderr.write(SERVICE_HELP);
      process.exitCode = 1;
      return;
  }
}

async function handleDaemon(
  positionals: string[],
  opts: Record<string, string | boolean>,
): Promise<void> {
  const sub = positionals[0];
  if (sub === "start") {
    await runDaemonStart();
    return;
  }
  if (sub === "run") {
    // blocks: the listen socket keeps the event loop alive
    void runDaemon({ foreground: opts.foreground === true });
    return;
  }
  if (sub === "stop") {
    await runDaemonStop();
    return;
  }
  if (sub === "restart") {
    await runDaemonRestart();
    return;
  }
  process.stderr.write("ccmsg: usage: ccmsg daemon <start|run|stop|restart>\n");
  process.exitCode = 1;
}

// --- help ------------------------------------------------------------------

function printHelp(): void {
  process.stdout.write(`Commands:
  dump <session-id> [--since <ts>]          セッション会話を圧縮 JSONL/text で回収
  peers [cwd(partial)]                      セッション一覧
  agents [--format text]                    Claude Code のセッションと状態の一覧
  notify --self --text <msg>                自セッションの会話に一言入れる (justfile等の組み込み用途)
  secret take <id> | <command>              webui から渡された秘密の値を標準出力に書く (パイプで使う)

Options:
  --help-full
`);
}

function printFullHelp(): void {
  process.stdout.write(`ccmsg v${VERSION} — central-daemon messenger for Claude Code sessions

Usage:
  ccmsg <command> [args] [options]

Commands:
  dump <session-id>            Export session handoff context (todos, agents) +
                               conversation entries as compact jsonl (default) or readable
                               text (--format text). --since/--until accept a
                               timezone-qualified ISO 8601 timestamp or a transcript
                               record uuid. Agents the dumped range never
                               involves fold to one line each (--agent expands one);
                               --no-thinking / --no-agent trim further. --out writes the
                               jsonl to a file and prints only its path (bare --out
                               auto-names it under <data>/dumps/)
  peers [<cwd>]                List connected sessions; positional <cwd> filters
                               by substring match on each session's cwd. Prints
                               the daemon's reply as JSON; a session whose
                               hooks module runs in a hyoui terminal carries
                               its HYOUI_SESSION_ID as hyoui_session_id. On
                               macOS, a session whose hooks module is connected
                               carries the login its process runs in as login
                               (bootsessionuuid and asid, as sysctl
                               kern.bootsessionuuid and /usr/bin/id -A print)
  agents                       List the live Claude Code sessions in the config
                               dirs the daemon serves: session id, Claude Code's
                               status (idle / busy / waiting / shell), whether
                               the main thread answers a turn, name, config
                               dir, cwd. Prints the daemon's reply as JSON;
                               --format text prints a table
  notify                       Put --text into a session's conversation, from this
                               session (--self / --sid). It arrives as a message
                               from another session does, and only in a session
                               running the ccmsg plugin's hooks module. Prints
                               the result; exits non-zero unless it arrived
  secret take <id>             Write the secret value the person handed to a
                               session from the webui, held under <id> for 5
                               minutes, to standard output as it was pasted.
                               Pipe it into the command that uses it. Exits 1
                               with the reason on stderr when nothing is held
                               under <id>. See ccmsg secret --help
  launch-context               For a launch command: the session a launch that
                               carries on from one (--continue [--print] /
                               --resume <id>) carries on from, and the model /
                               effort (--model / --effort) to add from its
                               transcript, as one JSON line. Reads the config
                               dir and the cwd a claude started here would use;
                               does not reach the daemon. See ccmsg
                               launch-context --help
  status                       Show daemon liveness / version / uptime / pid.
                               On macOS also the login the daemon runs in
                               (login) and the login the user is logged in at
                               now (current_login: null with no GUI login,
                               absent when the daemon cannot tell). Does not
                               start the daemon — use daemon start
  stop <session-id>            Terminate the OS process behind a Claude Code
                               session (same op the webui Status tab's
                               danger-zone button uses: resolve sid→pid fresh,
                               verify, two-shot SIGTERM, ~4s grace). Not to be
                               confused with "daemon stop", which stops the
                               ccmsg daemon itself. --force escalates to a
                               single SIGKILL instead (irreversible — only
                               after a graceful stop reported
                               terminated:false)
  sidecar                      What the ccmsg hooks module runs for its session:
                               its start, its connection to the daemon, and the
                               commands it watches. Not for direct use
  origins [list]               List persisted extra allowed Origins (webui reverse proxy)
  origins add <origin>         Allow an Origin (e.g. "https://ccmsg.example.com"), effective immediately
  origins remove <origin>      Remove a persisted Origin
  version                      Print the ccmsg version and exit
  daemon start                 Start the daemon detached if not already running
                               (idempotent: prints the same status either way;
                               started says whether the daemon is a new one).
                               A daemon shutting down is not taken as running:
                               the command waits up to ${String(DAEMON_SHUTDOWN_WAIT_MS / 1000)} s for it to exit,
                               then starts the next one
  daemon run [--foreground]    Run the daemon in this process
  daemon stop                  Gracefully stop the running daemon and wait up
                               to ${String(DAEMON_SHUTDOWN_WAIT_MS / 1000)} s for it to exit: prints stopped: true
                               once it has, or ok: false with why and what to
                               do (on standard error, exit 1) when it is still
                               shutting down
  daemon restart               Stop the daemon and start a fresh one — how an
                               edited config.ts/js/json (see CCMSG_CONFIG_DIR)
                               takes effect, since configuration is read once
                               at startup. Starts the daemon if none was running.
                               Live sessions and webui tabs reattach on their own
  service register             macOS: start the daemon when you log in, through
                               a launchd job (opt-in). See ccmsg service --help
  service unregister           macOS: remove that launchd job
  service status               macOS: whether that launchd job is registered
                               and loaded

Command Options:
  --since <value>              dump: inclusive lower bound — an ISO 8601 timestamp with
                               timezone, or a transcript record uuid. A uuid cuts at that
                               record itself, so records sharing its timestamp are not
                               dragged in (the webui shows each record's uuid)
  --until <timestamp|uuid>     dump: inclusive upper bound, same two forms as --since
  --format <format>            dump: 'jsonl' (default) or 'text'
                               agents: 'json' (default) or 'text' (a table)
  --out [path]                 dump: write the jsonl to a file and print only its
                               path. Bare --out auto-names it
                               <data>/dumps/<sid>-<YYYYMMDD-HHmmss>.jsonl.
                               Conflicts with --format text (stdout is the
                               human-reading form)
  --no-thinking                dump: drop assistant thinking entries (recovery use —
                               conclusions already reached the transcript)
  --no-agent                   dump: drop the agents/workflows context and the
                               agent-spawn / agent-send / peer-message entries
                               (journal use — leaves thinking and ccmsg traffic)
  --agent <id|name>            dump: keep only the entries involving one agent —
                               its spawn prompt, the messages sent to it, its
                               replies. Takes an agent id, a teammate name, or an
                               unambiguous id prefix. Conflicts with --no-agent
  --self                       notify: target own session (default when no --sid)
  --sid <sid>                  notify: target session id
  --text <text>                notify: notification text
  --foreground                 daemon run: also log to stderr
  --force                      stop: escalate to a single SIGKILL instead of
                               the graceful two-shot SIGTERM sequence.
                               service register: replace a plist registered
                               with other values
  --continue                   launch-context: the launch is claude --continue
  --print                      launch-context: with --continue, claude -p --continue
  --resume <session-id>        launch-context: the launch is claude --resume <id>
  --model <model>              launch-context: the model the launch names
  --effort <effort>            launch-context: the effort the launch names

Global Options:
  --sid <sid>                  Act as this session id (for 'notify', --sid is the
                               target instead; use --as-session to set identity there)
  --as-session <sid>           Act as this session id (works for every command)
  -h, --help                   Show the minimal command rail
  --help-full                  Show this complete reference
  --version                    Print the ccmsg version and exit

Notes:
  Write ops (notify) require a session
  identity (CCMSG_SID / CLAUDE_CODE_SESSION_ID / --as-session). Without one the
  CLI exits with a non-zero status rather than acting as the User. The User
  identity is issued by the webui backend only; the CLI cannot act as the User
  for write ops.
  No command sends to the person: their input reaches a session from the
  webui. A session sends to another session, and tells the person something,
  with the ccmsg plugin's tools (send / say / peers); its skill ccmsg says how.

Environment Variables:
  CCMSG_STATE_DIR              Override runtime dir (sock/lock/pid/log)
  CCMSG_CONFIG_DIR             Override config dir (config.ts, config.js, or
                               config.json — its say_command is the command
                               the daemon speaks the says and the requests
                               for permission with, /usr/bin/say when left
                               out — allowed-origins.json, say-dictionary.tsv:
                               the daemon's reading dictionary)
  CCMSG_DATA_DIR               Override data dir (dumps/*.jsonl)
  CCMSG_SID / CLAUDE_CODE_SESSION_ID  Session id for identity auto-detection.
                               CLAUDE_CODE_SESSION_ID is normally already set
                               inside a Claude Code session; CCMSG_SID is an
                               explicit override (wins when both are set,
                               manual invocation / tests). Both are ignored
                               for --as-session.
  CCMSG_BRANCH                 Current branch/bookmark of the session's checkout,
                               sent in hello (informational, webui session list)
  CCMSG_TRANSCRIPT_PATH        This session's Claude Code transcript jsonl path,
                               sent in hello (DR-0009); adopted only if the
                               daemon accepts it. Unset, the daemon finds the
                               transcript under the session's config dir
  CCMSG_REPO_ROOT              Absolute path of this repo's workspace/worktree
                               container, sent in hello (DR-0008 addendum;
                               the session's state file carries it otherwise);
                               adopted only if the daemon accepts it (widens
                               fs_list/fs_read to sibling workspaces instead of
                               just cwd)
  CCMSG_HTTP_BIND              webui/HTTP binds, comma-separated host:port
                               (daemon side, default 127.0.0.1:8642,[::1]:8642,
                               "off" to disable)
  CCMSG_HTTP_ALLOW             webui/HTTP source-IP allowlist, comma-separated CIDR/IP
                               (daemon side, default 127.0.0.0/8,::1 — loopback only)
  CCMSG_HTTP_ALLOW_ORIGIN      extra allowed browser Origin values, comma-separated
                               (daemon side, e.g. https://<machine>.<tailnet>.ts.net
                               for tailscale serve; loopback origins allowed by default)
`);
}

// --- main ------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    printHelp();
    return;
  }
  // Ahead of the shared help handling, so `ccmsg sidecar --help` prints the
  // sidecar's own line rather than the command rail.
  if (argv[0] === "sidecar") {
    await runSidecarCommand(argv.slice(1));
    return;
  }
  // The same for `ccmsg secret --help`, and its id is taken as it stands.
  if (argv[0] === "secret") {
    await runSecretCommand(argv.slice(1));
    return;
  }
  // The same for `ccmsg service --help`. It reads no session identity: the
  // launchd job it registers runs as no session.
  if (argv[0] === "service") {
    const { positionals, opts } = parseArgs(argv.slice(1));
    await runServiceCommand(positionals, opts);
    return;
  }
  // The same for `ccmsg launch-context --help`. It reads no session identity
  // and never reaches the daemon: a launch command runs it before claude starts.
  if (argv[0] === "launch-context") {
    const { positionals, opts } = parseArgs(argv.slice(1));
    await runLaunchContext(positionals, opts);
    return;
  }
  // Parse the whole argv so options may appear before or after the command (kawaz
  // CLI convention: option position is not fixed). The first positional is the command.
  const { positionals, opts } = parseArgs(argv);
  if (opts["help-full"] === true) {
    printFullHelp();
    return;
  }
  if (opts.version === true || positionals[0] === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const [cmd, ...args] = positionals;
  if (opts.help === true || cmd === undefined) {
    printHelp();
    return;
  }

  if (cmd === "daemon") {
    await handleDaemon(args, opts);
    return;
  }

  // `stop` hellos as role "user" unconditionally (see runSessionKill's doc
  // comment) — handled before resolveSessionIdentity so a caller running
  // inside a Claude Code session (CLAUDE_CODE_SESSION_ID set) doesn't get its
  // own sid picked up as the identity and rejected by session_kill's
  // user-role gate.
  if (cmd === "stop") {
    const usage = "ccmsg stop <session-id> [--force]";
    const sid = requireArg(args[0], "session-id", usage);
    await runSessionKill(sid, opts.force === true);
    return;
  }

  // `agents` hellos as role "user" too (runAgents' doc comment), for the same
  // reason as `stop`.
  if (cmd === "agents") {
    const usage = "ccmsg agents [--format <json|text>]";
    if (args[0] !== undefined)
      throw new Error(`unexpected argument "${args[0]}"\n  usage: ${usage}`);
    const format = str(opts, "format") ?? "json";
    if (format !== "json" && format !== "text") {
      throw new Error(`--format must be 'json' or 'text' (got '${format}')\n  usage: ${usage}`);
    }
    await runAgents(format);
    return;
  }

  const sessionIdentity = resolveSessionIdentity(opts, cmd);
  // Write ops refuse to run without a sid — silently degrading to the User is
  // the masquerade bug (docs/issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md).
  if (sessionIdentity === null && WRITE_OPS.has(cmd)) refuseWriteWithoutSid(cmd);
  // Observe ops fall back to user role: peers/status don't need identity, but
  // hello with role=user is harmless and uniform.
  const identity: Identity = sessionIdentity ?? { role: "user" };

  switch (cmd) {
    case "dump": {
      const usage =
        "ccmsg dump <session-id> [--out [path]] [--since <timestamp|uuid>] [--until <timestamp|uuid>] [--format <jsonl|text>] [--no-thinking] [--no-agent] [--agent <id|name>]";
      const sid = requireArg(args[0], "session-id", usage);
      if (args[1] !== undefined)
        throw new Error(`unexpected argument "${args[1]}"\n  usage: ${usage}`);
      const format = str(opts, "format") ?? "jsonl";
      if (format !== "jsonl" && format !== "text") {
        throw new Error(`--format must be 'jsonl' or 'text' (got '${format}')\n  usage: ${usage}`);
      }
      // `--out` (bare) auto-names inside the daemon's dumps/, `--out <path>`
      // names the file. The file is always JSONL — it exists to be read back
      // by another session, and `--format text` is the human-reading form that
      // stdout already serves. Refusing the combination beats silently
      // ignoring one of the two flags.
      const out = opts.out;
      if (out !== undefined && format === "text") {
        throw new Error(`--out writes JSONL; drop --format text\n  usage: ${usage}`);
      }
      const paths = resolvePaths();
      const dump = await dumpSession(sid, {
        // Looked up in the `.claude*` dirs of this process's own HOME.
        configDirs: detectConfigDirs(os.homedir()),
        ...(str(opts, "since") ? { since: str(opts, "since") } : {}),
        ...(str(opts, "until") ? { until: str(opts, "until") } : {}),
        ...(opts["no-thinking"] === true ? { noThinking: true } : {}),
        ...(opts["no-agent"] === true ? { noAgent: true } : {}),
        ...(str(opts, "agent") ? { agent: str(opts, "agent") } : {}),
      });
      if (out !== undefined) {
        const file = writeSessionDumpFile(
          dump,
          typeof out === "string" ? { file: out } : { dir: paths.dumps },
        );
        // Path only: the caller's next move is to hand this to something else,
        // so anything beside it would have to be stripped back off.
        process.stdout.write(`${file}\n`);
        return;
      }
      if (format === "text") {
        process.stdout.write(formatTextDump(dump));
      } else {
        process.stdout.write(formatJsonlDump(dump));
      }
      return;
    }
    case "peers": {
      // `peers [cwd(partial)]` の cwd 部分一致フィルタは CLI 側で絞り込む
      // (webui と共用する op:"peers" に CLI 専用パラメータを増やさないため)。
      const cwdFilter = args[0];
      const client = await ensureDaemon(resolvePaths(), identity, process.env, toStderr);
      const res = await client.request({ op: "peers" });
      client.close();
      if (!res.ok) process.exit(output(res));
      const peers = res.peers.filter(
        (p) => typeof cwdFilter !== "string" || cwdFilter === "" || p.cwd.includes(cwdFilter),
      );
      process.exit(output({ ...res, peers }));
      return;
    }
    case "notify": {
      const text = requireArg(
        str(opts, "text"),
        "text",
        "ccmsg notify [--self | --sid <sid>] --text <text>",
      );
      const sid = str(opts, "sid");
      await runNotify(identity, { op: "notify", ...(sid ? { sid } : {}), text });
      return;
    }
    case "status": {
      await runStatus();
      return;
    }
    case "origins": {
      runOrigins(args);
      return;
    }
    default: {
      process.stderr.write(`ccmsg: unknown command '${cmd}'\n\n`);
      printHelp();
      process.exitCode = 1;
      return;
    }
  }
}

/** `ccmsg origins <list|add|remove> [origin]` — manage the persisted extra
 * allowed Origins file (<configDir>/allowed-origins.json) that the daemon's
 * Origin check consults on misses (origins-file.ts). Pure file manipulation,
 * no daemon round-trip: the daemon re-reads the file on its next failing
 * Origin lookup, so an add here is live from the next request. Origins are
 * scheme://host[:port] with no path/trailing slash (the exact string a
 * browser sends in the Origin header). */
function runOrigins(args: string[]): void {
  const usage =
    "ccmsg origins list | ccmsg origins add <origin> | ccmsg origins remove <origin>\n" +
    '  <origin> は scheme://host[:port] 形式 (例: "https://ccmsg.example.com")';
  const paths = resolvePaths(process.env);
  // The daemon migrates on startup, but `ccmsg origins` is pure file
  // manipulation that runs with no daemon in sight — migrate here too so an
  // add never lands in a fresh configDir while the legacy file still holds the
  // origins the user added earlier.
  migrateLegacyConfigFiles(paths, {
    info: (m) => process.stderr.write(`ccmsg: ${m}\n`),
    warn: (m) => process.stderr.write(`ccmsg: ${m}\n`),
  });
  const file = paths.allowedOrigins;
  // A file that is missing reads as no origins. One that does not read is
  // refused rather than taken as empty: `add` / `remove` would overwrite it
  // with what was read, dropping every origin it held.
  const load = (): readonly string[] => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return [];
      throw e;
    }
    const origins = parseWith(AllowedOriginsTextSchema, text);
    if (!origins.ok) {
      throw new Error(
        `${file} is not a JSON array of origins (${origins.failure.summary}); fix or delete it`,
      );
    }
    return origins.value;
  };
  const save = (origins: readonly string[]): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(origins, null, 2)}\n`);
  };
  const sub = args[0];
  switch (sub) {
    case "list":
    case undefined: {
      process.stdout.write(`${JSON.stringify({ ok: true, file, origins: load() })}\n`);
      return;
    }
    case "add": {
      const origin = requireArg(args[1], "origin", usage);
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        throw new Error(`invalid origin (not a URL): ${origin}\n${usage}`);
      }
      if (parsed.origin !== origin) {
        throw new Error(
          `invalid origin: ${origin} — use the exact origin form ${parsed.origin} (no path / trailing slash)`,
        );
      }
      const loaded = load();
      const already = loaded.includes(origin);
      const origins = already ? loaded : [...loaded, origin];
      if (!already) save(origins);
      process.stdout.write(`${JSON.stringify({ ok: true, origin, already, origins })}\n`);
      return;
    }
    case "remove": {
      const origin = requireArg(args[1], "origin", usage);
      const origins = load();
      const removed = origins.includes(origin);
      if (removed) save(origins.filter((o) => o !== origin));
      process.stdout.write(`${JSON.stringify({ ok: true, origin, removed, origins: load() })}\n`);
      return;
    }
    default:
      throw new Error(`unknown origins subcommand '${sub}'\n${usage}`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`ccmsg: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

// re-export for tests / embedding
export { Client, ensureDaemon };
