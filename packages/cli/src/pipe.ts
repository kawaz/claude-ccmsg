// `ccmsg sidecar pipe` (DR-0071 §2): the child a session's hooks module keeps
// open (`$.process.open`) as its one connection to the daemon. It connects
// to the daemon's socket and passes bytes both ways: what the module sends
// on standard input to the socket, what the daemon writes to standard
// output. It ends when standard input ends (the module, or its process, is
// gone) or the connection does (the daemon stopped).
//
// The pipe decides nothing: it does not name the run, read what it passes,
// connect again or start a daemon. The module does all of that, so the pipe
// stays the same whatever the module and the daemon say to each other.
import * as net from "node:net";

/** How a pipe ended: its input ended, the daemon closed the connection, or
 * no daemon could be reached. */
export type PipeEnd =
  | { readonly kind: "input_ended" }
  | { readonly kind: "connection_closed" }
  | { readonly kind: "unreachable"; readonly reason: string };

export interface PipeOptions {
  /** The daemon's socket. A path longer than sun_path is connected to as it
   * is (docs/findings/2026-10-18-unix-socket-long-path-bun.md). */
  readonly socketPath: string;
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

/** Pass `input` to the daemon's socket and the socket to `output` until one
 * of them ends, and settle with how it ended. Backpressure is the streams':
 * a socket that cannot take more pauses the reading of `input`, and an
 * `output` that cannot take more pauses the reading of the socket. */
export function runPipe(options: PipeOptions): Promise<PipeEnd> {
  const { promise, resolve } = Promise.withResolvers<PipeEnd>();
  let connected = false;
  let inputEnded = false;
  const socket = net.createConnection({ path: options.socketPath });
  socket.on("connect", () => {
    connected = true;
    options.input.pipe(socket, { end: false });
    socket.pipe(options.output, { end: false });
  });
  // The module's end: whatever it sent goes out before the connection closes.
  options.input.on("end", () => {
    inputEnded = true;
    if (!connected) {
      socket.destroy();
      return;
    }
    socket.end(() => socket.destroy());
  });
  // A reader gone from `output` (the module's process) is the input's end
  // too: nothing reads what the daemon writes any more.
  options.output.on("error", () => {
    inputEnded = true;
    socket.destroy();
  });
  socket.on("error", (error) => {
    if (!connected) resolve({ kind: "unreachable", reason: error.message });
  });
  socket.on("close", () => {
    options.input.unpipe(socket);
    if (!connected && !inputEnded) {
      resolve({ kind: "unreachable", reason: "the connection closed before it opened" });
      return;
    }
    resolve(inputEnded ? { kind: "input_ended" } : { kind: "connection_closed" });
  });
  return promise;
}
