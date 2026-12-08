// `ccmsg service`: start the daemon when the user logs in, through a launchd
// job (macOS only, opt-in, DR-0074 §10, DR-0002 §2). The commands follow the
// owner's daemon / service CLI standard (reference cli-design/daemon-subcommands)
// with the differences DR-0074 §10 lists: the job is run once at login rather
// than a supervisor kept alive, so there is no `service start` / `stop` /
// `log`, and `run` is what the job runs.
//
// `register` writes `~/Library/LaunchAgents/<label>.plist` and loads it into
// the user's GUI domain (`launchctl bootstrap gui/<uid>`), where launchd loads
// it again at every login. The job runs once at load (`RunAtLoad`) and is
// not kept alive (no `KeepAlive`): it makes sure a daemon of the login it
// runs in is running and ends. A daemon that stops is started again by the
// next client, and a client of a newer build replaces an older daemon
// (DR-0002 §4), so launchd never starts a daemon of a build of its own.
//
// What the job runs is `ccmsg service run` through the PATH launcher
// (packages/cli/path-launcher.sh), whose path does not move when the plugin
// is updated. A launchd job gets none of the environment a shell sets up, so
// `service run` reads it from the user's login shell (`$SHELL -lic`) once and
// starts the daemon in it. The values register wrote into the plist
// (FIXED_ENV_KEYS: CLAUDE_CONFIG_DIR and the variables that decide where the
// daemon's files are) win over the login shell's, in the job and in the daemon
// it starts, so that the job reaches the same daemon as the shell that
// registered it. Reading the environment needs a shell of the sh family that
// takes `-lic` and positional parameters; with another, the daemon starts in
// launchd's environment, and service.log says so.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  compareVersions,
  errorText,
  PATH_ENV_KEYS,
  resolvePaths,
  sameLogin,
  VERSION,
} from "@ccmsg/protocol";
import { ownLogin } from "@ccmsg/daemon/login-identity";
import { connectIfRunning, ensureDaemon, helloRequest } from "./client.ts";

/** The job's launchd label: `com.github.kawaz.<repo>.<unit>`, the namespace
 * the owner's other launchd jobs use. */
export const SERVICE_LABEL = "com.github.kawaz.claude-ccmsg.daemon";

/** The second line of the PATH launcher, which `just install-launcher` also
 * tells it by. */
export const LAUNCHER_MARKER = "# ccmsg PATH launcher (just install-launcher)";

/** The variables register writes into the plist with the registering
 * shell's values, which win over the login shell's: the config dir whose
 * plugin the launcher runs, and where the daemon's files are. */
export const FIXED_ENV_KEYS: readonly string[] = ["CLAUDE_CONFIG_DIR", ...PATH_ENV_KEYS];

/** The directories every macOS has its base commands in: the launcher's
 * `/bin/sh` and `bash`, and `launchctl`. */
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** What a launchd job is made of here. */
export interface LaunchAgentSpec {
  readonly label: string;
  readonly programArguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  /** Where launchd writes the job's standard output and error. */
  readonly logPath: string;
}

function xmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** The plist of the job: one key or value per line, the environment in key
 * order, so that two plists of the same job are the same text. */
export function launchAgentPlist(spec: LaunchAgentSpec): string {
  const s = (text: string): string => `<string>${xmlText(text)}</string>`;
  const env = Object.keys(spec.environment)
    .toSorted()
    .map((key) => `    <key>${xmlText(key)}</key>${s(spec.environment[key] ?? "")}`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key>${s(spec.label)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...spec.programArguments.map((arg) => `    ${s(arg)}`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...env,
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>AbandonProcessGroup</key><true/>",
    "  <key>ProcessType</key><string>Interactive</string>",
    `  <key>StandardOutPath</key>${s(spec.logPath)}`,
    `  <key>StandardErrorPath</key>${s(spec.logPath)}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Where register writes the job's plist for `label`. */
export function plistPathOf(home: string, label: string): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** Whether `file` is the PATH launcher. */
export function isLauncher(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").split("\n")[1] === LAUNCHER_MARKER;
  } catch {
    return false;
  }
}

/** The first `ccmsg` on `pathValue` that is the PATH launcher, as found
 * there (a symlink is kept: it is the path that stays). */
export function findLauncher(pathValue: string): string | undefined {
  for (const dir of pathValue.split(":")) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, "ccmsg");
    if (isLauncher(file)) return file;
  }
  return undefined;
}

export type Outcome<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly error: { readonly code: string; readonly msg: string } };

function failure(code: string, msg: string): Outcome<never> {
  return { ok: false, error: { code, msg } };
}

/** The job register writes for a shell whose environment is `env`: the PATH
 * launcher found on its PATH, a PATH that reaches what the launcher runs
 * (`jq` and `bun`) and the base commands, and the shell's values of
 * FIXED_ENV_KEYS (none written for a variable the shell has no value of, so
 * that "none" is kept too). */
export function jobSpecOf(
  env: Readonly<Record<string, string | undefined>>,
  label: string,
  which: (command: string, pathValue: string) => string | null,
): Outcome<{ spec: LaunchAgentSpec }> {
  const pathValue = env.PATH ?? "";
  const launcher = findLauncher(pathValue);
  if (launcher === undefined) {
    return failure(
      "launcher_not_found",
      "no ccmsg PATH launcher on PATH: the job starts ccmsg through it, as the plugin's own bin/ccmsg moves with every plugin update. Install it from a checkout of this repository with `just install-launcher`, then run `ccmsg service register` again",
    );
  }
  const dirs: string[] = [];
  for (const command of ["jq", "bun"]) {
    const found = which(command, pathValue);
    if (found === null) {
      return failure(
        "command_not_found",
        `${command} is not on PATH: the PATH launcher runs it. Install ${command}, then run \`ccmsg service register\` again`,
      );
    }
    dirs.push(path.dirname(found));
  }
  const environment: Record<string, string> = {
    PATH: [...new Set([...dirs, ...SYSTEM_PATH])].join(":"),
  };
  for (const key of FIXED_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== "") environment[key] = value;
  }
  return {
    ok: true,
    spec: {
      label,
      programArguments: [launcher, "service", "run"],
      environment,
      logPath: path.join(resolvePaths(env).stateDir, "service.log"),
    },
  };
}

/** One run of `launchctl`. */
export interface LaunchctlRun {
  readonly code: number;
  readonly output: string;
}

/** The launchctl calls register, unregister and status make. */
export interface Launchctl {
  run(args: readonly string[]): Promise<LaunchctlRun>;
}

export const systemLaunchctl: Launchctl = {
  async run(args) {
    const proc = Bun.spawn(["/bin/launchctl", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, output: `${stdout}${stderr}`.trim() };
  },
};

/** What register, unregister and status work on. */
export interface ServiceDeps {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly label: string;
  readonly launchctl: Launchctl;
  readonly which: (command: string, pathValue: string) => string | null;
}

export function systemServiceDeps(): ServiceDeps {
  return {
    platform: process.platform,
    uid: process.getuid?.(),
    home: os.homedir(),
    env: process.env,
    label: SERVICE_LABEL,
    launchctl: systemLaunchctl,
    which: (command, pathValue) => Bun.which(command, { PATH: pathValue }),
  };
}

function unsupportedPlatform(platform: NodeJS.Platform): Outcome<never> {
  return failure(
    "unsupported_platform",
    `ccmsg service starts the daemon through a launchd job, which only macOS has (this is ${platform}). Start the daemon with \`ccmsg daemon start\` instead; a session's hooks start it as well`,
  );
}

/** The uid whose GUI domain the job goes into, or why there is none. */
function guiUid(deps: ServiceDeps): Outcome<{ uid: number }> {
  if (deps.platform === "darwin" && deps.uid !== undefined) return { ok: true, uid: deps.uid };
  return unsupportedPlatform(deps.platform);
}

/** What launchd says of the job (`launchctl print gui/<uid>/<label>`), in
 * the shape of the service standard's `service` field. `loaded` is whether
 * launchd holds the job; `running`, `pid` and `last_exit` are read from the
 * top-level `state`, `pid` and `last exit code` lines and left out when the
 * output has no such line or it does not read (`last exit code =
 * (never exited)`). */
export interface JobState {
  readonly loaded: boolean;
  readonly running?: boolean;
  readonly pid?: number;
  readonly last_exit?: number;
}

/** Read `launchctl print gui/<uid>/<label>` (exit code `code`, output
 * `output`) as JobState. */
export function readJobState(code: number, output: string): JobState {
  if (code !== 0) return { loaded: false, running: false };
  const field = (name: string): string | undefined => {
    for (const line of output.split("\n")) {
      const prefix = `\t${name} = `;
      if (line.startsWith(prefix)) return line.slice(prefix.length);
    }
    return undefined;
  };
  const state = field("state");
  const pid = field("pid");
  const exit = /^(\d+)/u.exec(field("last exit code") ?? "")?.[1];
  return {
    loaded: true,
    ...(state === "running" || state === "not running" ? { running: state === "running" } : {}),
    ...(pid !== undefined && /^\d+$/u.test(pid) ? { pid: Number(pid) } : {}),
    ...(exit !== undefined ? { last_exit: Number(exit) } : {}),
  };
}

async function jobState(deps: ServiceDeps, uid: number): Promise<JobState> {
  const out = await deps.launchctl.run(["print", `gui/${String(uid)}/${deps.label}`]);
  return readJobState(out.code, out.output);
}

/** The lines of `a` that `b` does not have, and those of `b` that `a` does
 * not have. */
function lineDiff(a: string, b: string): { removed: string[]; added: string[] } {
  const aLines = a.split("\n").map((line) => line.trim());
  const bLines = b.split("\n").map((line) => line.trim());
  return {
    removed: aLines.filter((line) => !bLines.includes(line)),
    added: bLines.filter((line) => !aLines.includes(line)),
  };
}

function bootoutFailed(
  uid: number,
  label: string,
  out: LaunchctlRun,
  then: string,
): Outcome<never> {
  return failure(
    "bootout_failed",
    `launchctl bootout gui/${String(uid)}/${label} exited ${String(out.code)}: ${out.output}. ${then}`,
  );
}

/** `ccmsg service register [--force]`: write the job's plist and load it.
 * A plist already there that differs from what this shell would write is
 * kept, and the difference reported, unless `force`: the shell that
 * registered it may have had other values of the variables that decide
 * where the daemon's files are. A loaded job that cannot be unloaded is not
 * replaced. Loading it runs the job once now (`RunAtLoad`), which leaves a
 * daemon of this login and of this build or a newer one as it is. */
export async function registerService(
  deps: ServiceDeps,
  force: boolean,
): Promise<Outcome<{ registered: true; changed: boolean; label: string; path: string }>> {
  const gui = guiUid(deps);
  if (!gui.ok) return gui;
  const { uid } = gui;
  const job = jobSpecOf(deps.env, deps.label, deps.which);
  if (!job.ok) return job;
  const file = plistPathOf(deps.home, deps.label);
  const wanted = launchAgentPlist(job.spec);
  let existing: string | undefined;
  try {
    existing = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
    existing = undefined;
  }
  const changed = existing !== wanted;
  if (existing !== undefined && changed && !force) {
    const diff = lineDiff(existing, wanted);
    return failure(
      "registered_differently",
      `${file} differs from what this shell would register (registered: ${diff.removed.join(" ")}; this shell: ${diff.added.join(" ")}). Run \`ccmsg service register --force\` to replace it`,
    );
  }
  const loaded = (await jobState(deps, uid)).loaded;
  if (changed) {
    if (loaded) {
      const out = await deps.launchctl.run(["bootout", `gui/${String(uid)}/${deps.label}`]);
      if (out.code !== 0) {
        return bootoutFailed(
          uid,
          deps.label,
          out,
          `The registered plist is left as it was. Unload the job with that command by hand, then run \`ccmsg service register --force\` again`,
        );
      }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(job.spec.logPath), { recursive: true });
    const tmp = `${file}.${String(process.pid)}.tmp`;
    fs.writeFileSync(tmp, wanted, { mode: 0o644 });
    fs.chmodSync(tmp, 0o644);
    fs.renameSync(tmp, file);
  }
  if (changed || !loaded) {
    const boot = await deps.launchctl.run(["bootstrap", `gui/${String(uid)}`, file]);
    if (boot.code !== 0) {
      return failure(
        "bootstrap_failed",
        `launchctl bootstrap gui/${String(uid)} ${file} exited ${String(boot.code)}: ${boot.output}. The plist stays at ${file}, and launchd loads it at the next login`,
      );
    }
  }
  return { ok: true, registered: true, changed, label: deps.label, path: file };
}

/** `ccmsg service unregister`: unload the job and remove its plist. A job
 * that cannot be unloaded keeps its plist. */
export async function unregisterService(
  deps: ServiceDeps,
): Promise<Outcome<{ unregistered: boolean; label: string; path: string }>> {
  const gui = guiUid(deps);
  if (!gui.ok) return gui;
  const { uid } = gui;
  const file = plistPathOf(deps.home, deps.label);
  const loaded = (await jobState(deps, uid)).loaded;
  if (loaded) {
    const out = await deps.launchctl.run(["bootout", `gui/${String(uid)}/${deps.label}`]);
    if (out.code !== 0) {
      return bootoutFailed(
        uid,
        deps.label,
        out,
        `The plist stays at ${file}. Unload the job with that command by hand, then run \`ccmsg service unregister\` again`,
      );
    }
  }
  let removed = false;
  try {
    fs.unlinkSync(file);
    removed = true;
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  return { ok: true, unregistered: loaded || removed, label: deps.label, path: file };
}

/** `ccmsg service status`: whether the plist is there (`registered`), and
 * what launchd says of the job (`service`, JobState). */
export async function serviceStatus(
  deps: ServiceDeps,
): Promise<Outcome<{ registered: boolean; label: string; path: string; service: JobState }>> {
  const gui = guiUid(deps);
  if (!gui.ok) return gui;
  const file = plistPathOf(deps.home, deps.label);
  return {
    ok: true,
    registered: fs.existsSync(file),
    label: deps.label,
    path: file,
    service: await jobState(deps, gui.uid),
  };
}

// --- the job ----------------------------------------------------------------

/** The arguments that make `shell` print its environment between two marks,
 * as a login and interactive shell: each entry ends with a NUL (`env -0`), so
 * a value with a line break stays one entry, and the marks (`mark`, made new
 * for each run) tell it from what the shell's startup files print around it.
 * The mark is the first positional parameter (`$1`), which a shell of the sh
 * family takes after the command and `$0`. */
export function loginShellArgs(shell: string, mark: string): string[] {
  return [
    shell,
    "-lic",
    'printf "\\0%s\\0" "$1"; /usr/bin/env -0; printf "\\0%s-end\\0" "$1"',
    "ccmsg-service",
    mark,
  ];
}

/** The environment in what loginShellArgs printed, or undefined while the
 * marks are not both there (the shell has not got to the end of the command,
 * or ended before it). */
export function envFromShellOutput(
  output: string,
  mark: string,
): Record<string, string> | undefined {
  const open = `\0${mark}\0`;
  const close = `\0${mark}-end\0`;
  const start = output.indexOf(open);
  if (start < 0) return undefined;
  const end = output.indexOf(close, start + open.length);
  if (end < 0) return undefined;
  const env: Record<string, string> = {};
  for (const entry of output.slice(start + open.length, end).split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** How long the login shell may take to print its environment. Design
 * rationale: `zsh -lic` was measured at 0.7〜1.12 s on the owner's machine
 * (2026-12-08); 10 s leaves room for a slower machine or a cold disk at
 * login, and past it the daemon starts with launchd's environment rather than
 * not at all. */
export const LOGIN_SHELL_TIMEOUT_MS = 10_000;

/** How long the shell may take to exit once it has printed its environment.
 * Design rationale: what is left to it then is its logout files
 * (`.zlogout`); `zsh -lic` was measured to exit within 1 ms of the end mark
 * (2026-12-08, 3 runs). A shell still running past the bound (a logout file
 * that waits) is not waited for: the environment it printed is taken. */
export const LOGIN_SHELL_EXIT_WAIT_MS = 1_000;

/** The user's login shell: `SHELL`, which launchd sets, or the password
 * database's. */
export function loginShellOf(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const shell = env.SHELL;
  if (shell !== undefined && path.isAbsolute(shell)) return shell;
  try {
    const fromDb = os.userInfo().shell;
    return fromDb !== null && path.isAbsolute(fromDb) ? fromDb : undefined;
  } catch {
    return undefined;
  }
}

/** A promise that resolves to `value` after `ms`, and how to stop it. */
function after<T>(ms: number, value: T): { promise: Promise<T>; cancel: () => void } {
  const timer = Promise.withResolvers<T>();
  const handle = setTimeout(() => timer.resolve(value), ms);
  return { promise: timer.promise, cancel: () => clearTimeout(handle) };
}

/** End the process group `pgid` (a shell started on its own, and what its
 * startup files started that stayed in it). */
function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // the group is gone already
  }
}

/** Run `args` (loginShellArgs) in a process group of its own, with standard
 * input from /dev/null, and read the environment it prints: taken once the
 * end mark is read, without waiting for the output to close (a process the
 * startup files started may hold it open). The shell is then given
 * `limits.exitWaitMs` to exit: one that exits other than with 0 fails, one
 * still running is let be and what it printed taken. A shell that has not
 * printed the end mark within `limits.timeoutMs` is ended with its group. */
export async function readLoginShellEnv(
  args: readonly string[],
  mark: string,
  env: Readonly<Record<string, string | undefined>>,
  limits: { readonly timeoutMs: number; readonly exitWaitMs: number },
): Promise<Outcome<{ env: Record<string, string> }>> {
  const shell = args[0] ?? "";
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn([...args], {
      env: { ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    });
  } catch (e) {
    return failure("shell_failed", `the login shell ${shell} did not start: ${errorText(e)}`);
  }
  const deadline = after(limits.timeoutMs, "timeout" as const);
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let read: Record<string, string> | undefined;
  for (;;) {
    const next = await Promise.race([reader.read(), deadline.promise]);
    if (next === "timeout") {
      killGroup(proc.pid);
      return failure(
        "shell_timeout",
        `the login shell ${shell} did not print its environment within ${String(limits.timeoutMs / 1000)} s`,
      );
    }
    if (next.done) break;
    output += decoder.decode(next.value, { stream: true });
    read = envFromShellOutput(output, mark);
    if (read !== undefined) break;
  }
  deadline.cancel();
  // What comes after the end mark (a logout file's output) is read and
  // dropped, so that the shell never blocks on a full pipe.
  void (async () => {
    for (;;) {
      const rest = await reader.read().catch(() => ({ done: true }));
      if (rest.done) return;
    }
  })();
  const exitWait = after(limits.exitWaitMs, "running" as const);
  const exit = await Promise.race([proc.exited, exitWait.promise]);
  exitWait.cancel();
  if (read === undefined) {
    return failure(
      "shell_failed",
      `the login shell ${shell} ended (${exit === "running" ? "its output closed" : `exit ${String(exit)}`}) without printing its environment`,
    );
  }
  if (exit !== "running" && exit !== 0) {
    return failure(
      "shell_failed",
      `the login shell ${shell} printed its environment but exited ${String(exit)}`,
    );
  }
  return { ok: true, env: read };
}

/** The environment the job starts the daemon in: launchd's (`own`, with
 * what the plist sets), the login shell's over it, and FIXED_ENV_KEYS as the
 * plist has them (absent where it has none), over both. */
export function jobEnvironment(
  own: Readonly<Record<string, string | undefined>>,
  shell: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const fixed = new Set(FIXED_ENV_KEYS);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...own, ...shell })) {
    if (value !== undefined && !fixed.has(key)) out[key] = value;
  }
  for (const key of FIXED_ENV_KEYS) {
    const value = own[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** What `ccmsg service run` works with. */
export interface JobDeps {
  readonly platform: NodeJS.Platform;
  /** The job's own environment: launchd's, with what the plist sets. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly limits: { readonly timeoutMs: number; readonly exitWaitMs: number };
  /** Write one line of the job's record. The job's standard output and error
   * go to service.log (the plist's), never to daemon.log, whose writer is
   * the daemon. */
  log(level: "info" | "warn", msg: string): void;
}

export function systemJobDeps(): JobDeps {
  return {
    platform: process.platform,
    env: process.env,
    limits: { timeoutMs: LOGIN_SHELL_TIMEOUT_MS, exitWaitMs: LOGIN_SHELL_EXIT_WAIT_MS },
    log: (level, msg) => {
      process.stderr.write(`${new Date().toISOString()} [${level}] service run: ${msg}\n`);
    },
  };
}

/** Whether the daemon at `paths` runs in this process's login and is of this
 * build or a newer one: then there is nothing for the job to do (no login to
 * replace, no build to upgrade). A daemon and a process that say no login
 * (an OS other than macOS) are taken as of the same login. */
async function daemonIsCurrent(
  paths: ReturnType<typeof resolvePaths>,
): Promise<number | undefined> {
  const client = await connectIfRunning(paths);
  if (client === null) return undefined;
  try {
    const hello = await client.request(helloRequest({ role: "user" }));
    if (!hello.ok || compareVersions(VERSION, hello.version) > 0) return undefined;
    const own = ownLogin();
    const theirs = hello.login;
    const same =
      own === undefined || theirs === undefined
        ? own === undefined && theirs === undefined
        : sameLogin(own, theirs);
    if (!same) return undefined;
    const pong = await client.request({ op: "ping" });
    return pong.ok ? pong.pid : undefined;
  } finally {
    client.close();
  }
}

/** `ccmsg service run`, what the job runs: when a daemon of this login and
 * of this build or a newer one runs, nothing. Otherwise read the login
 * shell's environment and make sure a daemon of this login runs in it
 * (ensureDaemon: started when none runs, and a daemon of an earlier login or
 * an older build replaced). What the environment came from is written to
 * the job's record (service.log). */
export async function runServiceJob(
  deps: JobDeps,
): Promise<Outcome<{ pid: number; started: boolean; login_shell: boolean }>> {
  if (deps.platform !== "darwin") return unsupportedPlatform(deps.platform);
  const own = deps.env;
  const paths = resolvePaths(own);
  const current = await daemonIsCurrent(paths);
  if (current !== undefined) {
    deps.log(
      "info",
      `the daemon (pid ${String(current)}) runs in this login already; nothing to do`,
    );
    return { ok: true, pid: current, started: false, login_shell: false };
  }
  const shell = loginShellOf(own);
  const mark = `ccmsg-env-${crypto.randomUUID()}`;
  const read: Outcome<{ env: Record<string, string> }> =
    shell === undefined
      ? failure("shell_failed", "no login shell: neither SHELL nor the password database names one")
      : await readLoginShellEnv(loginShellArgs(shell, mark), mark, own, deps.limits);
  if (read.ok) deps.log("info", `the daemon's environment is the login shell ${shell ?? ""}'s`);
  else deps.log("warn", `${read.error.msg}; the daemon starts with launchd's environment`);
  const env = jobEnvironment(own, read.ok ? read.env : undefined);
  const client = await ensureDaemon(paths, { role: "user" }, env);
  const pong = await client.request({ op: "ping" });
  client.close();
  if (!pong.ok) return failure(pong.error.code, pong.error.msg);
  deps.log("info", `the daemon (pid ${String(pong.pid)}) runs`);
  return { ok: true, pid: pong.pid, started: true, login_shell: read.ok };
}
