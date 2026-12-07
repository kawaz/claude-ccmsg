// The client's attach that never spawns a daemon (`status`, `daemon stop`):
// what it gives back when a daemon listens and when none does.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  type Paths,
  PROTOCOL_VERSION,
  type RequestFrame,
  resolvePaths,
  VERSION,
} from "@ccmsg/protocol";
import { connectIfRunning } from "../src/client.ts";
import { type FakeAnswer, type FakeDaemon, fakeDaemon } from "./fake-daemon.ts";

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

/** A fake daemon, stopped once the test ends, and the paths that reach it. */
function daemon(answer: (req: RequestFrame) => FakeAnswer): { peer: FakeDaemon; paths: Paths } {
  const peer = fakeDaemon(answer);
  cleanup.push(() => peer.stop());
  return { peer, paths: resolvePaths({ CCMSG_STATE_DIR: path.dirname(peer.sock) }) };
}

/** Paths whose socket nothing listens on. */
function nobodyListening(): Paths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-no-daemon-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return resolvePaths({ CCMSG_STATE_DIR: dir });
}

const accepted = (req: RequestFrame): object => {
  if (req.op === "hello") {
    return { ok: true, version: VERSION, protocol: PROTOCOL_VERSION, request_id: req.request_id };
  }
  return { ok: true, request_id: req.request_id };
};

describe("connectIfRunning", () => {
  test("connects to a daemon listening, and is null when none does", async () => {
    const { paths } = daemon((req) => [accepted(req)]);
    const client = await connectIfRunning(paths);
    expect(client).not.toBeNull();
    client?.close();
    expect(await connectIfRunning(nobodyListening())).toBeNull();
  });
});
