// A stand-in for agy in stream-json (DR-0066 §14), run as `bun fake-agy.ts
// <agy's arguments>`: the lines and signals the measurements describe
// (A2, A4, A6, A10, A18, A21, A22, A23), so the daemon's side is tested
// without the real agy's quota.
//
// FAKE_AGY_MODE picks how it starts:
// - (unset): `init` after a moment, then one `result` per request, in order
// - `no_init`: never writes `init`
// - `fail_before_init`: a `result` with an empty conversation id, exit 1 (A23)
// - `other_id`: an `init` naming another conversation than `--conversation`
// FAKE_AGY_INIT_DELAY_MS, when set, is how long it takes to its `init`.
// FAKE_AGY_PARTIAL_AFTER_INIT=1 writes the head of a `step_update` line in
// the same write as `init`, and the rest of it before its first answer: a
// reader of the output then sees a line cut short after `init`.
// FAKE_AGY_LOG, when set, gets one JSON line per start: the arguments, the
// environment's keys, its TMPDIR and the pid.
//
// SIGINT (A6, A21): a turn under way ends with an `interrupted` result, and
// the process exits 1 with `error: interrupted` on standard error, the
// requests not started left without a result.
//
// A request's text steers its turn: `sleep:<ms>:…` takes that long, `big:<n>`
// answers n bytes. Anything else is echoed back.
//
// `fake-agy.ts models` prints the model list as agy does (`<id>\t<name>`
// lines after `Fetching available models...` on standard error): the ids of
// the file FAKE_AGY_MODELS names, one a line, or AGY_MODEL_IDS. With
// FAKE_AGY_MODELS_MODE=fail it says agy is not signed in and exits 1.
// FAKE_AGY_MODELS_LOG, when set, gets one line per run.
import * as fs from "node:fs";
import * as v from "valibot";
import { AGY_MODEL_IDS } from "./agy-model-ids.ts";

if (process.argv[2] === "models") {
  const modelsLog = process.env.FAKE_AGY_MODELS_LOG;
  if (modelsLog !== undefined) fs.appendFileSync(modelsLog, "models\n");
  fs.writeSync(2, "Fetching available models...\n");
  if (process.env.FAKE_AGY_MODELS_MODE === "fail") {
    fs.writeSync(2, "Error: authentication required. Run 'antigravity' to log in, then retry.\n");
    process.exit(1);
  }
  const file = process.env.FAKE_AGY_MODELS;
  const ids =
    file !== undefined
      ? fs
          .readFileSync(file, "utf8")
          .split("\n")
          .filter((id) => id !== "")
      : AGY_MODEL_IDS;
  for (const id of ids) fs.writeSync(1, `${id}\tName of ${id}\n`);
  process.exit(0);
}

const RequestLineSchema = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({ event: v.literal("user"), message: v.object({ content: v.string() }) }),
);

const args = process.argv.slice(2);
const at = args.indexOf("--conversation");
const resumed = at >= 0 ? args[at + 1] : undefined;
const id =
  process.env.FAKE_AGY_MODE === "other_id"
    ? "another-conversation"
    : (resumed ?? `fake-${String(process.pid)}-${String(Date.now())}`);
const log = process.env.FAKE_AGY_LOG;
if (log !== undefined) {
  fs.appendFileSync(
    log,
    `${JSON.stringify({ args, env: Object.keys(process.env), tmpdir: process.env.TMPDIR, pid: process.pid })}\n`,
  );
}

function out(line: object): void {
  fs.writeSync(1, `${JSON.stringify(line)}\n`);
}

/** The head and the rest of the line FAKE_AGY_PARTIAL_AFTER_INIT cuts. */
const CUT_LINE = JSON.stringify({ event: "step_update", step_type: "preamble", state: "DONE" });
const CUT_AT = 20;
let cutLeft = process.env.FAKE_AGY_PARTIAL_AFTER_INIT === "1";

let inputTokens = Number(process.env.FAKE_AGY_TOKENS_BEFORE ?? "0");
let turns = 0;

function result(fields: object): void {
  out({
    event: "result",
    result: {
      conversation_id: id,
      duration_seconds: 1.5,
      num_turns: turns,
      usage: { input_tokens: inputTokens, cache_read_tokens: 7 },
      ...fields,
    },
  });
}

if (process.env.FAKE_AGY_MODE === "fail_before_init") {
  out({
    event: "result",
    result: {
      conversation_id: "",
      status: "ERROR",
      response: "",
      error: "authentication failed or timed out",
      finished_reason: "error",
    },
  });
  fs.writeSync(2, "Error: authentication required. Run 'antigravity' to log in, then retry.\n");
  process.exit(1);
}

let running = false;
process.on("SIGINT", () => {
  if (running) {
    result({ status: "ERROR", error: "interrupted", finished_reason: "interrupted", response: "" });
  }
  fs.writeSync(2, "error: interrupted\n");
  process.exit(1);
});

async function answer(prompt: string): Promise<void> {
  if (cutLeft) {
    fs.writeSync(1, `${CUT_LINE.slice(CUT_AT)}\n`);
    cutLeft = false;
  }
  running = true;
  turns += 1;
  inputTokens += 100;
  const sleep = /^sleep:(\d+):/.exec(prompt);
  if (sleep !== null) await Bun.sleep(Number(sleep[1]));
  out({ event: "step_update", step_type: "agent_response", state: "DONE" });
  const big = /^big:(\d+)$/.exec(prompt);
  const response = big !== null ? "x".repeat(Number(big[1])) : `echo:${prompt}`;
  result({ status: "SUCCESS", response });
  running = false;
}

async function main(): Promise<void> {
  if (process.env.FAKE_AGY_MODE !== "no_init") {
    await Bun.sleep(Number(process.env.FAKE_AGY_INIT_DELAY_MS ?? "20"));
    // One write: a reader sees `init` and the cut line's head together.
    fs.writeSync(
      1,
      `${JSON.stringify({ event: "init", conversation_id: id, cwd: process.cwd() })}\n${cutLeft ? CUT_LINE.slice(0, CUT_AT) : ""}`,
    );
  }
  let rest = "";
  for await (const chunk of Bun.stdin.stream()) {
    rest += new TextDecoder().decode(chunk);
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      const request = v.parse(RequestLineSchema, line);
      await answer(request.message.content);
    }
  }
  process.exit(0);
}

void main();
