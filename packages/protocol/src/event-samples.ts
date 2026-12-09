// The samples of the engine's events (DR-0070): for each kind of event, the
// latest few received, with the Claude Code version that raised it and when
// it was received. They are kept per session, in a directory
// `<stateDir>/sessions/<sid>.event-samples/` with one file of JSON lines per
// kind, each line one sample, oldest first. The hooks module writes them
// there itself; the daemon writes those an older module names to it
// (`event_samples`), and turns the files of the samples it kept before
// (`<sid>.event-samples.json`, one JSON of every kind) into the same. Both
// write by the rules of this file: the file a kind goes to, the line of a
// sample (http.fetch's body cut, its credentials hidden), and which lines a
// file keeps.
//
// The hooks module bundles this file, so it imports nothing but valibot and
// the protocol files that import nothing else.
import * as v from "valibot";
import { JsonValueSchema } from "./json-value.ts";
import { type Output, parseWith } from "./parse.ts";

/** The most samples a kind keeps. */
export const EVENT_SAMPLES_MAX_COUNT = 10;

/** How many bytes of samples a kind keeps, counted from the newest: the
 * sample that takes the total past it is dropped, and every older one. */
export const EVENT_SAMPLES_MAX_BYTES = 2 * 1024 * 1024;

/** How many of the newest samples of a kind are kept whatever their size. */
export const EVENT_SAMPLES_KEPT_NEWEST = 2;

/** One sample as an older hooks module writes it to the file it names to the
 * daemon, and as the daemon kept them before (`<sid>.event-samples.json`):
 * the event as the engine raised it, read as JSON, with the Claude Code
 * version that raised it (absent when the engine did not say) and when the
 * module received it. */
export const EventSampleSchema = v.object({
  claude_code_version: v.optional(v.string()),
  received_at: v.pipe(v.string(), v.isoTimestamp()),
  event: JsonValueSchema,
});
export type EventSample = Output<typeof EventSampleSchema>;

/** One line of a kind's file: a sample with the kind it is of (kinds whose
 * names differ only in the characters a file name replaces share a file),
 * and, when a part of the event was cut, the parts cut with the
 * UTF-8 size each had (`truncated`, by its path in the event). */
export const EventSampleLineSchema = v.object({
  kind: v.string(),
  claude_code_version: v.optional(v.string()),
  received_at: v.pipe(v.string(), v.isoTimestamp()),
  truncated: v.optional(v.record(v.string(), v.number())),
  event: JsonValueSchema,
});
export type EventSampleLine = Output<typeof EventSampleLineSchema>;

/** The samples to keep of one kind, given newest first: at most
 * EVENT_SAMPLES_MAX_COUNT, and from the newest until the sizes
 * (`bytesOf`) add up past EVENT_SAMPLES_MAX_BYTES, but the
 * EVENT_SAMPLES_KEPT_NEWEST newest whatever their size. Two samples of 5 MB
 * keep both (10 MB) and nothing older. */
export function keptSamples<T>(newestFirst: readonly T[], bytesOf: (sample: T) => number): T[] {
  const kept: T[] = [];
  let total = 0;
  for (const sample of newestFirst) {
    if (kept.length >= EVENT_SAMPLES_MAX_COUNT) break;
    total += bytesOf(sample);
    if (kept.length >= EVENT_SAMPLES_KEPT_NEWEST && total > EVENT_SAMPLES_MAX_BYTES) break;
    kept.push(sample);
  }
  return kept;
}

/** The UTF-8 size of the character of `text` at `i`, and how many code
 * units it takes. A lone surrogate counts 3, as its replacement character is
 * written. */
function utf8CharAt(text: string, i: number): { bytes: number; units: number } {
  const code = text.charCodeAt(i);
  if (code < 0x80) return { bytes: 1, units: 1 };
  if (code < 0x800) return { bytes: 2, units: 1 };
  if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
    const low = text.charCodeAt(i + 1);
    if (low >= 0xdc00 && low <= 0xdfff) return { bytes: 4, units: 2 };
  }
  return { bytes: 3, units: 1 };
}

/** How many bytes `text` takes as UTF-8. A lone surrogate counts 3, as its
 * replacement character is written. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length;) {
    const char = utf8CharAt(text, i);
    bytes += char.bytes;
    i += char.units;
  }
  return bytes;
}

/** The head of `text` that takes at most `maxBytes` bytes as UTF-8, a
 * character never split. */
export function utf8Head(text: string, maxBytes: number): string {
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const char = utf8CharAt(text, i);
    if (bytes + char.bytes > maxBytes) break;
    bytes += char.bytes;
    i += char.units;
  }
  return text.slice(0, i);
}

/** The directory of a session's samples, under `<stateDir>/sessions/`. */
export function eventSamplesDirName(sid: string): string {
  return `${sid}.event-samples`;
}

/** The file of a kind's samples in the session's directory: the kind with
 * every character but `[A-Za-z0-9._-]` replaced by `_`, and `.jsonl`
 * (`classic.PostToolUse:Edit` goes to `classic.PostToolUse_Edit.jsonl`). The
 * name never holds a space, a quote, a slash or a character a shell
 * expands. */
export function eventSamplesKindFile(kind: string): string {
  return `${kind.replace(/[^A-Za-z0-9._-]/gu, "_")}.jsonl`;
}

/** The event a kind is of: a kind is the event's name, or the name and what
 * tells the event's shapes apart after a `:` (`tool.call:Bash`). An event's
 * name has no `:`. */
export function eventOfKind(kind: string): string {
  const sep = kind.indexOf(":");
  return sep < 0 ? kind : kind.slice(0, sep);
}

/** The event whose samples are cut before they are kept: http.fetch, the
 * requests the engine sends, whose body is the whole conversation (a sample
 * of 10 MB was seen) and whose headers carry the credentials. */
export const CUT_EVENT = "http.fetch";

/** How much of an http.fetch body is kept, in UTF-8 bytes. The samples are
 * for the event's shape, which the head of the body shows. */
export const EVENT_SAMPLE_BODY_MAX_BYTES = 4 * 1024;

/** The headers of an http.fetch whose values are hidden, in lower case: a
 * header's name is matched whatever its case. */
export const EVENT_SAMPLE_HIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "set-cookie",
]);

/** What a hidden header's value is written as. Its length is not kept. */
export const HIDDEN_HEADER_VALUE = "<redacted>";

/** An http.fetch event, as far as its cut reads it: the request's `init`,
 * with its body and its headers of whatever shape. */
export const HttpFetchEventSchema = v.looseObject({
  init: v.looseObject({
    body: v.optional(v.unknown()),
    headers: v.optional(v.unknown()),
  }),
});
export type HttpFetchEvent = Output<typeof HttpFetchEventSchema>;

/** Headers as a table, or as a list of name and value pairs. */
const HeaderTableSchema = v.record(v.string(), v.unknown());
const HeaderPairsSchema = v.array(v.tuple([v.string(), v.unknown()]));

function hiddenHeader(name: string): boolean {
  return EVENT_SAMPLE_HIDDEN_HEADERS.has(name.toLowerCase());
}

/** An http.fetch event as it is kept: its body, when text, cut to its head
 * (`truncated` has the size it had, by the path `init.body`), and the values
 * of its credential headers hidden. Headers of a shape other than a table or
 * a list of pairs are hidden whole. */
export function cutHttpFetch(e: HttpFetchEvent): {
  event: HttpFetchEvent;
  truncated: Record<string, number> | undefined;
} {
  const { body, headers } = e.init;
  let init: HttpFetchEvent["init"] = e.init;
  let truncated: Record<string, number> | undefined;
  // A text of n code units takes at most 3n bytes: a short one is not counted.
  if (typeof body === "string" && body.length * 3 > EVENT_SAMPLE_BODY_MAX_BYTES) {
    const bytes = utf8ByteLength(body);
    if (bytes > EVENT_SAMPLE_BODY_MAX_BYTES) {
      init = { ...init, body: utf8Head(body, EVENT_SAMPLE_BODY_MAX_BYTES) };
      truncated = { "init.body": bytes };
    }
  }
  if (headers !== undefined) {
    const pairs = parseWith(HeaderPairsSchema, headers);
    const table = parseWith(HeaderTableSchema, headers);
    const hidden = pairs.ok
      ? pairs.value.map(([name, value]) => [name, hiddenHeader(name) ? HIDDEN_HEADER_VALUE : value])
      : table.ok
        ? Object.fromEntries(
            Object.entries(table.value).map(([name, value]) => [
              name,
              hiddenHeader(name) ? HIDDEN_HEADER_VALUE : value,
            ]),
          )
        : HIDDEN_HEADER_VALUE;
    init = { ...init, headers: hidden };
  }
  return { event: init === e.init ? e : { ...e, init }, truncated };
}

/** One sample's line (without its newline), from its event's JSON text: its
 * size is what a kind's file is kept by.
 *
 * Design rationale: built around the event's text rather than by
 * stringifying a line object, so the event, which may be megabytes, is
 * turned into text once. */
export function eventSampleLineText(
  kind: string,
  claudeCodeVersion: string | undefined,
  receivedAt: string,
  truncated: Readonly<Record<string, number>> | undefined,
  eventText: string,
): string {
  const version =
    claudeCodeVersion === undefined
      ? ""
      : `"claude_code_version":${JSON.stringify(claudeCodeVersion)},`;
  const cut = truncated === undefined ? "" : `"truncated":${JSON.stringify(truncated)},`;
  return `{"kind":${JSON.stringify(kind)},${version}"received_at":${JSON.stringify(receivedAt)},${cut}"event":${eventText}}`;
}

/** How a kind's file is written to take new lines.
 *
 * - `append`: the newest `added` of the new lines go after the file's lines
 * - `rewrite`: the file becomes `keep` of its lines from the `skip`th
 *   (0-based) on, then the newest `added` of the new lines; written to a file
 *   that then replaces it */
export type KindFileWrite =
  | { readonly kind: "append"; readonly added: number }
  | {
      readonly kind: "rewrite";
      readonly skip: number;
      readonly keep: number;
      readonly added: number;
    };

/** How a kind's file takes new lines of the sizes `added` (UTF-8 bytes
 * without the newline, oldest first): by the keeping rule (keptSamples) over
 * the file's lines (`held`, their sizes, oldest first) and the new ones
 * together, from the count of the lines and their sizes, no line read as
 * JSON. A file that keeps every line it has is appended to; one that drops
 * any is rewritten. The file is the unit: kinds that share a file are kept
 * as one. */
export function kindFileWrite(held: readonly number[], added: readonly number[]): KindFileWrite {
  const newestFirst = [...held, ...added].reverse();
  const kept = keptSamples(newestFirst, (bytes) => bytes).length;
  const keptAdded = Math.min(kept, added.length);
  const keep = kept - keptAdded;
  const skip = held.length - keep;
  return skip === 0
    ? { kind: "append", added: keptAdded }
    : { kind: "rewrite", skip, keep, added: keptAdded };
}

/** The file of samples the caller's hooks module wrote (session role only):
 * the daemon reads it and keeps its samples in the session's directory. Only
 * a hooks module of an older version sends it (DR-0070 §6). */
export const EventSamplesRequestSchema = v.object({
  op: v.literal("event_samples"),
  /** Where the module wrote the samples, absolute. */
  path: v.pipe(v.string(), v.startsWith("/", "Expected an absolute path")),
});
export type EventSamplesRequest = Output<typeof EventSamplesRequestSchema>;

export const EventSamplesResponseSchema = v.object({ ok: v.literal(true) });
export type EventSamplesResponse = Output<typeof EventSamplesResponseSchema>;
