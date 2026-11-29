// This session's conversations with agy (DR-0066) in its Timeline: a run of
// the `agy` tool and a response appended back, each drawn as what an agent is
// told and answers is (AgentSendFold, a relay's AgentCard).
import { useEffect, useState } from "preact/hooks";
import { useApp } from "../../context.ts";
import { setBounded } from "../../bounded-map.ts";
import { agyName, agyRunOutcome, keptResponseBytes, type AgyNote } from "../../agy-note.ts";
import { type Segment } from "../../transcript-model.ts";
import { useCategoryOpen } from "./context.ts";
import { FoldGuide, FoldSummary } from "./folds.tsx";
import { AgentCard } from "./agents.tsx";
import { type TranslationAvailability } from "./translation.ts";

/** The model chip a new conversation's run shows: what the call named, with
 * its effort when it named one. */
function engineOf(model: string | null, effort: string | null): string | undefined {
  if (model === null) return undefined;
  return effort === null ? model : `${model}/${effort}`;
}

export function AgyRunFold({
  segment,
  ts,
  translationAvailability,
}: {
  segment: Extract<Segment, { kind: "agy-run" }>;
  ts: string | null;
  translationAvailability: TranslationAvailability;
}) {
  const [open, setOpen] = useCategoryOpen("agent");
  const outcome = agyRunOutcome(segment.result);
  const agyid = segment.call.agyid ?? (outcome.kind === "taken" ? outcome.agyid : null);
  const name = agyid === null ? "agy" : agyName(agyid);
  const title = [
    segment.call.agyid === null ? "新しい会話" : null,
    agyid,
    outcome.kind === "taken" ? `seq ${String(outcome.seq)}` : null,
    outcome.kind === "not-taken" ? `受け付けられなかった: ${outcome.text}` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <details
      class="tl-fold tl-agent-fold"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <FoldSummary
        ts={ts}
        label={`agy → ${name}`}
        open={open}
        decoration={{ kind: "agent", prefix: "agy", name, direction: "outbound" }}
      />
      <div class="tl-guided">
        <FoldGuide />
        <AgentCard
          name={name}
          direction="outbound"
          model={engineOf(segment.call.model, segment.call.effort)}
          title={title}
          body={segment.call.prompt}
          ts={ts}
          translationAvailability={translationAvailability}
        />
      </div>
    </details>
  );
}

/** A response the daemon kept in its file, read by its conversation and seq:
 * the text, or why it could not be read. */
type KeptResponse = { kind: "text"; text: string } | { kind: "failed"; reason: string };

/** Responses read whole, by `<agyid>|<seq>`. A kept response does not change
 * once written, so a read one is not read again; a failed one is read again
 * on the bubble's next mount. */
const KEPT_RESPONSES = new Map<string, KeptResponse | Promise<void>>();
const KEPT_RESPONSES_MAX_ENTRIES = 64;

/** The whole text of the response `note` names by its file, read from the
 * daemon (`agy_response_read`) on the bubble's mount: undefined while it is
 * read, and for a note whose response is its text. */
function useKeptResponse(note: AgyNote): KeptResponse | undefined {
  const { ws } = useApp();
  const [, settled] = useState(0);
  const kept = note.response !== null && keptResponseBytes(note.response) !== null;
  const seq = kept ? note.seq : null;
  const key = seq === null ? null : `${note.agyid}|${String(seq)}`;
  useEffect(() => {
    if (key === null || seq === null) return;
    let live = true;
    const onSettle = () => {
      if (live) settled((n) => n + 1);
    };
    const cached = KEPT_RESPONSES.get(key);
    if (cached instanceof Promise) {
      void cached.then(onSettle);
    } else if (cached === undefined || cached.kind === "failed") {
      const reading = ws.agyResponseRead(note.agyid, seq).then(
        (reply) => {
          setBounded(
            KEPT_RESPONSES,
            key,
            reply.ok
              ? { kind: "text", text: reply.text }
              : { kind: "failed", reason: reply.error.msg },
            KEPT_RESPONSES_MAX_ENTRIES,
          );
        },
        (error: unknown) => {
          setBounded(
            KEPT_RESPONSES,
            key,
            { kind: "failed", reason: String(error) },
            KEPT_RESPONSES_MAX_ENTRIES,
          );
        },
      );
      setBounded(KEPT_RESPONSES, key, reading, KEPT_RESPONSES_MAX_ENTRIES);
      void reading.then(onSettle);
    }
    return () => {
      live = false;
    };
  }, [key, seq, note.agyid, ws]);
  if (key === null) return undefined;
  const entry = KEPT_RESPONSES.get(key);
  return entry === undefined || entry instanceof Promise ? undefined : entry;
}

/** The body a response's bubble shows: the response (read whole when it was
 * kept in a file), else the error, else the note as written. */
function responseBody(note: AgyNote, kept: KeptResponse | undefined): string {
  const response = note.response;
  if (response === null) return note.error ?? note.body;
  const bytes = keptResponseBytes(response);
  if (bytes === null) return response;
  if (kept === undefined) return `${String(bytes)} bytes の応答を読み込み中…`;
  if (kept.kind === "text") return kept.text;
  return `${response}\n\n(全文を読めなかった: ${kept.reason})`;
}

export function AgyResponseFold({
  segment,
  ts,
  translationAvailability,
}: {
  segment: Extract<Segment, { kind: "agy-response" }>;
  ts: string | null;
  translationAvailability: TranslationAvailability;
}) {
  const [open, setOpen] = useCategoryOpen("agent");
  const { note } = segment;
  const kept = useKeptResponse(note);
  const name = agyName(note.agyid);
  const title = [
    note.agyid,
    note.seq === null ? null : `seq ${String(note.seq)}`,
    note.status,
    note.response !== null && note.error !== null ? note.error : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <details
      class="tl-fold tl-agent-fold"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <FoldSummary
        ts={ts}
        label={`agy ← ${name}`}
        open={open}
        decoration={{ kind: "agent", prefix: "agy", name, direction: "inbound" }}
      />
      <div class="tl-guided">
        <FoldGuide />
        <AgentCard
          name={name}
          direction="inbound"
          title={title}
          body={responseBody(note, kept)}
          ts={ts}
          translationAvailability={translationAvailability}
        />
      </div>
    </details>
  );
}
