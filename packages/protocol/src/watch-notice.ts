// The texts the module adds for a registration of the tool `watch` (DR-0077
// §5, §6, WT-Q14), read back off the transcript: the Status tab lists the
// notices the session was given by the registration's `description` (§12,
// WT-Q11), from the transcript's rows as it does every other item.
//
// What a text is is told by its first line, the mark, the sentence and a JSON
// of what it is about (watch.ts's writers). The sentences are taken from the
// writers themselves, so the reader cannot part from them. The texts the
// daemon makes for `owner: "cwd"` (§20) name no one registration and are not
// read as a notice.
//
// Not in watch.ts: the hooks module bundles that file, and the schemas here
// would go into its bundle with it.
import * as v from "valibot";
import { jsonText, type Output, parseWith } from "./parse.ts";
import {
  WATCH_NOTICE_MARK,
  WatchEndReasonSchema,
  watchEndText,
  watchFailureText,
  watchOutputText,
  watchRecoveryText,
} from "./watch.ts";
import { WatchIdSchema } from "./watch-child.ts";

/** What a notice is: of the command's output, of its failure, of its
 * recovery from it, or that the registration ended. */
export const WatchNoticeKindSchema = v.picklist(["output", "failure", "recovery", "end"]);
export type WatchNoticeKind = Output<typeof WatchNoticeKindSchema>;

/** A notice as its first line says it: of which registration, what it is,
 * and, for an end, why. */
export interface WatchNoticeHead {
  readonly id: string;
  readonly description: string;
  readonly kind: WatchNoticeKind;
  readonly reason?: Output<typeof WatchEndReasonSchema>;
}

/** The first line's sentence (what the text is) and the JSON after it. */
function splitHead(text: string): { sentence: string; about: string } | null {
  const newline = text.indexOf("\n");
  const head = newline === -1 ? text : text.slice(0, newline);
  const mark = `${WATCH_NOTICE_MARK} `;
  if (!head.startsWith(mark)) return null;
  // The sentences hold no brace: the JSON starts at the first one.
  const at = head.indexOf(" {", mark.length);
  if (at === -1) return null;
  return { sentence: head.slice(mark.length, at), about: head.slice(at + 1) };
}

/** Each kind by its sentence, as the writers write it. */
const KIND_BY_SENTENCE: ReadonlyMap<string, WatchNoticeKind> = new Map(
  (
    [
      [
        watchOutputText("w", "d", [
          { piece: { at: 0, bytes: 0, body: { text: "" } }, run: { startedAt: 0 } },
        ]),
        "output",
      ],
      [watchFailureText("w", "d", 1, { startedAt: 0 }, ""), "failure"],
      [watchRecoveryText("w", "d", 0), "recovery"],
      [watchEndText("w", "d", "abort"), "end"],
    ] as const
  ).flatMap(([text, kind]) => {
    const split = splitHead(text);
    return split === null ? [] : [[split.sentence, kind] as const];
  }),
);

const NoticeAboutTextSchema = jsonText(
  v.looseObject({
    id: WatchIdSchema,
    description: v.string(),
    reason: v.optional(WatchEndReasonSchema),
  }),
);

/** The notice `text` is, as its first line says it, or null when it is none
 * (another text, or one of the daemon's texts of a cwd's registrations). */
export function readWatchNotice(text: string): WatchNoticeHead | null {
  const split = splitHead(text);
  if (split === null) return null;
  const kind = KIND_BY_SENTENCE.get(split.sentence);
  if (kind === undefined) return null;
  const read = parseWith(NoticeAboutTextSchema, split.about);
  if (!read.ok) return null;
  const { id, description, reason } = read.value;
  return { id, description, kind, ...(kind === "end" && reason !== undefined ? { reason } : {}) };
}
