// The samples of the engine's events a session's hooks module names to the
// daemon (`event_samples`, DR-0070): folded into the session's own file under
// `<stateDir>/sessions/`, each kind's newest first, a sample in both once, by
// the rule the module keeps them by; a file that does not read leaves the
// session's samples as they were.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as v from "valibot";
import {
  type EventSample,
  EventSampleSchema,
  ErrorCode,
  jsonText,
  type JsonValue,
  parseWith,
} from "@ccmsg/protocol";
import { eventSamplesFileOf, takeEventSamples } from "../src/event-samples.ts";
import { sessionConn, startInProcessDaemon, stopInProcessDaemon } from "./helpers.ts";

const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const MB = 1024 * 1024;

const FileSchema = jsonText(v.object({ kinds: v.record(v.string(), v.array(EventSampleSchema)) }));

/** A sample of `event`, received `minute` minutes after 07:00. */
function sample(minute: number, event: JsonValue): EventSample {
  const at = new Date(Date.UTC(2026, 11, 1, 7, minute)).toISOString();
  return { claude_code_version: "2.1.333", received_at: at, event };
}

function samplesFile(kinds: Record<string, EventSample[]>): string {
  return JSON.stringify({ kinds });
}

let base: string;
const warnings: string[] = [];
const log = { warn: (msg: string) => void warnings.push(msg) };

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-samples-"));
  warnings.length = 0;
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

/** Write `text` as the module's file and take it in. */
async function take(text: string) {
  const from = path.join(base, "tmp", "ccmsg-event-samples.json");
  fs.mkdirSync(path.dirname(from), { recursive: true });
  fs.writeFileSync(from, text);
  return takeEventSamples(path.join(base, "s"), SID, from, log);
}

function held(): Readonly<Record<string, readonly EventSample[]>> {
  const read = parseWith(
    FileSchema,
    fs.readFileSync(eventSamplesFileOf(path.join(base, "s"), SID), "utf8"),
  );
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value.kinds;
}

describe("takeEventSamples", () => {
  test("the first file is kept as the session's, under sessions/, readable by the user alone", async () => {
    const kinds = { "turn.start": [sample(2, { n: 2 }), sample(1, { n: 1 })] };
    expect(await take(samplesFile(kinds))).toEqual({ ok: true });
    expect(held()).toEqual(kinds);
    const file = path.join(base, "s", "sessions", `${SID}.event-samples.json`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a later file is folded in: newest first, a sample in both once, the kinds of both", async () => {
    await take(
      samplesFile({
        "turn.start": [sample(2, { n: 2 }), sample(1, { n: 1 })],
        "session.append:prompt": [sample(1, { door: "prompt" })],
      }),
    );
    await take(
      samplesFile({
        "turn.start": [sample(3, { n: 3 }), sample(2, { n: 2 })],
        "session.state": [sample(3, { status: "idle" })],
      }),
    );
    expect(held()).toEqual({
      "session.append:prompt": [sample(1, { door: "prompt" })],
      "session.state": [sample(3, { status: "idle" })],
      "turn.start": [sample(3, { n: 3 }), sample(2, { n: 2 }), sample(1, { n: 1 })],
    });
  });

  test("the kept rule: 10 newest across both files", async () => {
    await take(samplesFile({ k: [7, 6, 5, 4, 3, 2, 1].map((m) => sample(m, { m })) }));
    await take(samplesFile({ k: [14, 13, 12, 11, 10, 9, 8].map((m) => sample(m, { m })) }));
    expect(held()["k"]?.map((s) => s.event)).toEqual(
      [14, 13, 12, 11, 10, 9, 8, 7, 6, 5].map((m) => ({ m })),
    );
  });

  test("the kept rule: past 2 MB the older go, the 2 newest stay (5 MB each)", async () => {
    const big = "x".repeat(5 * MB);
    await take(samplesFile({ "turn.step": [sample(1, { n: 1, big })] }));
    await take(samplesFile({ "turn.step": [sample(3, { n: 3, big }), sample(2, { n: 2, big })] }));
    expect(held()["turn.step"]?.map((s) => s.received_at)).toEqual([
      sample(3, null).received_at,
      sample(2, null).received_at,
    ]);
  });

  test("a file that is not JSON is refused, and the session's samples stay", async () => {
    await take(samplesFile({ k: [sample(1, { n: 1 })] }));
    const before = held();
    const taken = await take('{"kinds":{"k":[');
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.failure.kind).toBe("invalid");
    expect(held()).toEqual(before);
  });

  test("a sample that is not a sample is refused, naming it", async () => {
    const taken = await take(JSON.stringify({ kinds: { k: [{ received_at: "now", event: 1 }] } }));
    expect(taken.ok).toBe(false);
    if (!taken.ok) {
      expect(taken.failure.kind).toBe("invalid");
      expect(taken.failure.message).toStartWith("k[0]: ");
    }
  });

  test("a file not there is unreadable", async () => {
    const taken = await takeEventSamples(
      path.join(base, "s"),
      SID,
      path.join(base, "none.json"),
      log,
    );
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.failure.kind).toBe("unreadable");
  });

  test("the session's file broken: logged and replaced by the new samples", async () => {
    const file = eventSamplesFileOf(path.join(base, "s"), SID);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not json");
    const kinds = { k: [sample(1, { n: 1 })] };
    expect(await take(samplesFile(kinds))).toEqual({ ok: true });
    expect(held()).toEqual(kinds);
    expect(warnings.some((w) => w.includes("does not read, replaced"))).toBe(true);
  });
});

describe("op event_samples", () => {
  test("a session's file is folded into its samples; a broken one is refused", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const c = await sessionConn(ctx, SID);
      const from = path.join(ctx.base, "ccmsg-event-samples.json");
      const kinds = { "session.append:prompt": [sample(1, { door: "prompt" })] };
      fs.writeFileSync(from, samplesFile(kinds));
      expect(await c.requestOk({ op: "event_samples", path: from })).toEqual({ ok: true });
      const file = eventSamplesFileOf(ctx.daemon.paths.stateDir, SID);
      expect(parseWith(FileSchema, fs.readFileSync(file, "utf8"))).toEqual({
        ok: true,
        value: { kinds },
      });

      fs.writeFileSync(from, "{");
      const refused = await c.requestError({ op: "event_samples", path: from });
      expect(refused.error.code).toBe(ErrorCode.invalid_args);
      const missing = await c.requestError({ op: "event_samples", path: `${from}.none` });
      expect(missing.error.code).toBe(ErrorCode.not_found);
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});
