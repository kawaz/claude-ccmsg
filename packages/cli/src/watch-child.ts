// `ccmsg sidecar watch` (DR-0077 §15): the child a session's hooks module
// holds open (`$.process.open`) to run the `cmd` of its `watch`
// registrations. The module writes requests on its standard input and reads
// events from its standard output, one JSON line each
// (packages/protocol/src/watch-child.ts).
//
// For a `start` it writes the registration's state file, runs `cmd` with
// `/bin/sh -c` (W4) in a process group of its own with an empty standard
// input, cuts the standard output into messages, tells the module those its
// `match` selects (watch-match.ts, W3), and says how the run ended. When to
// start, how the notices are sent, and what a failure means are the
// module's. When the module has no debounce wait (`match.after_in_read`),
// the messages after a selected one are those cut in the same read as it,
// and the child says when it adds no more of them (`after_end`).
//
// It leaves nothing running (§15 "残さない"). A run is its shell's process
// group: when the shell ends, when `run_timeout_ms` runs out, and on a
// `stop`, the group gets SIGTERM, and SIGKILL once its output closed or
// KILL_GRACE_MS passed. When the standard input ends (the module unloaded,
// or Claude Code's process is gone, however it ended) or the child is
// signalled, every group is stopped the same way and the child exits.
// A process that leaves the group on its own (`setsid`) is beyond it.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  errorText,
  parseWith,
  WATCH_STATE_ENV,
  WatchChildRequestLineSchema,
  watchStatePath,
  type JsonObject,
  type WatchChildEvent,
  type WatchStartRequest,
} from "@ccmsg/protocol";
import { compileMatch, MessageSelector } from "./watch-match.ts";
import { AnsiStripper, PieceCutter, StderrHead, type Timers, realTimers } from "./watch-output.ts";

/** How long a group has after SIGTERM before SIGKILL. */
export const KILL_GRACE_MS = 1_000;

export interface WatchChildOptions {
  /** The module's requests, as they come. Its end is the module's. */
  readonly input: AsyncIterable<Uint8Array | string>;
  /** Writes one event line (with its newline). */
  readonly write: (line: string) => void;
  /** The environment `cmd` runs in, before WATCH_STATE_ENV is added. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Ends the child as the input's end does (a signal to the child, its
   * output gone). */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly timers?: Timers;
  readonly killGraceMs?: number;
}

interface Run {
  readonly proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly selector: MessageSelector;
  killedBy: "run_timeout" | "stop" | null;
  /** The shell ended and its output closed. */
  readonly settled: Promise<unknown>;
  /** The group is being stopped: SIGTERM went, SIGKILL follows. */
  stopping?: Promise<void>;
}

/** Run the watch child until its input ends (or `signal` aborts) and every
 * run's group was stopped. */
export async function runWatchChild(options: WatchChildOptions): Promise<void> {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? realTimers;
  const grace = options.killGraceMs ?? KILL_GRACE_MS;
  const runs = new Map<string, Run>();
  /** The last group each registration's runs gave: the next run goes on
   * from it, so a late `sent` of an earlier run names none of a later
   * run's groups (DR-0077 W24). */
  const lastGroups = new Map<string, number>();
  const send = (event: WatchChildEvent): void => {
    options.write(`${JSON.stringify(event)}\n`);
  };

  /** Settles with `p`, or after `ms`, whichever is first. */
  const within = (p: Promise<unknown>, ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = timers.after(ms, resolve);
    void p.then(() => {
      timer.cancel();
      resolve();
    });
    return promise;
  };

  const signalGroup = (run: Run, signal: NodeJS.Signals): void => {
    try {
      process.kill(-run.proc.pid, signal);
    } catch {
      // ESRCH: the group is gone already.
    }
  };

  /** SIGTERM to the run's group, then SIGKILL once it settled or the grace
   * passed. One stop per run, however many ask. */
  const stopGroup = (run: Run): Promise<void> => {
    run.stopping ??= (async () => {
      signalGroup(run, "SIGTERM");
      await within(run.settled, grace);
      signalGroup(run, "SIGKILL");
    })();
    return run.stopping;
  };

  const start = (request: WatchStartRequest): void => {
    const { id } = request;
    if (runs.has(id)) {
      send({ ev: "refused", id, reason: `a run of ${id} is on` });
      return;
    }
    const match = compileMatch(request.match);
    if (!match.ok) {
      send({ ev: "start_failed", id, at: now(), error: match.error });
      return;
    }
    const selector = new MessageSelector(match.value, request.hash, lastGroups.get(id) ?? 0);
    const statePath = watchStatePath(request.dir, id);
    try {
      fs.mkdirSync(request.dir, { recursive: true, mode: 0o700 });
      writeStateFile(statePath, request.state);
    } catch (e) {
      send({ ev: "start_failed", id, at: now(), error: `the state file: ${errorText(e)}` });
      return;
    }
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn(["/bin/sh", "-c", request.cmd], {
        cwd: request.cwd,
        env: { ...options.env, [WATCH_STATE_ENV]: statePath },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
    } catch (e) {
      send({
        ev: "start_failed",
        id,
        at: now(),
        error: `/bin/sh did not start in ${request.cwd}: ${errorText(e)}`,
      });
      return;
    }
    send({ ev: "started", id, at: now(), pid: proc.pid, state_path: statePath });

    const cutter = new PieceCutter({
      boundary: request.boundary,
      place: { dir: request.dir, id },
      timers,
      emit: (piece) => {
        const selection = selector.take({ ...piece, at: now() });
        if (selection === undefined) return;
        const { at, bytes, body } = selection.piece;
        if (selection.kind === "after") {
          send({ ev: "after", id, at, bytes, body, group: selection.group });
          // The module has no wait to close the notice by: it closes it
          // once the child adds no more after to it (DR-0077 §15).
          if (selection.last && request.match.after_in_read) {
            send({ ev: "after_end", id, at, group: selection.group });
          }
          return;
        }
        const { hash, before, group, joins } = selection;
        send({
          ev: "message",
          id,
          at,
          bytes,
          hash,
          body,
          ...(before.length > 0 ? { before: [...before] } : {}),
          group,
          ...(joins !== undefined ? { joins } : {}),
        });
      },
      cutsEmitted: () => {
        const group = selector.endRead();
        if (group !== undefined) send({ ev: "after_end", id, at: now(), group });
      },
    });
    const stdoutRead = readText(proc.stdout, new AnsiStripper(), (text) => {
      cutter.push(text);
    });
    const head = new StderrHead();
    const stderrRead = readText(proc.stderr, new AnsiStripper(), (text) => {
      head.push(text);
    });
    const outputClosed = Promise.all([stdoutRead.done, stderrRead.done]);
    const run: Run = {
      proc,
      selector,
      killedBy: null,
      settled: Promise.all([proc.exited, outputClosed]),
    };
    runs.set(id, run);
    const timeout =
      request.run_timeout_ms === undefined
        ? undefined
        : timers.after(request.run_timeout_ms, () => {
            if (run.killedBy !== null) return;
            run.killedBy = "run_timeout";
            void stopGroup(run);
          });

    void (async () => {
      await proc.exited;
      timeout?.cancel();
      // The shell is gone; what it left in its group goes with it.
      await stopGroup(run);
      // A process that left the group may still hold the output open.
      await within(outputClosed, grace);
      stdoutRead.cancel();
      stderrRead.cancel();
      await outputClosed;
      cutter.end();
      lastGroups.set(id, selector.lastGroup);
      runs.delete(id);
      send({
        ev: "exit",
        id,
        at: now(),
        code: proc.exitCode,
        signal: proc.signalCode,
        killed_by: run.killedBy,
        stderr_head: head.text(),
      });
    })();
  };

  const stop = (id: string): void => {
    const run = runs.get(id);
    if (run === undefined || run.killedBy !== null) return;
    // The shell ended on its own: its group is being stopped already, and
    // the run was not stopped by this.
    if (run.proc.exitCode !== null || run.proc.signalCode !== null) return;
    run.killedBy = "stop";
    void stopGroup(run);
  };

  const take = (line: string): void => {
    const read = parseWith(WatchChildRequestLineSchema, line);
    if (!read.ok) {
      send({ ev: "refused", reason: `not a request: ${read.failure.summary}` });
      return;
    }
    const request = read.value;
    switch (request.op) {
      case "start":
        start(request);
        return;
      case "stop":
        stop(request.id);
        return;
      case "sent":
        runs.get(request.id)?.selector.sent(request.group);
        return;
      case "forget":
        stop(request.id);
        lastGroups.delete(request.id);
        try {
          fs.rmSync(watchStatePath(request.dir, request.id), { force: true });
        } catch (e) {
          send({
            ev: "refused",
            id: request.id,
            reason: `the state file was not removed: ${errorText(e)}`,
          });
        }
        return;
    }
  };

  const inputEnded = (async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of options.input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const lines = (rest + text).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim() !== "") take(line);
    }
  })();
  const aborted = new Promise<void>((resolve) => {
    if (options.signal === undefined) return;
    if (options.signal.aborted) resolve();
    options.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  await Promise.race([inputEnded.catch(() => undefined), aborted]);
  await Promise.all([...runs.values()].map(stopGroup));
}

/** Write `state` to `statePath` as a whole: a file beside it (mode 0600),
 * then renamed over it, so `cmd` never reads half of one. */
function writeStateFile(statePath: string, state: JsonObject): void {
  const temp = path.join(path.dirname(statePath), `.${path.basename(statePath)}.tmp`);
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${JSON.stringify(state)}\n`);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, statePath);
}

/** Read `stream` as UTF-8 text decoded across its chunks, ANSI escapes
 * stripped, each piece to `onText`. `done` settles when the stream ended or
 * was cancelled. */
function readText(
  stream: ReadableStream<Uint8Array>,
  stripper: AnsiStripper,
  onText: (text: string) => void,
): { done: Promise<void>; cancel(): void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const done = (async () => {
    try {
      for (;;) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        onText(stripper.push(decoder.decode(value, { stream: true })));
      }
    } catch {
      // Cancelled, or the pipe broke: what was read is what there is.
    }
    onText(stripper.push(decoder.decode()));
  })();
  return {
    done,
    cancel: () => {
      reader.cancel().catch(() => undefined);
    },
  };
}
