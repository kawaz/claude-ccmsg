// The rule a kind's samples are kept by (DR-0070), which the hooks module and
// the daemon both apply: at most 10, from the newest until the sizes add up
// past 2 MB, but the 2 newest whatever their size. And the file's text, which
// reads back as the samples it was made from.
import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import {
  EVENT_SAMPLES_KEPT_NEWEST,
  EVENT_SAMPLES_MAX_BYTES,
  EVENT_SAMPLES_MAX_COUNT,
  EventSampleSchema,
  eventSampleText,
  eventSamplesFileText,
  keptSamples,
  utf8ByteLength,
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

const FileTextSchema = jsonText(
  v.object({ kinds: v.record(v.string(), v.array(EventSampleSchema)) }),
);

describe("the file of samples", () => {
  test("reads back as the samples it was made from, each kind newest first", () => {
    const at = "2026-12-01T07:00:00.000Z";
    const text = eventSamplesFileText([
      [
        "session.append:prompt",
        [
          eventSampleText("2.1.333", at, JSON.stringify({ door: "prompt", n: 2 })),
          eventSampleText("2.1.333", at, JSON.stringify({ door: "prompt", n: 1 })),
        ],
      ],
      ["turn.start", [eventSampleText(undefined, at, JSON.stringify({ text: '"quoted"' }))]],
    ]);
    expect(parseWith(FileTextSchema, text)).toEqual({
      ok: true,
      value: {
        kinds: {
          "session.append:prompt": [
            { claude_code_version: "2.1.333", received_at: at, event: { door: "prompt", n: 2 } },
            { claude_code_version: "2.1.333", received_at: at, event: { door: "prompt", n: 1 } },
          ],
          "turn.start": [{ received_at: at, event: { text: '"quoted"' } }],
        },
      },
    });
  });

  test("no kinds is an empty table", () => {
    expect(eventSamplesFileText([])).toBe('{"kinds":{}}');
  });

  test("a sample's received_at is an ISO timestamp", () => {
    const sample = { received_at: "yesterday", event: {} };
    expect(parseWith(EventSampleSchema, sample).ok).toBe(false);
  });
});
