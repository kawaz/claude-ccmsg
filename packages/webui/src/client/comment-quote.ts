// A quote a comment is made on inside a Timeline bubble (DR-0062 §2): the
// text chosen out of what the bubble draws, the characters around it, and
// finding it again in what is drawn now; and where the 💬 of a choice goes
// (§3).
//
// The text a bubble draws is the joined text of its drawn text, a line break
// between blocks (comment-quotes.tsx reads it out of the DOM). Offsets into
// it are hints only: a translation, a change of the markdown drawing or of
// the width changes the text, so a quote is found again by its characters.
//
// Pure, per DR-0005 §1, as comment-view.ts beside it.

/** How many characters before and after a choice a quote keeps: what the
 * block carries (`before` / `after`, DR-0062 §4), spaces folded. */
const AROUND_LENGTH = 30;

/** A choice made in a bubble's drawn text: the text chosen, the characters
 * around it (spaces folded, at most `AROUND_LENGTH` each), and where it is
 * in the drawn text. */
export interface QuoteChoice {
  text: string;
  before: string;
  after: string;
  start: number;
  end: number;
}

/** What a quote is found again by: its text, the characters around it, and
 * where it was (a hint). */
export interface QuoteKept {
  text: string;
  before?: string | undefined;
  after?: string | undefined;
  start?: number | undefined;
}

/** `text`'s characters as one sees them (a letter with its marks, an emoji
 * of several code points, is one). */
function charactersOf(text: string): string[] {
  return Array.from(new Intl.Segmenter().segment(text), (part) => part.segment);
}

function foldSpaces(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** The choice of `start`..`end` in `drawn`, its spaces at either end left
 * out. Null when nothing but spaces is chosen. */
export function choiceIn(drawn: string, start: number, end: number): QuoteChoice | null {
  let from = Math.max(0, Math.min(start, end));
  let to = Math.min(drawn.length, Math.max(start, end));
  while (from < to && /\s/.test(drawn.charAt(from))) from += 1;
  while (to > from && /\s/.test(drawn.charAt(to - 1))) to -= 1;
  if (from === to) return null;
  return {
    text: drawn.slice(from, to),
    // The spaces at the ends of what is drawn are not characters around it.
    before: charactersOf(foldSpaces(drawn.slice(0, from)).trimStart())
      .slice(-AROUND_LENGTH)
      .join(""),
    after: charactersOf(foldSpaces(drawn.slice(to)).trimEnd())
      .slice(0, AROUND_LENGTH)
      .join(""),
    start: from,
    end: to,
  };
}

/** `text` without its spaces, and where each character left was in it. */
function withoutSpaces(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (/\s/.test(char)) continue;
    out += char;
    at.push(i);
  }
  return { text: out, at };
}

function indexesOf(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) found.push(at);
  return found;
}

/** Where `quote` is in `drawn` now (DR-0062 §2, P20), spaces and line breaks
 * not counted (the drawing joins and breaks lines its own way): where its
 * text stands between the characters it stood between, or, when those
 * changed, where its text alone stands if it stands in one place only. Of
 * several places, the nearest to where it was. Null when it is nowhere, or
 * its text alone is in several places. */
export function findQuote(drawn: string, quote: QuoteKept): { start: number; end: number } | null {
  const hay = withoutSpaces(drawn);
  const text = withoutSpaces(quote.text).text;
  if (text === "") return null;
  const before = withoutSpaces(quote.before ?? "").text;
  const after = withoutSpaces(quote.after ?? "").text;
  let places = indexesOf(hay.text, before + text + after).map((at) => at + before.length);
  if (places.length === 0) {
    places = indexesOf(hay.text, text);
    if (places.length !== 1) return null;
  }
  const near = quote.start;
  const startOf = (place: number): number => hay.at[place] ?? 0;
  const place =
    near === undefined
      ? places[0]
      : places.reduce((best, at) =>
          Math.abs(startOf(at) - near) < Math.abs(startOf(best) - near) ? at : best,
        );
  if (place === undefined) return null;
  const last = hay.at[place + text.length - 1];
  if (last === undefined) return null;
  return { start: startOf(place), end: last + 1 };
}

/** A box on the page, as getBoundingClientRect gives it. */
export interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** The gap between a choice and the 💬 put by it, and between the 💬 and
 * the edges of what is seen. */
const GAP = 4;

/** Which end of a choice the person finished it at: its `end` (chosen going
 * down or right, the selection's focus after its anchor) or its `start`
 * (chosen going up or left). */
export type ChoiceEnd = "start" | "end";

/** Where the 💬 of a choice goes (DR-0062 §3): by the end the person
 * finished the choice at, outside it — under the line of its end when
 * finished there, above the line of its start when finished there — its
 * middle at that end's column. Kept inside what is seen (`seen`) when that
 * end is near or past its edges. When what floats over the page (`avoid`)
 * is there, at the other end instead. Null when none of the choice is seen,
 * or both ends are covered.
 * `choice` is the choice's boxes in the order of its text, as a Range's
 * getClientRects gives them for a choice that starts and ends inside text
 * (its first box where it starts, its last where it ends). `size` is the
 * button's side. */
export function choiceButtonPlace(input: {
  choice: readonly Box[];
  finishedAt: ChoiceEnd;
  seen: Box;
  avoid?: readonly Box[];
  size: number;
}): { left: number; top: number } | null {
  const { choice, seen, size } = input;
  const first = choice[0];
  const last = choice.at(-1);
  if (first === undefined || last === undefined) return null;
  if (!choice.some((box) => box.bottom > seen.top && box.top < seen.bottom)) return null;
  const inside = (value: number, low: number, high: number): number =>
    Math.max(low, Math.min(value, high));
  const placeAt = (end: ChoiceEnd): { left: number; top: number } => {
    const x = end === "end" ? last.right : first.left;
    const y = end === "end" ? last.bottom + GAP : first.top - GAP - size;
    return {
      left: inside(x - size / 2, seen.left + GAP, seen.right - GAP - size),
      top: inside(y, seen.top + GAP, seen.bottom - GAP - size),
    };
  };
  // Field by field: a DOMRect's fields are its prototype's, not its own.
  const covered = (at: { left: number; top: number }): boolean =>
    (input.avoid ?? []).some(
      (box) =>
        box.left < at.left + size &&
        box.right > at.left &&
        box.top < at.top + size &&
        box.bottom > at.top,
    );
  const ends: ChoiceEnd[] = input.finishedAt === "end" ? ["end", "start"] : ["start", "end"];
  for (const end of ends) {
    const at = placeAt(end);
    if (!covered(at)) return at;
  }
  return null;
}
