// A run of a session's hooks module as a test stands it in (DR-0071 §1–§4):
// a pipe to the test's daemon (module-pipe-child.ts), started under a shell
// that stands in for the session's Claude Code process. The daemon takes the
// pipe's parent as that process, so the shell's
// `<config dir>/sessions/<pid>.json` names the session, as Claude Code writes
// one; the test then names the run on the pipe (module_hello), as the module
// does, reads the daemon's requests to the module (`module_request` pushes)
// and answers them there (sidecar_reply).
//
// Each run has a shell of its own, so runs of several sessions, and several
// runs of one session, are each their own process. The shell ends with the
// pipe: when the test closes it, or when the daemon closes the connection.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  jsonText,
  JsonObjectSchema,
  type JsonObject,
  ModuleRequestEventSchema,
  parseWith,
  PROTOCOL_VERSION,
  type RequestInput,
  type SidecarReply,
  type SidecarRequest,
} from "@ccmsg/protocol";
import { processStartedAt } from "../src/process-info.ts";
import { testProcessEnv } from "./helpers.ts";
import { fakeHarness, type FakeHarness } from "./peer-harness.ts";

const PIPE_CHILD = fileURLToPath(new URL("./module-pipe-child.ts", import.meta.url));

const LineSchema = jsonText(JsonObjectSchema);

/** A module's reply as the daemon takes it (sidecar_reply). */
export function sidecarReply(reply: SidecarReply): Extract<RequestInput, { op: "sidecar_reply" }> {
  return { op: "sidecar_reply", reply };
}

/** What a test names a run with besides its session: each has a default. */
export interface ModuleRunOptions {
  /** The run's id (SidecarRunIdSchema). */
  runId?: string;
  /** The terminal the run's module presses Enter on; none when absent. */
  hyouiSessionId?: string;
  /** The Claude Code config dir the stand-in process's `sessions/<pid>.json`
   * is written in, and the run names (module_hello's `config_dir`): the one
   * the session's hello named, when it named one. A dir of its own beside
   * the daemon's state dir otherwise. */
  configDir?: string;
  /** Where the session is, as its name says (module_hello's `cwd`): the cwd
   * its hello named. */
  cwd?: string;
}

export interface ModuleRun {
  /** The stand-in Claude Code process: the run's harness. */
  readonly harnessPid: number;
  readonly runId: string;
  readonly configDir: string;
  /** Send `request` on the pipe and resolve with the reply that names it,
   * without the `request_id` it was named by. */
  ask(request: RequestInput | JsonObject): Promise<JsonObject>;
  /** Name the run as session `sid` on the pipe (module_hello), its process
   * recorded as running `sid` first (the record rewritten, as Claude Code
   * rewrites it at /clear and /resume; what else a record already there
   * says is kept). Resolves with the reply. */
  name(sid: string): Promise<JsonObject>;
  /** The next request the daemon wrote to the module, with the session it
   * was written to. */
  nextModuleRequest(): Promise<{ sid: string; request: SidecarRequest }>;
  /** The next request the daemon wrote to the module, past the
   * `session.facts` it asks at every name. */
  nextRequest(): Promise<SidecarRequest>;
  /** Answer a request of the daemon's on the pipe (sidecar_reply). */
  reply(reply: SidecarReply): Promise<JsonObject>;
  /** Close the pipe's connection with the stand-in process left running (a
   * Claude Code process whose module's pipe ended), and resolve once the
   * daemon has closed its side: it has let go of the run by then. */
  leave(): Promise<void>;
  /** End the pipe's input and wait for the pipe and the stand-in process to
   * exit, which they do once the daemon has closed its side of the
   * connection: the daemon has let go of the run by then. */
  close(): Promise<void>;
}

/** The lines of `stream`, one at a time; reading past its end is an error
 * with what was left. */
function lineReader(stream: ReadableStream<Uint8Array>): { next(): Promise<string> } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async next() {
      for (;;) {
        const at = buffered.indexOf("\n");
        if (at >= 0) {
          const line = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          return line;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error(`the pipe ended: ${buffered}`);
        buffered += decoder.decode(value, { stream: true });
      }
    },
  };
}

/** Record process `pid` as running session `sid` in `configDir`
 * (`sessions/<pid>.json`), as Claude Code does, and return the `startedAt`
 * written. Written after the process started, as Claude Code writes its
 * record: the daemon takes no record written before its process began. What
 * a record of the process already says (a fake harness's peer socket) is
 * kept; one written here says where the session is (`cwd`). */
export function recordProcess(configDir: string, pid: number, sid: string, cwd = "/tmp"): number {
  const startedAt = Math.max(Date.now(), Math.ceil(processStartedAt(pid) ?? 0));
  const file = path.join(configDir, "sessions", `${String(pid)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const kept = fs.existsSync(file)
    ? parseWith(LineSchema, fs.readFileSync(file, "utf8"))
    : undefined;
  const record = kept?.ok === true ? kept.value : { cwd, kind: "interactive" };
  fs.writeFileSync(file, JSON.stringify({ ...record, pid, sessionId: sid, startedAt }));
  return startedAt;
}

/** A stand-in Claude Code process (a shell) with a child of its own, for a
 * connection that is not a socket (drive-request.ts's handingConn) to name a
 * run from: the child is what the kernel would tell as the process at the
 * other end of the connection, its parent the session's process. Both end
 * with `stop`, or with this process. */
export interface StandIn {
  readonly harnessPid: number;
  readonly childPid: number;
  stop(): Promise<void>;
}

export async function startStandIn(): Promise<StandIn> {
  // Design rationale: the child reads the shell's standard input through fd
  // 3, as a command run in the background reads /dev/null otherwise, so it
  // ends when this process closes that input or exits.
  const proc = Bun.spawn(["/bin/sh", "-c", "exec 3<&0; cat <&3 >/dev/null & echo $!; wait"], {
    env: testProcessEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let said = "";
  while (!said.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) throw new Error("the stand-in process did not say its child");
    said += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  const childPid = Number(said.trim());
  if (!Number.isSafeInteger(childPid) || childPid <= 0) {
    throw new Error(`not a pid: ${said}`);
  }
  return {
    harnessPid: proc.pid,
    childPid,
    async stop() {
      try {
        await proc.stdin.end();
      } catch {
        // ended already
      }
      await proc.exited;
    },
  };
}

/** The pipe of a run of session `sid` to the daemon at `ctx.sock`, named
 * (module_hello) and taken: the session's hooks module is then live. A name
 * the daemon refuses fails here. */
export async function openModuleRun(
  ctx: { sock: string },
  sid: string,
  options: ModuleRunOptions = {},
): Promise<ModuleRun> {
  const run = await startModuleRun(ctx, options);
  const named = await run.name(sid);
  if (named.ok !== true) {
    await run.close();
    throw new Error(`module_hello of ${sid} refused: ${JSON.stringify(named)}`);
  }
  return run;
}

/** The pipe of a run to the daemon at `ctx.sock`, not named yet. */
export async function startModuleRun(
  ctx: { sock: string },
  options: ModuleRunOptions = {},
): Promise<ModuleRun> {
  const configDir =
    options.configDir ??
    fs.mkdtempSync(path.join(path.dirname(path.dirname(ctx.sock)), "module-config-"));
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  const runId = options.runId ?? "run1";
  const cwd = options.cwd ?? "/tmp";
  // Design rationale: the pipe is not the shell's last command, so the shell
  // waits for it rather than replacing itself with it, and stays its parent.
  // A pipe that left (its status 3, `leave`) leaves the shell reading its
  // input until the test closes it, as a Claude Code process outlives a
  // module's pipe.
  const proc = Bun.spawn(
    [
      "/bin/sh",
      "-c",
      '"$0" "$1" "$2"; [ $? -eq 3 ] && exec cat >/dev/null',
      process.execPath,
      PIPE_CHILD,
      ctx.sock,
    ],
    { env: testProcessEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const harnessPid = proc.pid;
  const said = lineReader(proc.stderr);
  const pipePid = Number(await said.next());
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let sent = 0;
  const pushes: JsonObject[] = [];
  async function line(): Promise<string> {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const next = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        return next;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("the pipe ended");
      buffered += decoder.decode(value, { stream: true });
    }
  }
  async function readLine(): Promise<JsonObject> {
    const read = parseWith(LineSchema, await line());
    if (!read.ok) throw new Error(read.failure.summary);
    return read.value;
  }
  async function ask(request: RequestInput | JsonObject): Promise<JsonObject> {
    sent += 1;
    const id = `m${String(sent)}`;
    void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
    await proc.stdin.flush();
    for (;;) {
      const read = await readLine();
      if (read.request_id === id) {
        const { request_id: _id, ...reply } = read;
        return reply;
      }
      if (read.ev !== undefined) pushes.push(read);
    }
  }
  async function nextModuleRequest(): Promise<{ sid: string; request: SidecarRequest }> {
    for (;;) {
      const pushed = pushes.shift() ?? (await readLine());
      if (pushed.ev !== "module_request") continue;
      const read = parseWith(ModuleRequestEventSchema, pushed);
      if (!read.ok) throw new Error(`not a module_request: ${read.failure.summary}`);
      return { sid: read.value.sid, request: read.value.request };
    }
  }
  return {
    harnessPid,
    runId,
    configDir,
    ask,
    name(sid) {
      const startedAt = recordProcess(configDir, harnessPid, sid, cwd);
      return ask({
        op: "module_hello",
        sid,
        protocol: PROTOCOL_VERSION,
        config_dir: configDir,
        cwd,
        run_id: runId,
        started_at: startedAt,
        ...(options.hyouiSessionId !== undefined
          ? { hyoui_session_id: options.hyouiSessionId }
          : {}),
      });
    },
    nextModuleRequest,
    async nextRequest() {
      for (;;) {
        const { request } = await nextModuleRequest();
        if (request.op !== "session.facts") return request;
      }
    },
    reply: (reply) => ask(sidecarReply(reply)),
    async leave() {
      process.kill(pipePid, "SIGUSR1");
      for (;;) {
        const line = await said.next();
        if (line === "closed") return;
      }
    },
    async close() {
      try {
        await proc.stdin.end();
      } catch {
        // the pipe ended already
      }
      await proc.exited;
    },
  };
}

/** A run of session `sid` whose stand-in process is a fake harness's
 * (peer-harness.ts, with `harness` but its pid and config dir): the
 * harness's record names the run's process, in the run's config dir, so what
 * the daemon writes to the session's process reaches the harness. Named
 * (openModuleRun). */
export async function openHarnessedRun(
  ctx: { sock: string },
  sid: string,
  harness: Omit<NonNullable<Parameters<typeof fakeHarness>[1]>, "pid" | "configDir"> = {},
  options: ModuleRunOptions = {},
): Promise<{ run: ModuleRun; h: FakeHarness }> {
  const run = await startModuleRun(ctx, options);
  const h = fakeHarness(sid, { ...harness, pid: run.harnessPid, configDir: run.configDir });
  const named = await run.name(sid);
  if (named.ok !== true) {
    h.dispose();
    await run.close();
    throw new Error(`module_hello of ${sid} refused: ${JSON.stringify(named)}`);
  }
  return { run, h };
}
