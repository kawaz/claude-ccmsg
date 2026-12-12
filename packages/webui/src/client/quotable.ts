// What a comment's quote can be chosen in (DR-0062 §3): an element marked
// `.quotable`, which says on itself what a comment on a quote in it is on
// (`data-quote-*`): a Timeline message (its row's uuid and the start of its
// text), a comment or reply (its cid), or a file the Files tab shows (the
// path a comment names it by, and the view). A choice of text inside one such
// element can be commented on; what it is on is read off the element.
import * as v from "valibot";

export const QUOTABLE_CLASS = "quotable";
export const QUOTABLE_SELECTOR = `.${QUOTABLE_CLASS}`;

/** What a comment on a quote in a `.quotable` element is on. */
export type QuotableOn =
  | { kind: "message"; uuid: string; msg_start_with: string }
  | { kind: "comment"; cid: string }
  | { kind: "file"; path: string; view: "source" | "preview" };

const NonEmpty = v.pipe(v.string(), v.nonEmpty());

/** The element's `data-quote-*` attributes, by their names without the
 * prefix. */
const QuotableDataSchema = v.variant("kind", [
  v.object({ kind: v.literal("message"), uuid: NonEmpty, start: v.string() }),
  v.object({ kind: v.literal("comment"), cid: NonEmpty }),
  v.object({
    kind: v.literal("file"),
    path: NonEmpty,
    view: v.picklist(["source", "preview"]),
  }),
]);

/** The attributes a `.quotable` element says what it is by. */
export function quotableAttributes(on: QuotableOn): Record<string, string> {
  switch (on.kind) {
    case "message":
      return {
        "data-quote-kind": on.kind,
        "data-quote-uuid": on.uuid,
        "data-quote-start": on.msg_start_with,
      };
    case "comment":
      return { "data-quote-kind": on.kind, "data-quote-cid": on.cid };
    case "file":
      return {
        "data-quote-kind": on.kind,
        "data-quote-path": on.path,
        "data-quote-view": on.view,
      };
  }
}

/** What the `.quotable` element `element` says a comment on a quote in it is
 * on. Null when it does not say (it is not one, or its attributes do not
 * read). */
export function quotableOnOf(element: Element): QuotableOn | null {
  const read = (name: string): string | undefined =>
    element.getAttribute(`data-quote-${name}`) ?? undefined;
  const parsed = v.safeParse(QuotableDataSchema, {
    kind: read("kind"),
    uuid: read("uuid"),
    start: read("start"),
    cid: read("cid"),
    path: read("path"),
    view: read("view"),
  });
  if (!parsed.success) return null;
  const data = parsed.output;
  switch (data.kind) {
    case "message":
      return { kind: "message", uuid: data.uuid, msg_start_with: data.start };
    case "comment":
      return { kind: "comment", cid: data.cid };
    case "file":
      return { kind: "file", path: data.path, view: data.view };
  }
}
