// The part of Claude Code's engine the hooks module talks to, and the shape
// of its hooks.
import * as v from "valibot";
import type { CcmsgToolName } from "@ccmsg/protocol/peer-tools";

/** A piece of a spawned child's output. */
export interface SpawnChunk {
  stream: "stdout" | "stderr";
  text: string;
}

/** How a spawned child ended; undefined when the module ended the stream
 * itself (`return(undefined)`). */
export type SpawnEnd = { code: number | null; signal: string | null } | undefined;

/** One read of a child the module holds open (`$.process.read`): the next
 * piece of its output, as the child wrote it (not a line, not a send), or
 * how it ended. A piece is text decoded across the child's writes, so a
 * character split between two writes comes whole (measured on 2.1.337,
 * docs/findings/2026-12-07-pipe-stage1.md). */
export type OpenPiece =
  | { stream: "stdout" | "stderr"; text: string }
  | { exit: { code: number | null; signal: string | null } };

/** The part of the engine interface this module uses, as the engine's
 * `claude-code.d.ts` states it. Declared here rather than imported from
 * `claude-code`, whose types exist only where the engine lays them beside a
 * loaded mod. */
export interface Engine {
  plugin: { root: string };
  session: {
    id(): Promise<string>;
    /** The session's project root, absolute: where it started, or where `/cd`
     * took it; a shell `cd` does not move it. */
    root(): Promise<string>;
    surfaces(): Promise<readonly string[]>;
    /** The model as `/model` names it, a launch-time `[1m]` kept. */
    model(): Promise<string>;
    usage(): Promise<{ context: { window: number; tokens?: number } }>;
    /** The engine's version, and the release it is built from (`base`,
     * `2.1.330` or `2.1.330-dev`); `base` is absent when the version is not
     * spelled as a release. */
    version(): Promise<{ version: string; base?: string }>;
    append(args: {
      message: { type: "user"; content: readonly { type: "text"; text: string }[] };
      /** The running subagent whose conversation the row joins; absent for
       * the main one. */
      agentId?: string;
    }): Promise<unknown>;
    /** Send a plain-text message as the SendMessage tool does, here to a
     * subagent or teammate of this session by its id: a running one reads it
     * after its current request (a subagent) or turn (a teammate), a waiting
     * teammate wakes, an ended subagent is resumed from its transcript.
     * Resolves once the message is in the agent's inbox, not when it is
     * read; `reason` is the tool's own words. */
    send(args: {
      to: { agentId: string };
      text: string;
    }): Promise<{ isDelivered: true } | { isDelivered: false; reason: string }>;
  };
  turn: {
    /** Stop the main loop's running turn, its tools with it, leaving no
     * interruption marker. `turnId` is the id the main loop's turn.start
     * carried; the engine rejects any other, naming both. */
    abort(input: { turnId: string }): Promise<void>;
  };
  command: {
    /** Run a slash command as if the person typed `/command args`, queued
     * and run once the session is idle. Rejects an unknown name, and a call
     * from inside a hook the turn waits on. */
    run(input: { command: string; args?: string }): Promise<unknown>;
  };
  agent: {
    /** The session's subagents and teammates, `status` where each loop stands,
     * one entry an agent until the engine drops its task (a subagent's some
     * time after it ended). `spawnedBy` names the plugin whose `$.agent.spawn`
     * started it; absent when the model or the person did. */
    list(): Promise<
      readonly {
        id: string;
        description: string;
        type: string;
        status: string;
        spawnedBy?: string;
      }[]
    >;
    /** Start a subagent in the background (the event `agent.spawn`). With
     * `subagentType: "fork"` it starts from the main conversation, its
     * prompt, tools and model (2.1.330). Resolves once it started, with its
     * id, or with why it was refused; its answer is its own `turn.complete`
     * and its report the `agent.report` carrying that id. */
    spawn(args: {
      prompt: string;
      description?: string;
      subagentType?: string;
    }): Promise<{ model: string; agentId?: string; deny?: undefined } | { deny: string }>;
    /** Run a tool as the main conversation's own call (`agentId` absent),
     * as its model would: nothing joins the conversation. Resolves with the
     * tool's result, or with why it was refused. */
    call(args: {
      tool: string;
      input: Record<string, string>;
    }): Promise<
      { deny: string; isError?: undefined } | { deny?: undefined; isError?: boolean; text?: string }
    >;
  };
  /** This plugin's key-value store, kept on disk under the config dir across
   * sessions, resumes and reloads. A value read back is outside data. */
  store: {
    get(key: string): Promise<unknown>;
    set(key: string, value: object): Promise<void>;
    delete(key: string): Promise<void>;
    keys(): Promise<string[]>;
  };
  prompt: {
    read(): Promise<{ text: string; cursor: number }>;
    fill(input: {
      text: string;
      mode?: "replace" | "append" | "insert";
    }): Promise<{ isFilled: boolean; refusal?: "no_composer" | "dialog"; text: string }>;
  };
  process: {
    run(
      argv: readonly string[],
      init?: { env?: Record<string, string>; stdin?: string; timeoutMs?: number },
    ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
    spawn(request: { argv: readonly string[] }): AsyncGenerator<SpawnChunk, SpawnEnd>;
    /** Start a child whose standard input stays open (2.1.336): the verbs
     * below take its token. The child lives past the hook that opened it, as
     * long as this load of the module. A Claude Code before 2.1.336 has no
     * `open`: calling it throws a TypeError. */
    open(request: { argv: readonly string[] }): Promise<{ token: string; pid: number }>;
    /** Write `text` to the child's standard input; 4 MiB a call at most,
     * written in the order called. Rejects past 256 writes or 16 MiB
     * waiting, and when a plugin hooking `process.spawn` refuses it. */
    send(input: { token: string; text: string }): Promise<unknown>;
    read(input: { token: string }): Promise<OpenPiece>;
  };
  tool: {
    register(spec: {
      name: string;
      description: string;
      inputSchema: object;
      isDeferred: boolean;
    }): Promise<void>;
  };
  env: { get(name: string): Promise<string | undefined> };
  http: {
    /** One request through the host, resolved once the body is read; over
     * the Unix socket `socketPath` (absolute) instead of TCP when given.
     * Rejects when nothing answers: no socket, a refused connection, no
     * complete answer within 30 s (2.1.312). */
    fetch(
      url: string,
      init?: {
        method?: string;
        headers?: Record<string, string>;
        body?: string;
        socketPath?: string;
      },
    ): Promise<{ status: number; ok: boolean; headers: Record<string, string>; text: string }>;
  };
  /** Files as UTF-8 text, an absolute path read as it is. `read` rejects a
   * path that is not a readable file (its message names the errno). */
  fs: {
    exists(path: string): Promise<boolean>;
    read(path: string): Promise<string>;
  };
  clock: {
    now(): Promise<number>;
    after(ms: number, fn: () => void): { cancel(): void };
  };
  ui: { log(text: string, options?: { to?: "debug" }): void };
}

/** The events this module observes and passes on. */
export type ObservedEvent =
  | "session.start"
  | "session.end"
  | "session.measure"
  | "session.compact"
  | "command.run"
  | "prompt.submit"
  | "prompt.change"
  | "turn.start"
  | "turn.complete"
  | "session.append";

/** The events this module hooks; `*` is every event (event-samples.ts). */
export type HookedEvent =
  | ObservedEvent
  | "turn.step"
  | "tool.call"
  | "tool.run"
  | "agent.report"
  | "*";

/** A hook: generic in the event's input and in its result, so all it can do
 * with either is read the input through a schema and pass both on as
 * received. */
export type Hook = <E, R>($: Engine, e: E, next: (e: E) => Promise<R>) => Promise<R>;
/** What a tool of this module answers its call with: the text the model
 * reads. */
export interface ToolAnswer {
  result: string;
}
/** A tool.call hook, or a tool.run one: it answers the call itself, without
 * `next`. tool.run is raised once a call went through permission (the
 * tool.call and PreToolUse hooks, tool.check, the dialog, the auto mode
 * classifier), and not for a call refused there (2.1.332). */
export type ToolHook = <E, R>(
  $: Engine,
  e: E,
  next: (e: E) => Promise<R>,
) => Promise<R | ToolAnswer>;
/** What an agent.report hook answers to take the report: the parent is told
 * nothing and waits no longer; the reason goes to the engine's log. */
export interface ReportTaken {
  consumed: string;
}
/** The agent.report hook: it takes the reports of the forks this module
 * started, and passes every other on as received. */
export type ReportHook = <E, R>(
  $: Engine,
  e: E,
  next: (e: E) => Promise<R>,
) => Promise<R | ReportTaken>;
/** The turn.step hook: a streaming event, so the hook is a generator that
 * passes the stream beneath on as it comes (`yield* next(e)`). */
export type StepHook = <E, Y, R>(
  $: Engine,
  e: E,
  next: (e: E) => AsyncGenerator<Y, R>,
) => AsyncGenerator<Y, R>;
/** `next` in a `*` hook: the rest of the chain of whichever event it is,
 * named by `event`. For a streaming event (`turn.step`) it answers the
 * stream beneath, which the hook returns as it is. */
export interface StarNext {
  (e: unknown): unknown;
  /** The event being dispatched (`session.append`, `process.run`, ...). */
  readonly event: string;
}
/** The `*` hook: it runs on every event the engine dispatches, the calls on
 * `$` included (2.1.333 adds session.state and session.load to them). At
 * `engine.create` `$` is still empty, so a hook that reads `$` names the
 * event first. All it can do with `e` and with what `next(e)` answers is
 * look at them and pass them on. */
export type StarHook = ($: Engine, e: unknown, next: StarNext) => unknown;
/** The hook each event takes. */
export interface HookOf extends Record<ObservedEvent, Hook> {
  "turn.step": StepHook;
  "tool.call": ToolHook;
  "tool.run": ToolHook;
  "agent.report": ReportHook;
  "*": StarHook;
}
/** The tools this module registers, as the model calls them: the plugin's
 * name is their prefix (plugin.json). */
export type ToolName = CcmsgToolName;

/** What `on` takes after the event: the hook, and for tool.call first the
 * tool it answers (a matcher, as the engine reads it: a partial form of the
 * call). */
export type HookArgs = {
  [K in HookedEvent]: K extends "tool.call" | "tool.run"
    ? [matcher: { tool: ToolName }, hook: HookOf[K]]
    : [hook: HookOf[K]];
};
/** `on(event, hook)`, `on("tool.call", { tool }, hook)`. Registrations nest in the
 * order they are made, the first outermost; the engine refuses a module that
 * registers one event twice without a matcher. What it returns has one
 * `.catch`, run in the hook's place when the hook throws or overruns its
 * budget. The engine's `next` there is replay-safe: after the hook called it,
 * it answers what that call settled to and runs nothing beneath again. */
export type On = <K extends HookedEvent>(
  event: K,
  ...args: HookArgs[K]
) => { catch(handler: HookOf[K]): void };

/** command.run's input, as far as the module reads it (DR-0038 §1): the
 * command, without its slash. */
export const CommandRunInputSchema = v.looseObject({ command: v.optional(v.string()) });

/** An input this hook reads no field of: only that it is an object. */
export const AnyInputSchema = v.looseObject({});
