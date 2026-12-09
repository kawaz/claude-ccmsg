// The event samples the daemon writes into a session's directory (DR-0070
// §6): those a hooks module of an older version names to it
// (`event_samples`), and those of the files of the older form it kept before
// (`<sid>.event-samples.json`), moved once after its start. Both by the rules
// the module writes by: a file of JSON lines per kind, oldest first, kept by
// the keeping rule, http.fetch cut, a sample already there not written twice.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type EventSample,
  EventSampleLineSchema,
  ErrorCode,
  jsonText,
  type JsonValue,
  parseWith,
} from "@ccmsg/protocol";
import { eventSamplesDirOf, moveOldEventSamples, takeEventSamples } from "../src/event-samples.ts";
import { createKeyedSerial } from "../src/serial.ts";
import {
  sessionConn,
  spawnDaemonProc,
  startInProcessDaemon,
  stopInProcessDaemon,
  waitConnectable,
} from "./helpers.ts";

const SID = "aaaaaaaa-0000-4000-8000-000000000001";
const OTHER_SID = "bbbbbbbb-0000-4000-8000-000000000002";
const MB = 1024 * 1024;

const LineTextSchema = jsonText(EventSampleLineSchema);

/** A sample of `event`, received `minute` minutes after 07:00. */
function sample(minute: number, event: JsonValue): EventSample {
  const at = new Date(Date.UTC(2026, 11, 1, 7, minute)).toISOString();
  return { claude_code_version: "2.1.333", received_at: at, event };
}

/** A file of samples of the older form: each kind's newest first. */
function samplesFile(kinds: Record<string, EventSample[]>): string {
  return JSON.stringify({ kinds });
}

let base: string;
let stateDir: string;
const warnings: string[] = [];
const infos: string[] = [];
const log = {
  info: (msg: string) => void infos.push(msg),
  warn: (msg: string) => void warnings.push(msg),
};

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-samples-"));
  stateDir = path.join(base, "s");
  warnings.length = 0;
  infos.length = 0;
});
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

/** Write `text` as an older module's file and take it in. */
async function take(text: string) {
  const from = path.join(base, "tmp", "ccmsg-event-samples.json");
  fs.mkdirSync(path.dirname(from), { recursive: true });
  fs.writeFileSync(from, text);
  return takeEventSamples(stateDir, SID, from);
}

const dirOf = (sid = SID): string => eventSamplesDirOf(stateDir, sid);

/** The text of the kind's file `name` of session `sid`. */
function fileText(name: string, sid = SID): string {
  return fs.readFileSync(path.join(dirOf(sid), name), "utf8");
}

/** The lines of the kind's file `name`, read. */
function linesOf(name: string, sid = SID) {
  return fileText(name, sid)
    .split("\n")
    .slice(0, -1)
    .map((text) => {
      const read = parseWith(LineTextSchema, text);
      if (!read.ok) throw new Error(read.failure.summary);
      return read.value;
    });
}

/** The files of session `sid`'s directory and their texts. */
function dirTexts(sid = SID): Record<string, string> {
  return Object.fromEntries(
    fs
      .readdirSync(dirOf(sid))
      .sort()
      .map((name) => [name, fileText(name, sid)]),
  );
}

describe("takeEventSamples", () => {
  test("each kind into its file, oldest first, with its kind; the directory and files readable by the user alone", async () => {
    const taken = await take(
      samplesFile({
        "turn.start": [sample(2, { n: 2 }), sample(1, { n: 1 })],
        "classic.PostToolUse:Edit": [sample(1, { tool_name: "Edit" })],
      }),
    );
    expect(taken).toEqual({ ok: true });
    expect(fs.readdirSync(dirOf()).sort()).toEqual([
      "classic.PostToolUse_Edit.jsonl",
      "turn.start.jsonl",
    ]);
    expect(linesOf("turn.start.jsonl")).toEqual([
      { kind: "turn.start", ...sample(1, { n: 1 }) },
      { kind: "turn.start", ...sample(2, { n: 2 }) },
    ]);
    expect(linesOf("classic.PostToolUse_Edit.jsonl")).toEqual([
      { kind: "classic.PostToolUse:Edit", ...sample(1, { tool_name: "Edit" }) },
    ]);
    expect(fs.statSync(dirOf()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dirOf(), "turn.start.jsonl")).mode & 0o777).toBe(0o600);
  });

  // An older module names every sample it holds at each write, the ones it
  // named before among them.
  test("a later file goes after; a sample already there is not written twice", async () => {
    await take(samplesFile({ "turn.start": [sample(2, { n: 2 }), sample(1, { n: 1 })] }));
    await take(samplesFile({ "turn.start": [sample(3, { n: 3 }), sample(2, { n: 2 })] }));
    expect(linesOf("turn.start.jsonl").map((l) => l.event)).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  test("the keeping rule: the 10 newest across the files", async () => {
    await take(samplesFile({ k: [7, 6, 5, 4, 3, 2, 1].map((m) => sample(m, { m })) }));
    await take(samplesFile({ k: [14, 13, 12, 11, 10, 9, 8].map((m) => sample(m, { m })) }));
    expect(linesOf("k.jsonl").map((l) => l.event)).toEqual(
      [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((m) => ({ m })),
    );
  });

  test("the keeping rule: past 2 MB the older go, the 2 newest stay (5 MB each)", async () => {
    const big = "x".repeat(5 * MB);
    await take(samplesFile({ "turn.step": [sample(1, { n: 1, big })] }));
    await take(samplesFile({ "turn.step": [sample(3, { n: 3, big }), sample(2, { n: 2, big })] }));
    expect(linesOf("turn.step.jsonl").map((l) => l.received_at)).toEqual([
      sample(2, null).received_at,
      sample(3, null).received_at,
    ]);
  });

  test("http.fetch is cut as the module cuts it: the body to 4 KiB, the credentials hidden", async () => {
    const event = {
      url: "https://h/v1",
      init: { headers: { "x-api-key": "sk-1" }, body: "x".repeat(10_000) },
    };
    await take(samplesFile({ "http.fetch": [sample(1, event)] }));
    expect(linesOf("http.fetch.jsonl")).toEqual([
      {
        kind: "http.fetch",
        ...sample(1, {
          url: "https://h/v1",
          init: { headers: { "x-api-key": "<redacted>" }, body: "x".repeat(4096) },
        }),
        truncated: { "init.body": 10_000 },
      },
    ]);
  });

  test("an http.fetch kind told apart by a separator is cut the same", async () => {
    const event = { init: { headers: { Cookie: "c=1" }, body: "z".repeat(5000) } };
    await take(samplesFile({ "http.fetch:POST": [sample(1, event)] }));
    expect(linesOf("http.fetch_POST.jsonl")).toEqual([
      {
        kind: "http.fetch:POST",
        ...sample(1, { init: { headers: { Cookie: "<redacted>" }, body: "z".repeat(4096) } }),
        truncated: { "init.body": 5000 },
      },
    ]);
  });

  test("a file that is not JSON is refused, and the session's samples stay", async () => {
    await take(samplesFile({ k: [sample(1, { n: 1 })] }));
    const before = dirTexts();
    const taken = await take('{"kinds":{"k":[');
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.failure.kind).toBe("invalid");
    expect(dirTexts()).toEqual(before);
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
    const taken = await takeEventSamples(stateDir, SID, path.join(base, "none.json"));
    expect(taken.ok).toBe(false);
    if (!taken.ok) expect(taken.failure.kind).toBe("unreadable");
  });
});

describe("op event_samples", () => {
  test("an older module's file is written into the session's directory; a broken one is refused", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const c = await sessionConn(ctx, SID);
      const from = path.join(ctx.base, "ccmsg-event-samples.json");
      fs.writeFileSync(
        from,
        samplesFile({ "session.append:prompt": [sample(1, { door: "prompt" })] }),
      );
      expect(await c.requestOk({ op: "event_samples", path: from })).toEqual({ ok: true });
      // Each one taken is logged: the receiver goes once none comes.
      expect(fs.readFileSync(ctx.daemon.paths.log, "utf8")).toContain(
        `event_samples: session_id=${SID} taken from an older module`,
      );
      const file = path.join(
        eventSamplesDirOf(ctx.daemon.paths.stateDir, SID),
        "session.append_prompt.jsonl",
      );
      expect(parseWith(LineTextSchema, fs.readFileSync(file, "utf8").trimEnd())).toEqual({
        ok: true,
        value: { kind: "session.append:prompt", ...sample(1, { door: "prompt" }) },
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

/** The file of samples of the older form of session `sid`. */
const oldFileOf = (sid = SID): string =>
  path.join(stateDir, "sessions", `${sid}.event-samples.json`);

function writeOld(kinds: Record<string, EventSample[]>, sid = SID): void {
  fs.mkdirSync(path.dirname(oldFileOf(sid)), { recursive: true });
  fs.writeFileSync(oldFileOf(sid), samplesFile(kinds));
}

const move = (): Promise<void> => moveOldEventSamples(stateDir, createKeyedSerial(), log);

describe("moveOldEventSamples", () => {
  test("a file of the older form becomes the session's directory, and goes", async () => {
    writeOld({
      "turn.start": [sample(2, { n: 2 }), sample(1, { n: 1 })],
      "http.fetch": [
        sample(1, { init: { headers: { Authorization: "Bearer t" }, body: "y".repeat(5000) } }),
      ],
    });
    writeOld({ k: [sample(1, { n: 9 })] }, OTHER_SID);
    await move();
    expect(fs.existsSync(oldFileOf())).toBe(false);
    expect(fs.existsSync(oldFileOf(OTHER_SID))).toBe(false);
    expect(linesOf("turn.start.jsonl").map((l) => l.event)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(linesOf("http.fetch.jsonl")).toEqual([
      {
        kind: "http.fetch",
        ...sample(1, {
          init: { headers: { Authorization: "<redacted>" }, body: "y".repeat(4096) },
        }),
        truncated: { "init.body": 5000 },
      },
    ]);
    expect(linesOf("k.jsonl", OTHER_SID).map((l) => l.event)).toEqual([{ n: 9 }]);
    expect(fs.statSync(dirOf()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dirOf(), "turn.start.jsonl")).mode & 0o777).toBe(0o600);
    expect(warnings).toEqual([]);
    expect(infos).toHaveLength(2);
  });

  test("a file that does not read stays, and is logged", async () => {
    fs.mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
    fs.writeFileSync(oldFileOf(), '{"kinds":');
    await move();
    expect(fs.readFileSync(oldFileOf(), "utf8")).toBe('{"kinds":');
    expect(fs.existsSync(dirOf())).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${oldFileOf()} not moved`);
  });

  test("a file whose samples are not written stays, and is logged", async () => {
    writeOld({ k: [sample(1, { n: 1 })] });
    // Where the session's directory goes is a file: nothing is written.
    fs.writeFileSync(dirOf(), "");
    await move();
    expect(fs.existsSync(oldFileOf())).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${oldFileOf()} not moved`);
  });

  test("a second start finds nothing to do: the directory as it was, nothing logged", async () => {
    writeOld({ k: [sample(2, { n: 2 }), sample(1, { n: 1 })] });
    await move();
    const after = dirTexts();
    infos.length = 0;
    await move();
    expect(dirTexts()).toEqual(after);
    expect([...infos, ...warnings]).toEqual([]);
  });

  // A start stopped between the write and the removal leaves the file: the
  // next start writes it again to the same.
  test("a file moved again comes out the same", async () => {
    writeOld({ k: [sample(2, { n: 2 }), sample(1, { n: 1 })] });
    const old = fs.readFileSync(oldFileOf(), "utf8");
    await move();
    const after = dirTexts();
    fs.writeFileSync(oldFileOf(), old);
    await move();
    expect(dirTexts()).toEqual(after);
    expect(fs.existsSync(oldFileOf())).toBe(false);
  });

  test("with the session's directory there, the older samples go before its lines, by the keeping rule", async () => {
    // The directory has 8 samples of k (minutes 10 to 17); the older file has
    // 4 (minutes 7 to 10), the one of minute 10 among those of the directory.
    await take(samplesFile({ k: [17, 16, 15, 14, 13, 12, 11, 10].map((m) => sample(m, { m })) }));
    writeOld({ k: [10, 9, 8, 7].map((m) => sample(m, { m })), other: [sample(1, { o: 1 })] });
    await move();
    expect(linesOf("k.jsonl").map((l) => l.event)).toEqual(
      [8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((m) => ({ m })),
    );
    expect(linesOf("other.jsonl").map((l) => l.event)).toEqual([{ o: 1 }]);
    expect(fs.existsSync(oldFileOf())).toBe(false);
  });

  test("older samples past the lines the directory keeps are dropped, the file as it was", async () => {
    await take(samplesFile({ k: Array.from({ length: 10 }, (_, i) => sample(20 - i, { i })) }));
    const before = fileText("k.jsonl");
    writeOld({ k: [sample(1, { old: true })] });
    await move();
    expect(fileText("k.jsonl")).toBe(before);
    expect(fs.existsSync(oldFileOf())).toBe(false);
  });

  test("no sessions/ directory: nothing to do", async () => {
    await move();
    expect([...infos, ...warnings]).toEqual([]);
  });

  test("a stop asked stops it before the next file", async () => {
    writeOld({ k: [sample(1, { n: 1 })] });
    await moveOldEventSamples(stateDir, createKeyedSerial(), log, () => true);
    expect(fs.existsSync(oldFileOf())).toBe(true);
  });
});

/** Resolve once `check` holds, looked at again at each change of `dir`; the
 * timeout only bounds a test that would otherwise hang. */
function changedUntil(dir: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const watcher = fs.watch(dir, () => {
      if (check()) done();
    });
    const timer = setTimeout(() => {
      watcher.close();
      reject(new Error(`not so within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    function done(): void {
      clearTimeout(timer);
      watcher.close();
      resolve();
    }
    if (check()) done();
  });
}

describe("the daemon's start", () => {
  test("moves the files of the older form, in the background after it listens", async () => {
    const dataDir = path.join(base, "d");
    fs.mkdirSync(dataDir, { recursive: true });
    writeOld({ k: [sample(1, { n: 1 })] });
    const proc = spawnDaemonProc(stateDir, dataDir);
    try {
      await waitConnectable(path.join(stateDir, "daemon.sock"));
      await changedUntil(path.join(stateDir, "sessions"), () => !fs.existsSync(oldFileOf()));
      expect(linesOf("k.jsonl").map((l) => l.event)).toEqual([{ n: 1 }]);
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});
