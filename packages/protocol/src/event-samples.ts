// The samples of the engine's events a session's hooks module keeps
// (DR-0070): for each kind of event, the latest few received, each whole,
// with the Claude Code version that raised it and when it was received. The
// module writes them to a file of the session's `$TMPDIR` and names the file
// to the daemon (`event_samples`), which folds them into the session's own
// file of samples under its state dir by the same rule.
//
// The hooks module bundles this file, so it imports nothing but valibot and
// the protocol files that import nothing else.
import * as v from "valibot";
import { JsonValueSchema } from "./json-value.ts";
import type { Output } from "./parse.ts";

/** The most samples a kind keeps. */
export const EVENT_SAMPLES_MAX_COUNT = 10;

/** How many bytes of samples a kind keeps, counted from the newest: the
 * sample that takes the total past it is dropped, and every older one. */
export const EVENT_SAMPLES_MAX_BYTES = 2 * 1024 * 1024;

/** How many of the newest samples of a kind are kept whatever their size. */
export const EVENT_SAMPLES_KEPT_NEWEST = 2;

/** One sample: the event as the engine raised it, read as JSON, with the
 * Claude Code version that raised it (absent when the engine did not say)
 * and when the module received it. */
export const EventSampleSchema = v.object({
  claude_code_version: v.optional(v.string()),
  received_at: v.pipe(v.string(), v.isoTimestamp()),
  event: JsonValueSchema,
});
export type EventSample = Output<typeof EventSampleSchema>;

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

/** How many bytes `text` takes as UTF-8. A lone surrogate counts 3, as its
 * replacement character is written. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** One sample's JSON text, from its event's JSON text: the size a kind's
 * samples are counted by, and what the file lists.
 *
 * Design rationale: built around the event's text rather than by
 * stringifying a sample object, so the event, which may be megabytes, is
 * turned into text once per write. */
export function eventSampleText(
  claudeCodeVersion: string | undefined,
  receivedAt: string,
  eventText: string,
): string {
  const version =
    claudeCodeVersion === undefined
      ? ""
      : `"claude_code_version":${JSON.stringify(claudeCodeVersion)},`;
  return `{${version}"received_at":${JSON.stringify(receivedAt)},"event":${eventText}}`;
}

/** A file of samples: `{ "kinds": { <kind>: [<sample>, ...] } }`, each
 * kind's samples newest first, the kinds in the order given. `samples` are
 * the samples' texts (eventSampleText). */
export function eventSamplesFileText(
  kinds: Iterable<readonly [kind: string, samples: readonly string[]]>,
): string {
  const parts: string[] = [];
  for (const [kind, samples] of kinds) {
    parts.push(`${JSON.stringify(kind)}:[${samples.join(",")}]`);
  }
  return `{"kinds":{${parts.join(",")}}}`;
}

/** The name of the file a session's hooks module writes its samples to, in
 * the session's `$TMPDIR`. */
export function eventSamplesTempName(sid: string): string {
  return `ccmsg-event-samples-${sid}.json`;
}

/** The file of samples the caller's hooks module wrote (session role only,
 * DR-0070): the daemon reads it and folds its samples into the session's. */
export const EventSamplesRequestSchema = v.object({
  op: v.literal("event_samples"),
  /** Where the module wrote the samples, absolute. */
  path: v.pipe(v.string(), v.startsWith("/", "Expected an absolute path")),
});
export type EventSamplesRequest = Output<typeof EventSamplesRequestSchema>;

export const EventSamplesResponseSchema = v.object({ ok: v.literal(true) });
export type EventSamplesResponse = Output<typeof EventSamplesResponseSchema>;
