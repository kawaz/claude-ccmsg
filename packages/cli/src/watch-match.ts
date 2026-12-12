// Which messages of a run the watch child tells (DR-0077 §4, 統括の判断
// 2026-12-11): `message.match`, as the module filled it in, applied to each
// message as it is cut, in its order.
//
// 1. `ignores`: a message whose text matches one anywhere is dropped whole.
//    It is not judged, nor added before or after another.
// 2. `masks`: the copy judged has every match of each made empty. The body
//    told stays as it came.
// 3. `scopes`: when there are any, every match of each in the masked copy,
//    by expression and then by place, joined by newlines, is the text
//    judged; a message none of them match is not selected.
// 4. `patterns`: when there are any, the message is selected only if one
//    matches the text judged (the module fills in `["."]` when there are
//    neither scopes nor patterns, so an empty message is not selected).
// 5. `changed`: the SHA-256 of the text judged, trimmed, is compared to that
//    of the message selected last (the start gives the one before the run);
//    the same is not selected.
// 6. `before`: a selected message brings up to that many messages before it,
//    of this run, none dropped and none already in a notice.
// 7. `after`: up to that many messages after a selected one are added to its
//    notice. One selected meanwhile joins the notice and counts them again.
//    Once the module says it closed the notice (`sent`), none is added.
//    With `after_in_read` (the module has no debounce wait), they are those
//    cut in the same read as it: at the read's end none more is added, and
//    the child says so (`after_end`), as it does once all were added.
//
// Each selected message has a group of its own (1 up, going on across the
// runs of a registration in the child, so no two of its runs share one); the messages
// after it carry it, and one selected while they are counted names the
// group it joins. The module writes `sent` with the last group of the notice
// it closed, which may reach the child after it went past that group: only
// a sent of the group being counted stops it (DR-0077 W24).
//
// A regular expression that never ends stops the child, not the module that
// asked it (統括の判断): that is why this is the child's.
import * as crypto from "node:crypto";
import type { WatchChildMatch, WatchPiece } from "@ccmsg/protocol";
import type { FinishedPiece } from "./watch-output.ts";

/** `match` with its regular expressions compiled: `masks` and `scopes` as
 * global ones (every match), the others not (a test of one match keeps no
 * state between messages). */
export interface CompiledMatch {
  readonly ignores: readonly RegExp[];
  readonly masks: readonly RegExp[];
  readonly scopes: readonly RegExp[];
  readonly patterns: readonly RegExp[];
  readonly changed: boolean;
  readonly before: number;
  readonly after: number;
  readonly afterInRead: boolean;
}

/** `match` compiled, or why not: the field and place of the first regular
 * expression `new RegExp(s, "v")` refuses. */
export function compileMatch(
  match: WatchChildMatch,
):
  | { readonly ok: true; readonly value: CompiledMatch }
  | { readonly ok: false; readonly error: string } {
  const compiled: Record<"ignores" | "masks" | "scopes" | "patterns", RegExp[]> = {
    ignores: [],
    masks: [],
    scopes: [],
    patterns: [],
  };
  for (const field of ["ignores", "masks", "scopes", "patterns"] as const) {
    const flags = field === "masks" || field === "scopes" ? "gv" : "v";
    for (const [i, source] of match[field].entries()) {
      try {
        compiled[field].push(new RegExp(source, flags));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        return {
          ok: false,
          error: `message.match.${field}[${String(i)}] は new RegExp(s, "v") にできない正規表現 (${JSON.stringify(source)}: ${why})`,
        };
      }
    }
  }
  return {
    ok: true,
    value: {
      ...compiled,
      changed: match.changed,
      before: match.before,
      after: match.after,
      afterInRead: match.after_in_read,
    },
  };
}

/** A message as it was cut, and when. */
export type CutMessage = FinishedPiece & { readonly at: number };

/** What a message comes to: selected, with its hash, the messages before it
 * that go with it, its group, and the group it joins (that of the one
 * selected before it, whose after were being counted); added after the
 * selected one of `group`, `last` when it is the last of their count; or
 * nothing (undefined). */
export type Selection =
  | {
      readonly kind: "message";
      readonly piece: WatchPiece;
      readonly hash: string;
      readonly before: readonly WatchPiece[];
      readonly group: number;
      readonly joins?: number;
    }
  | {
      readonly kind: "after";
      readonly piece: WatchPiece;
      readonly group: number;
      readonly last: boolean;
    };

/** The selection of one run's messages, in the order they are cut. */
export class MessageSelector {
  readonly #match: CompiledMatch;
  /** The hash of the text judged of the message selected last. */
  #lastHash: string | undefined;
  /** The messages since the last one in a notice, none dropped: the newest
   * `before` of them. */
  #held: WatchPiece[] = [];
  /** How many more messages go after the selected one. */
  #afterLeft = 0;
  /** The group of the message selected last. */
  #group: number;

  /** `lastGroup`: the last group the registration's runs before this one
   * gave (0 for none): this run's go on from it. */
  constructor(match: CompiledMatch, lastHash: string | undefined, lastGroup = 0) {
    this.#match = match;
    this.#lastHash = lastHash;
    this.#group = lastGroup;
  }

  /** The last group given, for the registration's next run to go on from. */
  get lastGroup(): number {
    return this.#group;
  }

  take(message: CutMessage): Selection | undefined {
    const { ignores, masks, scopes, patterns, changed, before, after } = this.#match;
    const piece: WatchPiece = { at: message.at, bytes: message.bytes, body: message.body };
    if (ignores.some((re) => re.test(message.text))) return undefined;
    const hash = this.#selectedHash(message.text, masks, scopes, patterns, changed);
    if (hash === undefined) {
      if (this.#afterLeft > 0) {
        this.#afterLeft--;
        return { kind: "after", piece, group: this.#group, last: this.#afterLeft === 0 };
      }
      if (before > 0) {
        this.#held.push(piece);
        if (this.#held.length > before) this.#held.shift();
      }
      return undefined;
    }
    this.#lastHash = hash;
    const joins = this.#afterLeft > 0 ? this.#group : undefined;
    const held = joins !== undefined ? [] : this.#held;
    this.#held = [];
    this.#afterLeft = after;
    this.#group++;
    return {
      kind: "message",
      piece,
      hash,
      before: held,
      group: this.#group,
      ...(joins !== undefined ? { joins } : {}),
    };
  }

  /** The module closed the notice whose last group is `group`: when that is
   * the group being added to, nothing more is added. */
  sent(group: number): void {
    if (group === this.#group) this.#afterLeft = 0;
  }

  /** The messages cut in one read were all taken. With `after_in_read`,
   * nothing more is added after the selected one: the group whose after
   * were being added then, or undefined when none were. */
  endRead(): number | undefined {
    if (!this.#match.afterInRead || this.#afterLeft === 0) return undefined;
    this.#afterLeft = 0;
    return this.#group;
  }

  /** The hash of the text judged when the message is selected, or undefined
   * when it is not. */
  #selectedHash(
    text: string,
    masks: readonly RegExp[],
    scopes: readonly RegExp[],
    patterns: readonly RegExp[],
    changed: boolean,
  ): string | undefined {
    let judged = text;
    for (const re of masks) judged = judged.replace(re, "");
    if (scopes.length > 0) {
      const parts: string[] = [];
      for (const re of scopes) for (const found of judged.matchAll(re)) parts.push(found[0]);
      if (parts.length === 0) return undefined;
      judged = parts.join("\n");
    }
    if (patterns.length > 0 && !patterns.some((re) => re.test(judged))) return undefined;
    const hash = crypto.createHash("sha256").update(judged.trim(), "utf8").digest("hex");
    if (changed && hash === this.#lastHash) return undefined;
    return hash;
  }
}
