// `ccmsg sidecar pipe` (DR-0071 §2): the child a hooks module holds open as
// its connection to the daemon. It passes bytes both ways between its
// standard streams and the daemon's socket, reads none of them, and ends
// when its input ends or the connection does. It starts no daemon.
//
// The daemon here is a stand-in listening on `<state dir>/daemon.sock`: what
// the pipe does is the same whatever the daemon says.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { shortTmpDir } from "../../testkit/src/tmp.ts";

const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const bases: string[] = [];
afterAll(() => {
  for (const base of bases) fs.rmSync(base, { recursive: true, force: true });
});

/** A state dir under a short base, made. */
function stateDir(...deeper: string[]): string {
  const base = shortTmpDir("ccmsg-pipe-");
  bases.push(base);
  const dir = path.join(base, ...deeper, "s");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A daemon that echoes back each chunk it gets, prefixed, and keeps what
 * it got; `close` ends every connection from its side. */
function echoDaemon(dir: string) {
  const got: Buffer[] = [];
  const closed = Promise.withResolvers<void>();
  const sockets = new Set<{ end(): void }>();
  const server = Bun.listen({
    unix: path.join(dir, "daemon.sock"),
    socket: {
      open: (socket) => {
        sockets.add(socket);
      },
      data: (socket, chunk) => {
        got.push(Buffer.from(chunk));
        socket.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(chunk)]));
      },
      close: (socket) => {
        sockets.delete(socket);
        closed.resolve();
      },
    },
  });
  return {
    got: () => Buffer.concat(got).toString("utf8"),
    closed: closed.promise,
    close: () => {
      for (const socket of sockets) socket.end();
    },
    stop: () => server.stop(true),
  };
}

function pipe(dir: string, ...args: string[]) {
  return Bun.spawn([process.execPath, CLI, "sidecar", "pipe", ...args], {
    env: { ...process.env, CCMSG_STATE_DIR: dir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Read `stream` until its text so far satisfies `done`. */
async function readUntil(
  stream: ReadableStream<Uint8Array>,
  done: (text: string) => boolean,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!done(text)) {
      const { done: ended, value } = await reader.read();
      if (ended) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text;
}

describe("ccmsg sidecar pipe", () => {
  test("passes input to the daemon and the daemon's writes out, and ends with its input", async () => {
    const dir = stateDir();
    const daemon = echoDaemon(dir);
    const proc = pipe(dir);
    try {
      const line = '{"op":"ping","request_id":"m1","名前":"あ😀"}\n';
      void proc.stdin.write(line);
      await proc.stdin.flush();
      expect(await readUntil(proc.stdout, (t) => t.endsWith("\n"))).toBe(`echo:${line}`);
      expect(daemon.got()).toBe(line);
      // A last line without a newline still goes out before the connection
      // closes.
      void proc.stdin.write("tail");
      await proc.stdin.end();
      expect(await proc.exited).toBe(0);
      await daemon.closed;
      expect(daemon.got()).toBe(`${line}tail`);
    } finally {
      proc.kill();
      daemon.stop();
    }
  });

  test("ends when the daemon closes the connection, and says so", async () => {
    const dir = stateDir();
    const daemon = echoDaemon(dir);
    const proc = pipe(dir);
    try {
      void proc.stdin.write("x\n");
      await proc.stdin.flush();
      await readUntil(proc.stdout, (t) => t.includes("x"));
      daemon.close();
      expect(await proc.exited).toBe(0);
      expect(await new Response(proc.stderr).text()).toBe(
        `ccmsg sidecar pipe: the daemon closed ${path.join(dir, "daemon.sock")}\n`,
      );
    } finally {
      proc.kill();
      daemon.stop();
    }
  });

  // DR-0002 §2: the pipe does not bring a daemon up. The module opens the
  // pipe again later.
  test("no daemon: exits 1 with the reason, and starts none", async () => {
    const dir = stateDir();
    const proc = pipe(dir);
    expect(await proc.exited).toBe(1);
    const err = await new Response(proc.stderr).text();
    expect(
      err.startsWith(`ccmsg sidecar pipe: cannot reach ${path.join(dir, "daemon.sock")}: `),
    ).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a socket path longer than sun_path is reached as it is", async () => {
    const dir = stateDir("a".repeat(60), "b".repeat(60));
    expect(path.join(dir, "daemon.sock").length).toBeGreaterThan(108);
    const daemon = echoDaemon(dir);
    const proc = pipe(dir);
    try {
      void proc.stdin.write("long\n");
      await proc.stdin.flush();
      expect(await readUntil(proc.stdout, (t) => t.endsWith("\n"))).toBe("echo:long\n");
      await proc.stdin.end();
      expect(await proc.exited).toBe(0);
    } finally {
      proc.kill();
      daemon.stop();
    }
  });

  test("an argument is refused", async () => {
    const proc = pipe(stateDir(), "--sid", "x");
    expect(await proc.exited).toBe(2);
    expect(await new Response(proc.stderr).text()).toBe(
      "ccmsg sidecar pipe: unexpected argument '--sid'\n",
    );
  });
});
