// A stand-in for the children a hooks module holds open (`$.process.open`)
// with a daemon at their other end, for the tests of the module's pipe
// (DR-0071). Each child is one pipe: what the module sends is read as the
// requests it carries, and the test (or the default daemon, which takes
// every request) writes the daemon's lines back as pieces of the child's
// output.
import { type JsonObject, JsonObjectSchema } from "@ccmsg/protocol";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import type { OpenPiece } from "./engine.ts";

const LineSchema = jsonText(JsonObjectSchema);

export interface FakePipe {
  readonly argv: readonly string[];
  readonly token: string;
  readonly pid: number;
  /** Each request the module sent, in order. */
  readonly requests: JsonObject[];
  /** Write `text` to the module as the child's standard output. */
  write(text: string): void;
  /** Write `text` to the module as the child's standard error. */
  writeErr(text: string): void;
  /** End the child, as a pipe whose connection closed ends. */
  exit(code?: number): void;
  readonly exited: boolean;
}

/** What the daemon does with a request on a pipe. */
export type FakeDaemon = (pipe: FakePipe, request: JsonObject) => void;

/** A daemon that takes every request. */
export const takesAll: FakeDaemon = (pipe, request) => {
  pipe.write(`${JSON.stringify({ ok: true, request_id: request.request_id })}\n`);
};

export interface FakePipes {
  readonly opened: FakePipe[];
  /** What the next send does: refuse it with this error once. */
  refuseNextSend?: Error;
  open(request: { argv: readonly string[] }): Promise<{ token: string; pid: number }>;
  send(input: { token: string; text: string }): Promise<unknown>;
  read(input: { token: string }): Promise<OpenPiece>;
}

function heldOpen(token: string): Error {
  return new Error(
    `HooksError: ccmsg: process.read: takes a token this hooks module holds open (host check) ${token}`,
  );
}

export function fakePipes(daemon: FakeDaemon = takesAll): FakePipes {
  const opened: FakePipe[] = [];
  const pieces = new Map<string, OpenPiece[]>();
  const wakers = new Map<string, () => void>();
  const partial = new Map<string, string>();
  const byToken = (token: string): FakePipe | undefined => opened.find((p) => p.token === token);
  const pipes: FakePipes = {
    opened,
    open: async ({ argv }) => {
      const token = `tok_${String(opened.length + 1)}`;
      const queue: OpenPiece[] = [];
      pieces.set(token, queue);
      const push = (piece: OpenPiece): void => {
        queue.push(piece);
        wakers.get(token)?.();
      };
      const state = { exited: false };
      const pipe: FakePipe = {
        argv,
        token,
        pid: 9000 + opened.length,
        requests: [],
        write: (text) => push({ stream: "stdout", text }),
        writeErr: (text) => push({ stream: "stderr", text }),
        exit: (code = 0) => {
          if (pipe.exited) return;
          state.exited = true;
          push({ exit: { code, signal: null } });
        },
        get exited() {
          return state.exited;
        },
      };
      opened.push(pipe);
      return { token, pid: pipe.pid };
    },
    send: async ({ token, text }) => {
      const pipe = byToken(token);
      if (pipe === undefined || pipe.exited) throw heldOpen(token);
      const refused = pipes.refuseNextSend;
      if (refused !== undefined) {
        pipes.refuseNextSend = undefined;
        throw refused;
      }
      const lines = `${partial.get(token) ?? ""}${text}`.split("\n");
      partial.set(token, lines.pop() ?? "");
      for (const line of lines) {
        const read = parseWith(LineSchema, line);
        if (!read.ok) throw new Error(`the module sent a line that is not JSON: ${line}`);
        pipe.requests.push(read.value);
        daemon(pipe, read.value);
      }
      return {};
    },
    read: async ({ token }) => {
      const queue = pieces.get(token);
      if (queue === undefined) throw heldOpen(token);
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          if ("exit" in next) pieces.delete(token);
          return next;
        }
        await new Promise<void>((resolve) => wakers.set(token, resolve));
      }
    },
  };
  return pipes;
}
