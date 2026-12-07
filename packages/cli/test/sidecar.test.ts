// `ccmsg sidecar`: the CLI the hooks module runs for its session. Its
// subcommands are `begin` (session-begin.test.ts), `pipe` (pipe.test.ts) and
// `permit` (DR-0040), which carries the module's `permit` tool; with none,
// it is refused: the module keeps no child of its own beside its pipe
// (DR-0071 §6 stage 4).
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseWith, PermitRequestResponseTextSchema } from "@ccmsg/protocol";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  testHomeEnv,
} from "../../daemon/test/helpers.ts";
import { recordedSpeeches, sayRecorderScript } from "../../daemon/test/say-recorder.ts";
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

  // The module of this version starts no sidecar (DR-0071 §5: a module of an
  // earlier version runs its own version's CLI).
  for (const [name, args] of [
    ["no subcommand", []],
    ["the options a sidecar was started with", ["--sid", SID, "--run", "abc", "--started-at", "1"]],
    ["a subcommand it does not have", ["facts"]],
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
      expect(err).toContain("pipe");
      expect(err).toContain("permit");
    });
  }
});

// `permit` (DR-0040): the request goes to the daemon as the session's
// permit_request, which the daemon answers and speaks nothing of: what is
// spoken is the `permit` call's row the module pushes (DR-0040 §6).
describe("ccmsg sidecar permit", () => {
  /** `ccmsg sidecar permit --sid SID` with `stdin` on its standard input. */
  async function runPermit(
    stdin: string,
    env: Record<string, string | undefined>,
  ): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn([process.execPath, CLI, "sidecar", "permit", "--sid", SID], {
      env,
      stdin: new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  }

  /** A daemon in this process whose say command records each speech, the
   * CLI's environment, and what was spoken (each speech's `spoken`) once the
   * daemon's speeches ended. */
  async function withDaemon(
    run: (
      env: Record<string, string | undefined>,
      ctx: Awaited<ReturnType<typeof startInProcessDaemon>>,
      spoken: () => Promise<string[]>,
      work: string,
    ) => Promise<void>,
  ): Promise<void> {
    const work = fs.realpathSync(shortBase());
    const spokenFile = path.join(work, "spoken");
    const speech = writeMockBin(path.join(work, "say"), sayRecorderScript(spokenFile));
    const ctx = await startInProcessDaemon({ config: { say_command: [speech] } });
    try {
      const { stateDir, configDir, dataDir } = ctx.daemon.paths;
      await run(
        {
          ...process.env,
          CCMSG_STATE_DIR: stateDir,
          CCMSG_CONFIG_DIR: configDir,
          CCMSG_DATA_DIR: dataDir,
          ...testHomeEnv(dataDir),
        },
        ctx,
        async () => {
          await ctx.daemon.speaker.idle();
          return recordedSpeeches(spokenFile).map((speech) => speech.spoken);
        },
        work,
      );
    } finally {
      await stopInProcessDaemon(ctx);
    }
  }

  // 何を保証するか: 入力をそのセッションの permit_request として daemon に渡し、
  // daemon の返事を標準出力に出して 0 で終わる。daemon はこれを読み上げない
  // (読み上げは module が push する呼び出しの行が起こす。voice があっても同じ)。
  test("hands the request to the daemon as the session's and prints the reply, with no speech", async () => {
    await withDaemon(async (env, _ctx, spoken, work) => {
      const script = path.join(work, "deploy.sh");
      const command = { command: "sh deploy.sh \\\n  --prod", description: "本番に出す" };
      for (const voice of [undefined, "deploy の許可をお願いします。"]) {
        const run = await runPermit(
          JSON.stringify({
            blocked: "deploy が止められた",
            attachments: [script],
            commands: [command],
            ...(voice !== undefined ? { voice } : {}),
          }),
          env,
        );
        expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
        const reply = parseWith(PermitRequestResponseTextSchema, run.out);
        if (!reply.ok) throw new Error(reply.failure.summary);
        expect(reply.value).toEqual({ ok: true });
      }
      expect(await spoken()).toEqual([]);
    });
  });

  test("input that asks for nothing is refused before reaching the daemon, with no speech", async () => {
    await withDaemon(async (env, _ctx, spoken) => {
      for (const stdin of [
        '{"blocked":"x"}',
        '{"blocked":"x","commands":[{"command":"ls"}],"extra":1}',
        '{"blocked":"x","commands":["ls"]}',
        "nope",
      ]) {
        const run = await runPermit(stdin, env);
        expect({ stdin, code: run.code, out: run.out }).toEqual({ stdin, code: 1, out: "" });
        expect(run.err).toContain("standard input must be one request for permission as JSON");
      }
      expect(await spoken()).toEqual([]);
    });
  });

  // 何を保証するか: symlink を通る path のファイルの rule (実体の綴り無し) も、
  // Write や / 1 つの rule も、daemon は断らずに受け、0 で終わる (当たる形に直す
  // のは daemon で、エージェントには知らせない。DR-0040 §12)。
  test("hands on a file rule of any form, which the daemon takes", async () => {
    await withDaemon(async (env, _ctx, _spoken, work) => {
      fs.mkdirSync(path.join(work, "real"));
      fs.symlinkSync("real", path.join(work, "link"));
      for (const add of [`Edit(/${work}/link/a.toml)`, `Write(/${work}/a)`, `Edit(${work}/b)`]) {
        const run = await runPermit(
          JSON.stringify({ blocked: "x", project_permissions: [{ add }] }),
          env,
        );
        expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
      }
    });
  });

  // The daemon does not start (its config does not read), so nothing is
  // there to take the request.
  test("exits 3 when no daemon can be had", async () => {
    const base = shortBase();
    const configDir = path.join(base, "c");
    fs.mkdirSync(configDir);
    fs.writeFileSync(path.join(configDir, "config.json"), "{ not json");
    const run = await runPermit(JSON.stringify({ blocked: "x", commands: [{ command: "ls" }] }), {
      ...process.env,
      CCMSG_STATE_DIR: path.join(base, "s"),
      CCMSG_CONFIG_DIR: configDir,
      CCMSG_DATA_DIR: path.join(base, "d"),
    });
    expect({ code: run.code, out: run.out }).toEqual({ code: 3, out: "" });
    expect(run.err).toContain("ccmsg sidecar permit: the daemon could not be reached: ");
  });
});
