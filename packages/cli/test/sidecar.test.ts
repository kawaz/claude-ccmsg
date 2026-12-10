// `ccmsg sidecar`: the CLI the hooks module runs for its session. Its
// subcommands are `begin` (session-begin.test.ts), `pipe` (pipe.test.ts) and
// `watch` (watch-child.test.ts); any other, or none, is refused: the module
// keeps no sidecar of its own beside its pipe (DR-0071 §6 stage 4), and its
// `permit` tool asks on the pipe (stage 5).
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { shortTmpDir } from "../../testkit/src/tmp.ts";

const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const SID = "11111111-2222-4333-8444-555555555555";

/** The base dirs this file's tests make, removed after the file. */
const bases: string[] = [];
function shortBase(): string {
  const base = shortTmpDir("ccmsg-sc-");
  bases.push(base);
  return base;
}
afterAll(() => {
  for (const base of bases) fs.rmSync(base, { recursive: true, force: true });
});

describe("ccmsg sidecar", () => {
  test("--help says what it is and no more", async () => {
    const proc = Bun.spawn([process.execPath, CLI, "sidecar", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain("hooks module");
    expect(out).not.toContain(".sock");
    expect(out).not.toContain("prompt.send");
    expect(out).not.toContain('"op"');
  });

  // The module of this version starts no sidecar and runs no `sidecar
  // permit` (DR-0071 §5: a module of an earlier version runs its own
  // version's CLI).
  for (const [name, args] of [
    ["no subcommand", []],
    ["the options a sidecar was started with", ["--sid", SID, "--run", "abc", "--started-at", "1"]],
    ["a subcommand it does not have", ["facts"]],
    ["permit (the module's permit tool asks on its pipe)", ["permit", "--sid", SID]],
  ] as const) {
    test(`${name}: refused, naming the subcommands`, async () => {
      const proc = Bun.spawn([process.execPath, CLI, "sidecar", ...args], {
        env: { ...process.env, CCMSG_STATE_DIR: path.join(shortBase(), "s") },
        stdout: "pipe",
        stderr: "pipe",
      });
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(2);
      expect(err).toContain("begin");
      expect(err).toContain("the subcommands are begin, pipe and watch");
    });
  }
});
