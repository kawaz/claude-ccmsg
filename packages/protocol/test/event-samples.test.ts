// The rules the hooks module and the daemon both write the event samples by
// (DR-0070): which samples a kind keeps (at most 10, from the newest until
// the sizes add up past 2 MB, but the 2 newest whatever their size) and how a
// kind's file is written to keep them, the file a kind goes to, the line of a
// sample, which reads back as the sample, and the cut of http.fetch.
import { describe, expect, test } from "bun:test";
import {
  CUT_EVENT,
  cutHttpFetch,
  eventOfKind,
  EVENT_SAMPLE_BODY_MAX_BYTES,
  EVENT_SAMPLES_KEPT_NEWEST,
  EVENT_SAMPLES_MAX_BYTES,
  EVENT_SAMPLES_MAX_COUNT,
  EventSampleLineSchema,
  EventSampleSchema,
  eventSampleLineText,
  eventSamplesDirName,
  eventSamplesKindFile,
  HttpFetchEventSchema,
  keptSamples,
  kindFileWrite,
  utf8ByteLength,
  utf8Head,
} from "../src/event-samples.ts";
import { jsonText, parseWith } from "../src/parse.ts";

const MB = 1024 * 1024;

/** Samples newest first, each `{ id, bytes }`, sized by `bytes`. */
function sized(...bytes: number[]): { id: number; bytes: number }[] {
  return bytes.map((b, id) => ({ id, bytes: b }));
}
const ids = (kept: { id: number }[]): number[] => kept.map((s) => s.id);
const byBytes = (s: { bytes: number }): number => s.bytes;

describe("keptSamples", () => {
  test("the limits are 10 samples, 2 MB, and the 2 newest", () => {
    expect([EVENT_SAMPLES_MAX_COUNT, EVENT_SAMPLES_MAX_BYTES, EVENT_SAMPLES_KEPT_NEWEST]).toEqual([
      10,
      2 * MB,
      2,
    ]);
  });

  test("small samples: the 10 newest, the 11th and older dropped", () => {
    const kept = keptSamples(sized(...Array.from({ length: 12 }, () => 100)), byBytes);
    expect(ids(kept)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test("the sample that takes the total past 2 MB is dropped, and every older one", () => {
    // 0.5 + 0.5 + 0.5 + 0.5 = 2 MB exactly is kept; the fifth goes past.
    const kept = keptSamples(sized(MB / 2, MB / 2, MB / 2, MB / 2, 1, 1), byBytes);
    expect(ids(kept)).toEqual([0, 1, 2, 3]);
  });

  test("two samples of 5 MB: both kept (10 MB), nothing older", () => {
    const kept = keptSamples(sized(5 * MB, 5 * MB, 10, 10), byBytes);
    expect(ids(kept)).toEqual([0, 1]);
  });

  test("the 2 newest are kept even when the first alone is past 2 MB", () => {
    expect(ids(keptSamples(sized(3 * MB, 10, 10), byBytes))).toEqual([0, 1]);
  });

  test("past the 2 newest, the total counts them too", () => {
    // 1.5 + 0.4 = 1.9 MB; the third (0.2 MB) takes it past 2 MB.
    const kept = keptSamples(sized(1.5 * MB, 0.4 * MB, 0.2 * MB), byBytes);
    expect(ids(kept)).toEqual([0, 1]);
  });

  test("fewer than 2 samples are all kept", () => {
    expect(ids(keptSamples(sized(9 * MB), byBytes))).toEqual([0]);
    expect(keptSamples([], byBytes)).toEqual([]);
  });
});

describe("utf8ByteLength", () => {
  test("counts as UTF-8 does", () => {
    for (const text of ["", "abc", "é", "日本語", "😀", "a😀b日", "\u{10FFFF}"]) {
      expect(utf8ByteLength(text)).toBe(Buffer.byteLength(text, "utf8"));
    }
  });

  test("a lone surrogate counts 3, as its replacement is written", () => {
    expect(utf8ByteLength("\ud800")).toBe(3);
    expect(utf8ByteLength("\ud800a")).toBe(4);
    expect(utf8ByteLength("\udc00")).toBe(3);
  });
});

describe("utf8Head", () => {
  test("the longest head within the bytes, a character never split", () => {
    expect(utf8Head("abc", 2)).toBe("ab");
    expect(utf8Head("abc", 5)).toBe("abc");
    // 日 is 3 bytes: 4 bytes hold one, and the second does not fit.
    expect(utf8Head("日本", 4)).toBe("日");
    expect(utf8Head("日本", 6)).toBe("日本");
    // 😀 is 4 bytes (two code units): 3 bytes hold none of it.
    expect(utf8Head("a😀", 4)).toBe("a");
    expect(utf8Head("a😀", 5)).toBe("a😀");
    expect(utf8Head("", 4)).toBe("");
  });
});

describe("where a session's samples go", () => {
  test("a directory per session under sessions/", () => {
    expect(eventSamplesDirName("aaaa-bbbb")).toBe("aaaa-bbbb.event-samples");
  });

  test("a file per kind: every character but [A-Za-z0-9._-] replaced by _, and .jsonl", () => {
    expect(eventSamplesKindFile("turn.start")).toBe("turn.start.jsonl");
    expect(eventSamplesKindFile("classic.PostToolUse:Edit")).toBe("classic.PostToolUse_Edit.jsonl");
    expect(eventSamplesKindFile("session.state:waiting:permission prompt")).toBe(
      "session.state_waiting_permission_prompt.jsonl",
    );
    expect(eventSamplesKindFile("tool.call:mcp__ccmsg-v1__send")).toBe(
      "tool.call_mcp__ccmsg-v1__send.jsonl",
    );
    expect(eventSamplesKindFile("a/b\\c'd\"e$f*g 日😀")).toBe("a_b_c_d_e_f_g___.jsonl");
  });

  // The kind each line has tells apart the kinds whose files are one.
  test("kinds that differ in a replaced character share a file", () => {
    expect(eventSamplesKindFile("x:y")).toBe(eventSamplesKindFile("x/y"));
  });
});

const LineTextSchema = jsonText(EventSampleLineSchema);

describe("the line of a sample", () => {
  const at = "2026-12-01T07:00:00.000Z";

  test("reads back as the sample with its kind", () => {
    const text = eventSampleLineText(
      "session.append:prompt",
      "2.1.339",
      at,
      undefined,
      JSON.stringify({ door: "prompt", text: '"quoted"\nline' }),
    );
    expect(text).not.toContain("\n");
    expect(parseWith(LineTextSchema, text)).toEqual({
      ok: true,
      value: {
        kind: "session.append:prompt",
        claude_code_version: "2.1.339",
        received_at: at,
        event: { door: "prompt", text: '"quoted"\nline' },
      },
    });
  });

  test("without the version, and with what was cut", () => {
    const text = eventSampleLineText("http.fetch", undefined, at, { "init.body": 9000 }, "{}");
    expect(parseWith(LineTextSchema, text)).toEqual({
      ok: true,
      value: { kind: "http.fetch", received_at: at, truncated: { "init.body": 9000 }, event: {} },
    });
  });

  test("a sample's received_at is an ISO timestamp", () => {
    expect(parseWith(EventSampleSchema, { received_at: "yesterday", event: {} }).ok).toBe(false);
    expect(
      parseWith(EventSampleLineSchema, { kind: "k", received_at: "yesterday", event: {} }).ok,
    ).toBe(false);
  });
});

/** `e` read as an http.fetch event. */
function fetchEvent(e: object) {
  const read = parseWith(HttpFetchEventSchema, e);
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

describe("the event a kind is of", () => {
  test("the kind's name before its first `:`", () => {
    expect(eventOfKind("http.fetch")).toBe("http.fetch");
    expect(eventOfKind("http.fetch:POST")).toBe("http.fetch");
    expect(eventOfKind("session.state:waiting:permission prompt")).toBe("session.state");
    expect(CUT_EVENT).toBe("http.fetch");
  });
});

describe("the cut of http.fetch", () => {
  test("a body past 4 KiB is cut to its head of 4 KiB, its size kept", () => {
    const body = `${"x".repeat(5000)}日本`;
    const cut = cutHttpFetch(fetchEvent({ url: "https://h/v1", init: { method: "POST", body } }));
    expect(EVENT_SAMPLE_BODY_MAX_BYTES).toBe(4096);
    expect(cut.event).toEqual({
      url: "https://h/v1",
      init: { method: "POST", body: "x".repeat(4096) },
    });
    expect(cut.truncated).toEqual({ "init.body": 5006 });
  });

  test("a multibyte body is cut on a character", () => {
    const body = "日".repeat(2000);
    const cut = cutHttpFetch(fetchEvent({ init: { body } }));
    // 1365 of them take 4095 bytes; the next would take the head past 4096.
    expect(cut.event.init.body).toBe("日".repeat(1365));
    expect(cut.truncated).toEqual({ "init.body": 6000 });
  });

  test("a body of 4 KiB or less is kept whole, and nothing is said cut", () => {
    for (const body of ["x".repeat(4096), "日".repeat(1365), ""]) {
      const e = fetchEvent({ init: { body } });
      expect(cutHttpFetch(e)).toEqual({ event: e, truncated: undefined });
    }
  });

  test("a body that is not text is kept as it is", () => {
    const e = fetchEvent({ init: { body: { parts: ["x".repeat(5000)] } } });
    expect(cutHttpFetch(e)).toEqual({ event: e, truncated: undefined });
  });

  test("the credential headers' values are hidden, whatever their case; the others kept", () => {
    const cut = cutHttpFetch(
      fetchEvent({
        init: {
          headers: {
            Authorization: "Bearer sk-secret",
            "x-api-key": "sk-secret",
            "Proxy-Authorization": "Basic secret",
            Cookie: "a=b",
            "set-cookie": "c=d",
            "content-type": "application/json",
            "x-app": "cli",
          },
        },
      }),
    );
    expect(cut.event.init.headers).toEqual({
      Authorization: "<redacted>",
      "x-api-key": "<redacted>",
      "Proxy-Authorization": "<redacted>",
      Cookie: "<redacted>",
      "set-cookie": "<redacted>",
      "content-type": "application/json",
      "x-app": "cli",
    });
    expect(JSON.stringify(cut.event)).not.toContain("secret");
  });

  test("headers as a list of pairs are hidden the same; of another shape, whole", () => {
    const pairs = cutHttpFetch(
      fetchEvent({
        init: {
          headers: [
            ["X-Api-Key", "sk-secret"],
            ["accept", "*/*"],
          ],
        },
      }),
    );
    expect(pairs.event.init.headers).toEqual([
      ["X-Api-Key", "<redacted>"],
      ["accept", "*/*"],
    ]);
    const odd = cutHttpFetch(fetchEvent({ init: { headers: "authorization: secret" } }));
    expect(odd.event.init.headers).toBe("<redacted>");
  });

  test("an event with no headers and a short body is kept as it is", () => {
    const e = fetchEvent({ url: "http://ccmsg/op", init: { method: "GET" } });
    expect(cutHttpFetch(e).event).toBe(e);
  });
});

describe("kindFileWrite", () => {
  const small = (n: number): number[] => Array.from({ length: n }, () => 100);

  test("lines that fit go after the file's", () => {
    expect(kindFileWrite([], small(3))).toEqual({ kind: "append", added: 3 });
    expect(kindFileWrite(small(7), small(3))).toEqual({ kind: "append", added: 3 });
  });

  test("past 10 lines the oldest go: the file is rewritten from the ones kept", () => {
    expect(kindFileWrite(small(10), small(1))).toEqual({
      kind: "rewrite",
      skip: 1,
      keep: 9,
      added: 1,
    });
    expect(kindFileWrite(small(8), small(5))).toEqual({
      kind: "rewrite",
      skip: 3,
      keep: 5,
      added: 5,
    });
  });

  test("past 2 MB the older go, but the 2 newest stay whatever their size", () => {
    const MBs = (n: number): number => n * MB;
    expect(kindFileWrite([MBs(1), MBs(1)], [MBs(1)])).toEqual({
      kind: "rewrite",
      skip: 1,
      keep: 1,
      added: 1,
    });
    // Two of 5 MB: the 2 newest, the new ones; nothing of the file.
    expect(kindFileWrite([100, 100], [MBs(5), MBs(5), MBs(5)])).toEqual({
      kind: "rewrite",
      skip: 2,
      keep: 0,
      added: 2,
    });
  });

  test("new lines past the rule alone are cut to the newest kept", () => {
    expect(kindFileWrite([], small(12))).toEqual({ kind: "append", added: 10 });
  });
});
