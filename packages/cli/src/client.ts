// UDS client + ensure-daemon (DR-0002 §2/§4/§5).
//
// ensure-daemon path: connect -> (fail) spawn -> backoff-retry connect -> hello.
// If the running daemon's version is OLDER than ours, shut it down and re-spawn
// the current one (client-driven upgrade, DR-0002 §4, newer-wins policy per
// docs/issue/archive/2026-07-10-daemon-version-flapping-on-gradual-rollout.md:
// a same-or-newer daemon is left alone so old and new clients don't fight over
// which version should run during a gradual plugin rollout). A daemon left in
// an earlier macOS login is replaced the same way by a client of the login
// the user is logged in at now (DR-0074 §10).
import * as fs from "node:fs";
import type { Socket } from "bun";
import {
  compareVersions,
  ErrorCode,
  PROTOCOL_VERSION,
  readDaemonFrame,
  sameLogin,
  VERSION,
  type DaemonFrame,
  type Identity,
  type LoginIdentity,
  type Paths,
  type ReplyOf,
  type RequestInput,
} from "@ccmsg/protocol";
import {
  SESSION_ENV_CLEAN,
  SESSION_ENV_KEEP,
  withoutEnvPatterns,
} from "@ccmsg/daemon/env-patterns";
import { userTempDir, withTmpdir } from "@ccmsg/daemon/user-temp-dir";
import { type GuiAsidRead, ownLogin, readUsersGuiAsid } from "@ccmsg/daemon/login-identity";

type ReplyFrame = Extract<DaemonFrame, { kind: "reply" }>;

/** A line the daemon wrote that is not the reply to a request of this client
 * (a subscribed connection's pushes and delivered events): the line as it
 * came, and what it reads as. */
export interface StreamLine {
  readonly line: string;
  readonly frame: DaemonFrame;
}

export class Client {
  private socket: Socket | undefined;
  private decoder = new TextDecoder();
  private buf = "";
  private lines: StreamLine[] = [];
  private waiters: Array<(line: StreamLine | null) => void> = [];
  private ended = false;
  /** request_ids only have to be unique among this connection's in-flight
   * requests, so a counter is enough. */
  private nextRequestId = 0;
  /** In-flight `request` calls, keyed by the request_id each is waiting for. */
  private pendingReplies = new Map<string, (frame: ReplyFrame | null) => void>();
  /** Lines written but not yet taken by the socket, oldest first; the head
   * may be a line's remainder. Bun's `write` takes what the socket has room
   * for and keeps nothing, so a request bigger than that (a long message
   * body) is finished on `drain`, in order. One entry per line, so adding a
   * line never copies the ones before it. */
  private unsent: Uint8Array[] = [];
  /** `close` was asked for while bytes were still unsent: end once they go. */
  private closing = false;

  static async connect(sockPath: string): Promise<Client> {
    const client = new Client();
    const socket = await Bun.connect({
      unix: sockPath,
      socket: {
        data(_s, chunk) {
          client.onData(chunk);
        },
        drain() {
          client.flush();
        },
        close() {
          client.onClose();
        },
        error() {
          client.onClose();
        },
      },
    });
    client.socket = socket;
    return client;
  }

  /** Each line is read once, by the wire's frame schema: a reply goes to the
   * request waiting for it, anything else joins the readable stream. */
  private onData(chunk: Uint8Array): void {
    this.buf += this.decoder.decode(chunk, { stream: true });
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      const frame = readDaemonFrame(line);
      if (frame.kind === "reply" && this.settle(frame)) continue;
      this.lines.push({ line, frame });
    }
    this.drain();
  }

  /** Hand a reply to the request it answers; false when no request waits.
   *
   * A reply with no `request_id` is handed to the oldest in-flight request:
   * that is the refusal of a line whose frame the daemon could not read (it
   * names none), or a daemon older than the correlation envelope, and
   * completing a hello against one is how `ensureDaemon` discovers the
   * version it has to replace. */
  private settle(frame: ReplyFrame): boolean {
    const key = frame.requestId ?? this.pendingReplies.keys().next().value;
    if (key === undefined) return false;
    const resolve = this.pendingReplies.get(key);
    if (resolve === undefined) return false;
    this.pendingReplies.delete(key);
    resolve(frame);
    return true;
  }

  /** Hand buffered lines to whoever is waiting, oldest first. */
  private drain(): void {
    for (;;) {
      if (this.waiters.length === 0 || this.lines.length === 0) return;
      const waiter = this.waiters.shift();
      const line = this.lines.shift();
      if (waiter !== undefined && line !== undefined) waiter(line);
    }
  }

  private onClose(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
    for (const resolve of this.pendingReplies.values()) resolve(null);
    this.pendingReplies.clear();
  }

  /** The next line that is not a reply to this client's requests, or null
   * once the connection has closed. */
  readLine(): Promise<StreamLine | null> {
    const buffered = this.lines.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (this.ended) return Promise.resolve(null);
    return new Promise((res) => this.waiters.push(res));
  }

  private writeLine(line: string): void {
    // Behind lines still waiting, so lines never interleave.
    this.unsent.push(new TextEncoder().encode(`${line}\n`));
    this.flush();
  }

  /** Hand the socket as much of the unsent lines as it takes now; the rest
   * waits for the next `drain`. A socket that takes nothing more because it
   * is closed (`write` answers -1) settles everyone waiting at once: no close
   * event may follow to do it. */
  private flush(): void {
    const socket = this.socket;
    if (socket === undefined) return;
    for (let head = this.unsent[0]; head !== undefined; head = this.unsent[0]) {
      let taken: number;
      try {
        taken = socket.write(head);
      } catch {
        taken = -1;
      }
      if (taken < 0) {
        this.unsent = [];
        this.onClose();
        return;
      }
      if (taken < head.length) {
        this.unsent[0] = head.subarray(taken);
        break;
      }
      this.unsent.shift();
    }
    if (this.closing && this.unsent.length === 0) this.end();
  }

  /** Send one request and wait for the reply carrying its `request_id`, read
   * as the answer to the request's op: its success reply or an error. The
   * daemon answers a connection's requests concurrently, so replies may come
   * back in any order and several requests may be outstanding at once;
   * anything that is not a reply (a subscribed connection's stream events)
   * stays in the readable stream for `readLine`. A reply that is not its op's
   * answer is an error thrown, like a connection that closes first. */
  async request<B extends RequestInput>(body: B): Promise<ReplyOf<B["op"]>> {
    const rid = `r${++this.nextRequestId}`;
    // A closed connection gets no close event again to settle the wait.
    if (this.ended) throw new Error("connection closed before response");
    const frame = await new Promise<ReplyFrame | null>((resolve) => {
      this.pendingReplies.set(rid, resolve);
      this.writeLine(JSON.stringify({ ...body, request_id: rid }));
    });
    if (frame === null) throw new Error("connection closed before response");
    const read = frame.reply<B["op"]>(body.op);
    if (!read.ok) {
      throw new Error(
        `the daemon's reply to ${body.op} is not its answer: ${read.failure.summary}`,
      );
    }
    return read.value;
  }

  /** End the connection once everything written has gone out. */
  close(): void {
    this.closing = true;
    if (this.unsent.length === 0) this.end();
  }

  private end(): void {
    try {
      this.socket?.end();
    } catch {
      // already closing
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

async function tryConnect(sockPath: string): Promise<Client | null> {
  try {
    return await Client.connect(sockPath);
  } catch {
    return null;
  }
}

/** Command to (re-)invoke ourselves as the daemon. Handles both source and compiled forms. */
function daemonSpawnCmd(): string[] {
  const exec = process.execPath;
  // Design rationale: `CCMSG_DAEMON_ENTRY` is a test-only seam. When running
  // `ensureDaemon` from `bun test`, `process.argv[1]` points at the test runner
  // rather than the cli entry, so the auto-detected relaunch command wouldn't
  // land on `daemon run`. Setting this env var lets the automated tests (see
  // packages/cli/test/version-mismatch.test.ts) point spawn at the daemon
  // entry file directly. Production callers always relaunch via the cli
  // entry (path detected below) and never set this. Env-var form matches the
  // existing CCMSG_* overrides; adding a parameter would leak a test-only
  // knob into `ensureDaemon`'s public signature.
  const override = process.env.CCMSG_DAEMON_ENTRY;
  if (override && override !== "") return [exec, override, "daemon", "run"];
  const script = process.argv[1];
  const execBase = exec.split("/").pop() ?? exec;
  if ((execBase === "bun" || execBase === "bun-debug") && script) {
    return [exec, script, "daemon", "run"];
  }
  // compiled self-contained binary: no script arg
  return [exec, "daemon", "run"];
}

/** Spawn the daemon with `env` as the environment it starts from. */
function spawnDaemon(env: NodeJS.ProcessEnv): Bun.Subprocess<"ignore", "ignore", "ignore"> {
  const cmd = daemonSpawnCmd();
  const proc = Bun.spawn(cmd, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    // The caller's environment without a Claude Code session's variables
    // (CLAUDE_CONFIG_DIR kept) and with the OS's per-user TMPDIR in place of
    // the caller's own (DR-0002 §2). The CLI runs in whichever session called
    // it: that session's identity (session id, messaging token, the
    // child-session marker) and its TMPDIR (`<project>/tmp.local/<sid>/`,
    // which expires with it and is out of reach of sessions confined to other
    // repos) are its own, while the daemon outlives it, keeps attachments
    // under its TMPDIR (DR-0015 §2.1) and hands its environment to every
    // launch, say command and `claude update`.
    env: withTmpdir(withoutEnvPatterns(env, SESSION_ENV_CLEAN, SESSION_ENV_KEEP), userTempDir()),
    // Without this, the child inherits the spawning process's process group
    // (verified empirically: Bun.spawn does not setpgid by default). The
    // daemon is meant to outlive whichever session happened to spawn it —
    // but a session torn down by its terminal/PTY manager (hyoui, tmux, a
    // closed terminal window) can have its whole process group signalled,
    // and the daemon would die along with it despite `unref()` (unref only
    // keeps Bun's own event loop from waiting on the child, it does nothing
    // about signal delivery or group membership). `detached: true` makes
    // the daemon its own process group leader (pgid == pid), so a group
    // signal aimed at the originating session's terminal never reaches it.
    // The daemon still exits cleanly on a real SIGTERM/SIGINT sent to it
    // directly (system shutdown, `daemon stop`) via its own handlers.
    detached: true,
  });
  proc.unref();
  return proc;
}

/** daemon.log's size now: where the lines of a daemon about to be spawned
 * begin. */
function logSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** The daemon.log lines written from byte `from` on — the whole log when it
 * has rotated since. */
function logSince(file: string, from: number): string {
  let log: Buffer;
  try {
    log = fs.readFileSync(file);
  } catch {
    return "";
  }
  return log
    .subarray(from <= log.length ? from : 0)
    .toString("utf8")
    .trimEnd();
}

// Exponential backoff schedule for reconnecting to a freshly spawned daemon.
// This is connection retry (each attempt is a real connect, not a blind sleep):
// the daemon usually answers within the first few hundred ms.
export const SPAWN_RETRY_DELAYS_MS = [25, 50, 100, 150, 250, 400, 600, 800, 1000, 1500, 2000, 3000];

/** Connect, spawning the daemon when none answers. A spawned daemon that
 * exits with a failure before it answers (a configuration that does not read,
 * an invalid CCMSG_HTTP_ALLOW) is reported with the lines it logged, since its
 * own stderr goes nowhere. One that exits cleanly lost the startup lock to
 * another daemon coming up, which the retries then reach. */
async function connectWithSpawn(paths: Paths, env: NodeJS.ProcessEnv): Promise<Client> {
  const c = await tryConnect(paths.sock);
  if (c) return c;
  const logFrom = logSize(paths.log);
  const spawned: { exitCode: number | null } = { exitCode: null };
  void spawnDaemon(env).exited.then((code) => {
    spawned.exitCode = code;
  });
  for (const delay of SPAWN_RETRY_DELAYS_MS) {
    await sleep(delay);
    const c2 = await tryConnect(paths.sock);
    if (c2) return c2;
    if (spawned.exitCode !== null && spawned.exitCode !== 0) {
      throw new Error(
        `daemon exited with code ${spawned.exitCode} while starting; ${paths.log} says:\n` +
          logSince(paths.log, logFrom),
      );
    }
  }
  throw new Error("ccmsg: daemon did not become reachable after spawn");
}

/** How long a client waits for a daemon that refused its hello as shutting
 * down to exit, from the first refusal (DR-0002 §4).
 *
 * The shutdown waits for what the daemon took before it began, one after
 * another: the launches (together, each up to LAUNCH_TIMEOUT_SECONDS_MAX,
 * its kill grace twice and the wait for its output, 51.5 s), then agy's runs
 * and aborts (the conversations together, the one taken on each up to 35 s:
 * a run's model list, init and `ps`; an abort's `ps` and wait to see the
 * process stop take 10 s), the reply being delivered (5 s) and the `ps`
 * under way (5 s) (DR-0066 §10). The bound rests on those alone, which add
 * up to under 100 s: the runs and aborts queued on one conversation, a
 * request agy does not read and the tellings of the tools' requests have no
 * bound, and the shutdown's other waits (the btws stopping, the comments,
 * the requests for permission and the trace written, a transcript read under
 * way, the HTTP listeners stopping) are not counted. A client that waits
 * longer than this is told so. */
export const DAEMON_SHUTDOWN_WAIT_MS = 120_000;

/** `ms` in whole seconds, for the lines below. */
function seconds(ms: number): string {
  return `${String(Math.round(ms / 1000))} s`;
}

/** What the client says when it starts to wait for a daemon shutting down:
 * the wait can be long, and a command that says nothing meanwhile looks
 * stuck. */
function shutdownWaitText(paths: Paths, waitMs: number): string {
  return (
    `ccmsg: the daemon is shutting down; waiting up to ${seconds(waitMs)} for it to exit ` +
    `before connecting again (see ${paths.log})`
  );
}

/** Why the client gave up on a daemon still shutting down, and what to do. */
function shutdownTooLongText(paths: Paths, waitMs: number): string {
  return (
    `ccmsg: the daemon is still shutting down after ${seconds(waitMs)}: ` +
    `it may be waiting for session launches or agy runs it took before the shutdown (see ${paths.log}). ` +
    "Run the command again once it has exited; if it does not exit, `ccmsg status` shows its pid to stop."
  );
}

/** Where ensureDaemon says what the user should know while it waits (a
 * line, without its newline): the caller's choice of stream, so that the
 * output a command writes for programs stays as it is. */
export type DaemonWaitNotice = (line: string) => void;

/** Resolves true once `client`'s connection closes, false once `ms` pass
 * first. A shutting-down daemon's connections close as its process exits. */
async function closedWithin(client: Client, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, ms));
  });
  const closed = (async (): Promise<true> => {
    // The lines a shutting-down daemon still writes (its `restarting`) are
    // nothing to this client.
    while ((await client.readLine()) !== null) {
      // drain
    }
    return true;
  })();
  try {
    return await Promise.race([closed, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Connect (spawning the daemon when none answers) and say hello. A daemon
 * that refuses the hello as shutting down is waited for: `notice` is told
 * once, the connection is held until the daemon's exit closes it, then the
 * next daemon is connected to (started when none answers), up to `waitMs`
 * from the first refusal. Exported for tests, which pass a shorter wait. */
export async function connectAndHello(
  paths: Paths,
  env: NodeJS.ProcessEnv,
  identity: Identity,
  notice: DaemonWaitNotice,
  waitMs: number = DAEMON_SHUTDOWN_WAIT_MS,
): Promise<{ readonly client: Client; readonly hello: ReplyOf<"hello"> }> {
  let deadline: number | undefined;
  for (;;) {
    const client = await connectWithSpawn(paths, env);
    const hello = await client.request(helloRequest(identity));
    if (hello.ok || hello.error.code !== ErrorCode.daemon_shutting_down) return { client, hello };
    if (deadline === undefined) {
      deadline = Date.now() + waitMs;
      notice(shutdownWaitText(paths, waitMs));
    }
    const exited = await closedWithin(client, deadline - Date.now());
    client.close();
    if (!exited) throw new Error(shutdownTooLongText(paths, waitMs));
  }
}

/** The waits between the connects that look for a daemon told to shut down
 * to be gone (waitDaemonGone): about 6 s in all. */
export const DAEMON_GONE_POLL_DELAYS_MS = [10, 25, 50, 100, 200, 400, 800, 1500, 3000];

/** Wait for the daemon at `sockPath` to leave (its socket refuses a
 * connection, DR-0002 §4): true once it has, false when it still accepts
 * one after about 6 s. A daemon still shutting down then refuses the hello
 * that follows and is waited for there (connectAndHello, stopRunningDaemon),
 * and a stale socket is unlinked by the daemon spawned next. */
async function waitDaemonGone(sockPath: string): Promise<boolean> {
  for (const delay of DAEMON_GONE_POLL_DELAYS_MS) {
    const c = await tryConnect(sockPath);
    if (!c) return true;
    c.close();
    await sleep(delay);
  }
  return false;
}

/** What `ccmsg daemon stop` says when it starts to wait for the daemon's
 * exit past waitDaemonGone (shutdownWaitText, without the connecting). */
function stopWaitText(paths: Paths, waitMs: number): string {
  return `ccmsg: the daemon is shutting down; waiting up to ${seconds(waitMs)} for it to exit (see ${paths.log})`;
}

/** Why `ccmsg daemon stop` gave up on a daemon still shutting down, and what
 * to do (shutdownTooLongText, for the stop). */
function stopTooLongText(paths: Paths, waitMs: number): string {
  return (
    `ccmsg daemon stop: the daemon is still shutting down after ${seconds(waitMs)}: ` +
    `it may be waiting for session launches or agy runs it took before the shutdown (see ${paths.log}). ` +
    "It exits once they end: run `ccmsg daemon stop` again to wait for it; " +
    "if it does not exit, `ccmsg status` shows its pid to stop."
  );
}

/** What `ccmsg daemon stop` prints: no daemon was running, the daemon it
 * stopped has left, or it is still shutting down when the wait ends. */
export type DaemonStopResult =
  | { readonly ok: true; readonly running: false }
  | { readonly ok: true; readonly stopped: true }
  | {
      readonly ok: false;
      readonly stopped: false;
      readonly error: {
        readonly code: typeof ErrorCode.daemon_shutting_down;
        readonly msg: string;
      };
    };

/** Stop the running daemon (none is started, DR-0002 §2) and wait for it to
 * leave. A daemon whose shutdown outlasts waitDaemonGone refuses the hello as
 * shutting down: `notice` is told once, the connection is held until the
 * daemon's exit closes it, up to `waitMs` from the first refusal, as
 * connectAndHello does (DR-0002 §4). Stopped is said only once the socket
 * refuses a connection, or a daemon that is not shutting down answers it: the
 * one stopped refuses every hello from its shutdown on, so that one was
 * started after it exited. Exported for tests, which pass a shorter wait. */
export async function stopRunningDaemon(
  paths: Paths,
  notice: DaemonWaitNotice,
  waitMs: number = DAEMON_SHUTDOWN_WAIT_MS,
): Promise<DaemonStopResult> {
  const client = await tryConnect(paths.sock);
  if (!client) return { ok: true, running: false };
  try {
    await client.request({ op: "shutdown", reason: "stop" });
  } catch {
    // daemon may drop the connection without replying
  }
  client.close();
  if (await waitDaemonGone(paths.sock)) return { ok: true, stopped: true };
  let deadline: number | undefined;
  for (;;) {
    const c = await tryConnect(paths.sock);
    if (!c) return { ok: true, stopped: true };
    let hello: ReplyOf<"hello">;
    try {
      hello = await c.request(helloRequest({ role: "user" }));
    } catch {
      // The daemon closed the connection as it exited: connect again to see.
      c.close();
      continue;
    }
    if (hello.ok || hello.error.code !== ErrorCode.daemon_shutting_down) {
      c.close();
      return { ok: true, stopped: true };
    }
    if (deadline === undefined) {
      deadline = Date.now() + waitMs;
      notice(stopWaitText(paths, waitMs));
    }
    const exited = await closedWithin(c, deadline - Date.now());
    c.close();
    if (!exited) {
      return {
        ok: false,
        stopped: false,
        error: { code: ErrorCode.daemon_shutting_down, msg: stopTooLongText(paths, waitMs) },
      };
    }
  }
}

/** Whether the daemon `client` is connected to is shutting down: it refuses
 * a hello as shutting down (DR-0002 §4), or closes the connection before
 * answering it as it exits. A ping, answered while it shuts down, cannot
 * tell. The hello is the `{ role: "user" }` one, which `client` keeps when
 * accepted. */
export async function isShuttingDown(client: Client): Promise<boolean> {
  try {
    const hello = await client.request(helloRequest({ role: "user" }));
    return !hello.ok && hello.error.code === ErrorCode.daemon_shutting_down;
  } catch {
    return true;
  }
}

/** What every hello says about the process sending it, regardless of role: the
 * build, so a stale client can be named, and the wire generation, so a daemon
 * that no longer speaks it refuses instead of half-serving it. */
const clientBuild = { ccmsg_version: VERSION, protocol: PROTOCOL_VERSION } as const;

export function helloRequest(identity: Identity): Extract<RequestInput, { op: "hello" }> {
  if (identity.role === "user") return { op: "hello", role: "user", ...clientBuild };
  return {
    op: "hello",
    role: "session",
    ...clientBuild,
    sid: identity.sid,
    cwd: identity.cwd,
    ...(identity.transcript_path ? { transcript_path: identity.transcript_path } : {}),
    ...(identity.repo_root ? { repo_root: identity.repo_root } : {}),
    ...(identity.branch ? { branch: identity.branch } : {}),
    ...(identity.config_dir ? { config_dir: identity.config_dir } : {}),
  };
}

/** The version of the daemon `client` is connected to: its hello's reply,
 * or — when the hello was refused, as a daemon of another protocol major
 * refuses it — its ping, which needs no hello. Undefined when neither says. */
async function daemonVersionOf(
  client: Client,
  hello: ReplyOf<"hello">,
): Promise<string | undefined> {
  if (hello.ok) return hello.version;
  const pong = await client.request({ op: "ping" });
  return pong.ok ? pong.version : undefined;
}

/** Connect (spawning + upgrading the daemon as needed) and complete the hello handshake.
 *
 * The daemon's version is read even when it refuses the hello: a plugin
 * update that moves the protocol's major (DR-0002 §4) leaves running a daemon
 * that refuses every hello of the new major, and replacing it is what makes
 * the new clients work. */
export async function ensureDaemon(
  paths: Paths,
  identity: Identity,
  /** The environment a daemon this spawns starts from: this process's, or
   * the one `ccmsg service run` read from the login shell. */
  env: NodeJS.ProcessEnv = process.env,
  /** Where the wait for a daemon shutting down is told (DaemonWaitNotice). */
  notice: DaemonWaitNotice = () => {},
): Promise<Client> {
  let { client, hello } = await connectAndHello(paths, env, identity, notice);
  const daemonVersion = await daemonVersionOf(client, hello);
  if (daemonVersion !== undefined && compareVersions(VERSION, daemonVersion) > 0) {
    // we are strictly newer than the running daemon: shut it down and spawn ours.
    // A same-or-newer daemon is left running (newer-wins, see file header).
    try {
      await client.request({ op: "shutdown", reason: "upgrade" });
    } catch {
      // it may close the connection without replying; that's fine
    }
    client.close();
    await waitDaemonGone(paths.sock);
    ({ client, hello } = await connectAndHello(paths, env, identity, notice));
  }
  if (hello.ok && (await replacesForLogin(hello))) {
    // The daemon runs in another login than this process, which runs in the
    // login the user is logged in at now and is of the daemon's build or a
    // newer one: it is replaced by one this process starts, in that login
    // (DR-0074 §10).
    try {
      await client.request({ op: "shutdown", reason: "login" });
    } catch {
      // it may close the connection without replying; that's fine
    }
    client.close();
    await waitDaemonGone(paths.sock);
    ({ client, hello } = await connectAndHello(paths, env, identity, notice));
  }
  if (!hello.ok) throw new Error(`ccmsg: hello handshake failed: ${hello.error.msg}`);
  return client;
}

/** A build and the login it runs in, as a hello reply says them of the
 * daemon and as this process knows them of itself. */
export interface BuildLogin {
  readonly version: string;
  readonly login?: LoginIdentity | undefined;
}

/** Whether a client (`own`) replaces a daemon (`daemon`) for its login
 * (DR-0074 §10): when the two logins differ, `own`'s is the login the user is
 * logged in at now (`current`, the GUI login's asid), and the client's build
 * is the daemon's or a newer one. A client left in an earlier login, or one
 * of a remote terminal, leaves the daemon as it is, so that it never puts a
 * daemon of the current login back into an earlier one; an older client
 * leaves a newer daemon as it is, so that it never takes the daemon back to
 * an older build (the version check, DR-0002 §4, would then replace it
 * again, back and forth). A daemon that says no login (an OS other than
 * macOS, a build before DR-0074, which the version check replaces) is left
 * as it is. */
export function replacesDaemonForLogin(
  daemon: BuildLogin,
  own: BuildLogin,
  current: GuiAsidRead,
): boolean {
  const theirs = daemon.login;
  const mine = own.login;
  if (theirs === undefined || mine === undefined || sameLogin(theirs, mine)) return false;
  if (compareVersions(own.version, daemon.version) < 0) return false;
  return current.state === "known" && current.asid === mine.asid;
}

/** replacesDaemonForLogin for this process, the GUI login read (launchctl)
 * only when the daemon's login is not this process's. */
async function replacesForLogin(daemon: BuildLogin): Promise<boolean> {
  const own: BuildLogin = { version: VERSION, login: ownLogin() };
  const theirs = daemon.login;
  if (theirs === undefined || own.login === undefined || sameLogin(theirs, own.login)) {
    return false;
  }
  return replacesDaemonForLogin(daemon, own, await readUsersGuiAsid());
}

/** Connect only if a daemon is already running (does not spawn). Used by `status`/`daemon start`. */
export async function connectIfRunning(paths: Paths): Promise<Client | null> {
  return tryConnect(paths.sock);
}

export { waitDaemonGone };
