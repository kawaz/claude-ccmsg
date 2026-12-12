// Comments on a quote in a file the Files tab shows (DR-0062 §2, §3, §12,
// P20, P26, P31): the comment a choice made in the file's source or its
// markdown preview is written as (fileQuoteOf), and the comments on the file
// found again in what it holds now, highlighted, with a 💬 after each
// (FileQuoteMarks).
//
// What a view draws for a quote: the source's is the file's content, one
// `.viewer-line` a line (its `.viewer-text`; the line numbers are not read);
// the preview's is the joined text of the markdown drawn (as a Timeline
// bubble's, comment-quotes.tsx), each block marked with its lines in the
// source (MarkdownView's `sourceLines`). The view's element is `.quotable`
// (quotable.ts), saying the path a comment names the file by and the view.
//
// The read view only: the 編集 mode (TextFileEditor) is another component,
// whose text is the person's unsaved one, so no comment is made there.
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { rememberedTimelinePosition } from "../navigation.ts";
import { timelineHref } from "../locator.ts";
import type { CommentAnchor, CommentRecord, FileAnchor } from "@ccmsg/protocol";
import { commentSelectionKey } from "../comment-view.ts";
import {
  findPreviewQuote,
  findSourceQuote,
  lineStartsOf,
  previewQuoteOf,
  sourceQuoteOf,
  type PreviewPiece,
} from "../file-comment.ts";
import { mdSourceLinesOf } from "../md-source-lines.ts";
import { scrollBehaviorFor } from "../scroll-motion.ts";
import { useStoreState } from "../useStore.ts";
import { useApp } from "../context.ts";
import type { QuotableOn } from "../quotable.ts";
import {
  SessionCommentsContext,
  writtenAnchorOf,
  type CommentOn,
} from "./timeline/comment-context.ts";
import {
  boxesOf,
  drawnTextOfAll,
  offsetAt,
  quoteKeyOf,
  rangeIn,
  sameMarks,
  setQuoteRanges,
  setWritingRange,
  type DrawnText,
  type QuotableChoice,
  type QuoteMark,
} from "./timeline/comment-quotes.tsx";

export type FileView = FileAnchor["view"];

const NO_RECORDS: ReadonlyMap<string, CommentRecord> = new Map();

/** The session's comments, as the store holds them. */
function useSessionRecords(sid: string): ReadonlyMap<string, CommentRecord> {
  const { store } = useApp();
  return useStoreState(store, (s) => s.comments.get(sid)) ?? NO_RECORDS;
}

/** What the source view `region` (the viewer's `<pre>`) draws: the file's
 * `content`, each line's text nodes at their place in it. */
function sourceDrawnOf(region: Element, content: string): DrawnText {
  const starts = lineStartsOf(content);
  const pieces: DrawnText["pieces"] = [];
  const lines = region.querySelectorAll(":scope > .viewer-line > .viewer-text");
  lines.forEach((line, index) => {
    let at = starts[index];
    if (at === undefined) return;
    const walker = region.ownerDocument.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (!(node instanceof Text)) continue;
      pieces.push({ node, start: at });
      at += node.data.length;
    }
  });
  return { text: content, pieces };
}

/** The pieces of a preview's drawn text with the lines in the source of the
 * innermost block each is in (mdSourceLinesOf). A piece in no block is left
 * out. */
function previewPiecesOf(region: Element, drawn: DrawnText): PreviewPiece[] {
  const pieces: PreviewPiece[] = [];
  for (const piece of drawn.pieces) {
    const lines = mdSourceLinesOf(piece.node, region);
    if (lines !== null) pieces.push({ start: piece.start, ...lines });
  }
  return pieces;
}

/** What `region` (the `view` of the file `content`) draws, and where a
 * quote kept of it is in that now. */
function viewOf(
  region: Element,
  view: FileView,
  content: string,
): {
  drawn: DrawnText;
  find: (anchor: FileAnchor) => { start: number; end: number } | null;
  quoteOf: (start: number, end: number) => ReturnType<typeof sourceQuoteOf>;
} {
  if (view === "source") {
    const drawn = sourceDrawnOf(region, content);
    return {
      drawn,
      find: (anchor) => findSourceQuote(content, anchor),
      quoteOf: (start, end) => sourceQuoteOf(content, start, end),
    };
  }
  const drawn = drawnTextOfAll(region);
  const pieces = previewPiecesOf(region, drawn);
  return {
    drawn,
    find: (anchor) => findPreviewQuote(drawn.text, pieces, anchor),
    quoteOf: (start, end) => previewQuoteOf(drawn.text, start, end, pieces, content),
  };
}

/** Where on the page a quote's 💬 goes (P31): in the preview, the top right
 * corner of the quote's last line (in the gap between the lines, as in a
 * Timeline bubble); in the source, whose lines have no gap between them,
 * after the end of the text of the quote's last line, on that line (it hides
 * no character of the file). Null when the quote has no box. */
function markPlaceOf(view: FileView, range: Range): { left: number; top: number } | null {
  const last = boxesOf(range).at(-1);
  if (last === undefined) return null;
  if (view === "preview") return { left: last.right, top: last.top };
  const lineText = range.endContainer.parentElement
    ?.closest(".viewer-line")
    ?.querySelector(".viewer-text")
    ?.getBoundingClientRect();
  return { left: Math.max(last.right, lineText?.right ?? last.right), top: last.top };
}

/** The quote in the file `path` (as a comment names it) shown as `view`
 * that a comment on `anchor` is on. Null when it is on none of it. */
function quoteOnFile(anchor: CommentAnchor, path: string, view: FileView): FileAnchor | null {
  return anchor.kind === "file" && anchor.path === path && anchor.view === view ? anchor : null;
}

/** The comments on the file `path` (as a comment names it) made in `view`. */
function quotesOnFile(
  records: ReadonlyMap<string, CommentRecord>,
  path: string,
  view: FileView,
): Array<{ cid: string; anchor: FileAnchor }> {
  const quotes: Array<{ cid: string; anchor: FileAnchor }> = [];
  for (const record of records.values()) {
    if (record.author !== "user") continue;
    const anchor = quoteOnFile(record.anchor, path, view);
    if (anchor !== null) quotes.push({ cid: record.cid, anchor });
  }
  return quotes;
}

/** The comments on the file `path` shown as `view` in `region` (DR-0062 §12,
 * P20, P31): found again by their characters in what the file holds now,
 * highlighted (the `ccmsg-comment` highlight the Timeline's kept quotes are
 * painted with), and a 💬 at the top right corner of the last line of each,
 * in a layer of its own in the region that holds no text. Found again when
 * the region changes size or what it draws changes (the source's coloring
 * that comes late, the search's marks, a fold opened). A comment not found
 * has no mark, and the 💬 filter says its place is gone. Pressing a 💬 goes
 * to the 💬 filter with that comment selected. The comment Files is asked to
 * show (「コメントした場所へ」) is brought into view once found, a short
 * smooth move (the person asked for it).
 *
 * While the input's comment tab writes on a quote in this view of the file
 * (the choice is gone once the input takes the focus), that quote is found
 * again and painted under the highlight of what is written on, as the
 * Timeline's QuoteMarks does: no
 * 💬, never reported lost, gone when the tab lets go of it or takes another
 * target. */
export function FileQuoteMarks({
  sid,
  region,
  view,
  content,
  path,
}: {
  sid: string;
  region: Element;
  view: FileView;
  content: string;
  path: string;
}) {
  const host = useContext(SessionCommentsContext);
  const records = useSessionRecords(sid);
  const quotes = useMemo(() => quotesOnFile(records, path, view), [records, path, view]);
  const writtenAnchor = writtenAnchorOf(host?.writing);
  const composing = useMemo(
    () => (writtenAnchor === undefined ? null : quoteOnFile(writtenAnchor, path, view)),
    [writtenAnchor, path, view],
  );
  const watched = quotes.length > 0 || composing !== null;
  const [marks, setMarks] = useState<QuoteMark[]>([]);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const report = host?.reportLostFile;
  const reveal = host?.reveal ?? null;
  const revealFile = host?.revealFile;
  useLayoutEffect(() => {
    const doc = region.ownerDocument;
    let scheduled = false;
    let gone = false;
    const place = () => {
      scheduled = false;
      if (gone) return;
      const { drawn, find } = viewOf(region, view, content);
      const box = region.getBoundingClientRect();
      const found: QuoteMark[] = [];
      const ranges: Range[] = [];
      const lost: string[] = [];
      for (const { cid, anchor } of quotes) {
        const at = find(anchor);
        const range = at === null ? null : rangeIn(drawn, at.start, at.end);
        if (range === null) {
          lost.push(cid);
          continue;
        }
        ranges.push(range);
        // A quote in a folded section of the preview is not drawn: no mark.
        const holder = range.startContainer.parentElement;
        if (holder?.checkVisibility?.() !== false) {
          const at = markPlaceOf(view, range);
          // The layer scrolls with what the region holds.
          found.push({
            cid,
            left:
              at === null
                ? 0
                : Math.round(at.left - box.left - region.clientLeft + region.scrollLeft),
            top:
              at === null ? 0 : Math.round(at.top - box.top - region.clientTop + region.scrollTop),
          });
        }
        if (reveal?.value === cid) {
          revealFile?.(null);
          range.startContainer.parentElement?.scrollIntoView({
            block: "center",
            behavior: scrollBehaviorFor("user"),
          });
        }
      }
      if (reveal !== null && lost.includes(reveal.value)) revealFile?.(null);
      const composingAt = composing === null ? null : find(composing);
      const composingRange =
        composingAt === null ? null : rangeIn(drawn, composingAt.start, composingAt.end);
      setQuoteRanges(region, ranges);
      setWritingRange(region, composingRange);
      setMarks((before) => (sameMarks(before, found) ? before : found));
      report?.(region, lost);
    };
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(place);
    };
    place();
    const win = doc.defaultView;
    const resized =
      !watched || win?.ResizeObserver === undefined
        ? null
        : new win.ResizeObserver(() => schedule());
    resized?.observe(region);
    // The marks' own layer changes with them: not a change of what is drawn.
    const changed =
      !watched || win?.MutationObserver === undefined
        ? null
        : new win.MutationObserver((changes) => {
            const layer = layerRef.current;
            if (changes.some((change) => layer === null || !layer.contains(change.target))) {
              schedule();
            }
          });
    changed?.observe(region, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => {
      gone = true;
      resized?.disconnect();
      changed?.disconnect();
      setQuoteRanges(region, []);
      setWritingRange(region, null);
      report?.(region, null);
    };
  }, [region, view, content, quotes, composing, watched, report, reveal, revealFile]);
  if (host === null || quotes.length === 0) return null;
  return (
    <div
      class={`tl-comment-quote-marks${view === "source" ? " file-quote-marks-line" : ""}`}
      ref={layerRef}
    >
      {marks.map((mark) => (
        <a
          key={mark.cid}
          class="tl-comment-quote-mark"
          href={timelineHref(sid, rememberedTimelinePosition(sid), "comment")}
          aria-label={`コメント ${mark.cid} — 押すとこのコメントを 💬 のフィルタで表示`}
          title={`コメント ${mark.cid}`}
          style={{
            left: `${String(mark.left)}px`,
            top: `${String(mark.top)}px`,
          }}
          onClick={() => host.select(commentSelectionKey(mark.cid))}
        />
      ))}
    </div>
  );
}

/** The comment the choice `choice`, made in the view of a file whose
 * `.quotable` element says `on`, is written as (DR-0062 §2, P9): on a quote
 * in the file (its path, the view, the text and what is around it, its lines
 * and column), read in the file's `content`. Null when the choice holds
 * nothing the view draws. */
export function fileQuoteOf(
  choice: QuotableChoice,
  on: Extract<QuotableOn, { kind: "file" }>,
  content: string,
): CommentOn | null {
  const { quotable, range } = choice;
  const { drawn, quoteOf } = viewOf(quotable, on.view, content);
  const quote = quoteOf(
    offsetAt(drawn, range.startContainer, range.startOffset),
    offsetAt(drawn, range.endContainer, range.endOffset),
  );
  if (quote === null) return null;
  return {
    key: quoteKeyOf(`f:${on.path}`),
    anchor: { kind: "file", path: on.path, view: on.view, ...quote },
  };
}
