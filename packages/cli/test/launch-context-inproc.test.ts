// `runLaunchContext` run in this process (launch-context.test.ts runs the CLI
// as a child, whose lines the coverage does not see): what it writes to
// stdout / stderr and the exit code it leaves, for the help, options that do
// not read, and a continue in the process's own cwd under its config dir.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { projectSlug } from "@ccmsg/daemon/launch-context";
import { runLaunchContext } from "../src/launch-context.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const tmp = perTestTmpDir();
const SID = "aaaaaaaa-0000-4000-8000-000000000002";

const realCwd = process.cwd();
const realConfigDir = process.env.CLAUDE_CONFIG_DIR;

afterEach(() => {
  process.chdir(realCwd);
  if (realConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = realConfigDir;
  process.exitCode = 0;
});

async function capture(
  positionals: string[],
  opts: Record<string, string | boolean>,
): Promise<{ out: string; err: string; code: number | string | undefined }> {
  let out = "";
  let err = "";
  process.exitCode = 0;
  const outSpy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  const errSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
  let code: number | string | undefined;
  try {
    await runLaunchContext(positionals, opts);
    code = process.exitCode;
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { out, err, code };
}

describe("runLaunchContext in this process", () => {
  test("--help prints the help and leaves the exit code alone", async () => {
    const run = await capture([], { help: true });
    expect(run.out).toContain("Usage:\n  ccmsg launch-context (--continue [--print] | --resume");
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
  });

  test("options that do not read: the reason on stderr, exit 1, nothing on stdout", async () => {
    const run = await capture([], { resume: "x" });
    expect(run.out).toBe("");
    expect(run.err).toContain("ccmsg: --resume takes a session id");
    expect(run.code).toBe(1);
  });

  test("a continue prints the session of its cwd under CLAUDE_CONFIG_DIR as one JSON line", async () => {
    const base = fs.realpathSync(tmp("ccmsg-cli-launch-context-inproc-"));
    const cwd = path.join(base, "proj");
    fs.mkdirSync(cwd);
    const cfg = path.join(base, "cfg");
    const dir = path.join(cfg, "projects", projectSlug(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const rows = [
      {
        type: "user",
        parentUuid: null,
        isSidechain: false,
        entrypoint: "cli",
        cwd,
        uuid: "u",
        timestamp: "2026-11-17T00:00:00.000Z",
        message: { role: "user", content: "hi" },
      },
      {
        type: "assistant",
        parentUuid: "u",
        isSidechain: false,
        uuid: "a",
        timestamp: "2026-11-17T00:00:01.000Z",
        message: { model: "claude-haiku-4", content: [{ type: "text", text: "ok" }] },
        effort: "low",
      },
    ];
    fs.writeFileSync(path.join(dir, `${SID}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
    process.env.CLAUDE_CONFIG_DIR = cfg;
    process.chdir(cwd);
    const run = await capture([], { continue: true });
    expect(run).toEqual({
      out: `{"ok":true,"session_id":"${SID}","model":"haiku","effort":"low"}\n`,
      err: "",
      code: 0,
    });
  });
});
