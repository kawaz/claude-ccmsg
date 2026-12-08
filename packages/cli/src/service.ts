// `ccmsg service`: start the daemon when the user logs in, through a launchd
// job (macOS only, opt-in, DR-0074 §10, DR-0002 §2).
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
// starts the daemon in it. The variables that decide where the daemon's files
// are (PATH_ENV_KEYS) are the ones register wrote into the plist, so that the
// job reaches the same daemon as the shell that registered it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { errorText, PATH_ENV_KEYS, resolvePaths } from "@ccmsg/protocol";
import { Logger } from "@ccmsg/daemon/log";
import { ensureDaemon } from "./client.ts";

/** The job's launchd label: `com.github.kawaz.<repo>.<unit>`, the namespace
 * the owner's other launchd jobs use. */
export const SERVICE_LABEL = "com.github.kawaz.claude-ccmsg.daemon";

/** The second line of the PATH launcher, which `just install-launcher` also
 * tells it by. */
export const LAUNCHER_MARKER = "# ccmsg PATH launcher (just install-launcher)";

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
 * (`jq` and `bun`) and the base commands, the shell's CLAUDE_CONFIG_DIR (the
 * config dir whose plugin the launcher runs), and the shell's values of
 * PATH_ENV_KEYS. */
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
  for (const key of ["CLAUDE_CONFIG_DIR", ...PATH_ENV_KEYS]) {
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

/** The uid whose GUI domain the job goes into, or why there is none. */
function guiUid(deps: ServiceDeps): Outcome<{ uid: number }> {
  if (deps.platform === "darwin" && deps.uid !== undefined) return { ok: true, uid: deps.uid };
  return failure(
    "unsupported_platform",
    `ccmsg service starts the daemon through a launchd job, which only macOS has (this is ${deps.platform}). Start the daemon with \`ccmsg daemon start\` instead; a session's hooks start it as well`,
  );
}

async function isLoaded(deps: ServiceDeps, uid: number): Promise<boolean> {
  return (await deps.launchctl.run(["print", `gui/${String(uid)}/${deps.label}`])).code === 0;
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

/** `ccmsg service register [--force]`: write the job's plist and load it.
 * A plist already there that differs from what this shell would write is
 * kept, and the difference reported, unless `force`: the shell that
 * registered it may have had other values of the variables that decide
 * where the daemon's files are. Loading it runs the job once now
 * (`RunAtLoad`), which leaves a daemon of this login that is running as it
 * is. */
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
  const loaded = await isLoaded(deps, uid);
  if (changed) {
    if (loaded) await deps.launchctl.run(["bootout", `gui/${String(uid)}/${deps.label}`]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(job.spec.logPath), { recursive: true });
    const tmp = `${file}.${String(process.pid)}.tmp`;
    fs.writeFileSync(tmp, wanted);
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

/** `ccmsg service unregister`: unload the job and remove its plist. */
export async function unregisterService(
  deps: ServiceDeps,
): Promise<Outcome<{ unregistered: boolean; label: string; path: string }>> {
  const gui = guiUid(deps);
  if (!gui.ok) return gui;
  const { uid } = gui;
  const file = plistPathOf(deps.home, deps.label);
  const loaded = await isLoaded(deps, uid);
  if (loaded) {
    const out = await deps.launchctl.run(["bootout", `gui/${String(uid)}/${deps.label}`]);
    if (out.code !== 0) {
      return failure(
        "bootout_failed",
        `launchctl bootout gui/${String(uid)}/${deps.label} exited ${String(out.code)}: ${out.output}`,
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

/** `ccmsg service status`: whether the plist is there (`registered`) and
 * whether launchd holds the job (`loaded`). */
export async function serviceStatus(
  deps: ServiceDeps,
): Promise<Outcome<{ registered: boolean; loaded: boolean; label: string; path: string }>> {
  const gui = guiUid(deps);
  if (!gui.ok) return gui;
  const file = plistPathOf(deps.home, deps.label);
  return {
    ok: true,
    registered: fs.existsSync(file),
    loaded: await isLoaded(deps, gui.uid),
    label: deps.label,
    path: file,
  };
}

// --- the job ----------------------------------------------------------------

/** The arguments that make `shell` print its environment between two marks,
 * as a login and interactive shell: each entry ends with a NUL (`env -0`), so
 * a value with a line break stays one entry, and the marks (`mark`, made new
 * for each run) tell it from what the shell's startup files print around it. */
export function loginShellArgs(shell: string, mark: string): string[] {
  return [
    shell,
    "-lic",
    'printf "\\0%s\\0" "$1"; /usr/bin/env -0; printf "\\0%s-end\\0" "$1"',
    "ccmsg-service",
    mark,
  ];
}

/** The environment in what loginShellArgs printed, or undefined when the
 * marks are not both there (the shell did not get to the command, or ended
 * in the middle of it). */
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
 * rationale: `zsh -lic` was measured at 1.12 s and 1.02 s on the owner's
 * machine (2026-12-08); 10 s leaves room for a slower machine or a cold disk
 * at login, and past it the daemon starts with launchd's environment rather
 * than not at all. */
export const LOGIN_SHELL_TIMEOUT_MS = 10_000;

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

/** Run `args` (loginShellArgs) with standard input from /dev/null and read
 * the environment it prints, within `timeoutMs`. */
export async function readLoginShellEnv(
  args: readonly string[],
  mark: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<Outcome<{ env: Record<string, string> }>> {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn([...args], {
      env: { ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch (e) {
    return failure(
      "shell_failed",
      `the login shell ${args[0] ?? ""} did not start: ${errorText(e)}`,
    );
  }
  const timer = Promise.withResolvers<"timeout">();
  const timeout = setTimeout(() => timer.resolve("timeout"), timeoutMs);
  const read = Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const settled = await Promise.race([read, timer.promise]);
  clearTimeout(timeout);
  if (settled === "timeout") {
    proc.kill("SIGKILL");
    return failure(
      "shell_timeout",
      `the login shell ${args[0] ?? ""} did not print its environment within ${String(timeoutMs / 1000)} s`,
    );
  }
  const [output, code] = settled;
  const shellEnv = envFromShellOutput(output, mark);
  if (shellEnv === undefined) {
    return failure(
      "shell_failed",
      `the login shell ${args[0] ?? ""} exited ${String(code)} without printing its environment`,
    );
  }
  return { ok: true, env: shellEnv };
}

/** The environment the job starts the daemon in: launchd's (`own`, with
 * what the plist sets), the login shell's over it, and PATH_ENV_KEYS as the
 * plist has them (absent where it has none). */
export function jobEnvironment(
  own: Readonly<Record<string, string | undefined>>,
  shell: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...own, ...shell })) {
    if (value !== undefined) merged[key] = value;
  }
  const fixed = new Set<string>(PATH_ENV_KEYS);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!fixed.has(key)) out[key] = value;
  }
  for (const key of PATH_ENV_KEYS) {
    const value = own[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** `ccmsg service run`, what the job runs: read the login shell's
 * environment, then make sure a daemon of this login runs (ensureDaemon:
 * started when none runs, and a daemon of an earlier login or an older build
 * replaced). What the environment came from is written to daemon.log. */
export async function runServiceJob(): Promise<Outcome<{ pid: number; login_shell: boolean }>> {
  const own = process.env;
  const shell = loginShellOf(own);
  const mark = `ccmsg-env-${crypto.randomUUID()}`;
  const read: Outcome<{ env: Record<string, string> }> =
    shell === undefined
      ? failure("shell_failed", "no login shell: neither SHELL nor the password database names one")
      : await readLoginShellEnv(loginShellArgs(shell, mark), mark, own, LOGIN_SHELL_TIMEOUT_MS);
  const env = jobEnvironment(own, read.ok ? read.env : undefined);
  const paths = resolvePaths(env);
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const log = new Logger(paths.log);
  if (read.ok)
    log.info(`service run: the daemon's environment is the login shell ${shell ?? ""}'s`);
  else log.warn(`service run: ${read.error.msg}; the daemon starts with launchd's environment`);
  log.close();
  const client = await ensureDaemon(paths, { role: "user" }, env);
  const pong = await client.request({ op: "ping" });
  client.close();
  if (!pong.ok) return failure(pong.error.code, pong.error.msg);
  return { ok: true, pid: pong.pid, login_shell: read.ok };
}
