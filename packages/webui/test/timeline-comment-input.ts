// A session's Timeline mounted beside the session's input, as a session's
// screen has them (DR-0062 §3): a comment is written in the input's comment
// tab, which a bubble's 返信, an unsent comment's 編集 and a quote chosen open.
// What the screen holds of the session's comments (what the tab writes on, the
// item selected) is provided to both, as SessionView does. The tests of the
// Timeline's comments mount this and reach the input through the helpers here.
import { h, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import { SessionInputComposer } from "../src/client/components/SessionInputComposer.tsx";
import { useSessionCommentsState } from "../src/client/components/session-comments.ts";
import { SessionCommentsContext } from "../src/client/components/timeline/comment-context.ts";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { AgentRef } from "../src/client/locator.ts";
import { useStoreState } from "../src/client/useStore.ts";
import { instanceOf, stubGlobal } from "./helpers.ts";
import { SID } from "./timeline-harness.ts";

/** The Timeline of session `SID` (an agent's when `agent` is given) with the
 * session's input under one screen. `hasInput` false leaves the input out, as
 * the screen of a session that has ended does. */
export function TimelineWithInput({
  agent = null,
  hasInput = true,
}: {
  agent?: AgentRef | null;
  hasInput?: boolean;
}): ComponentChild {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  const comments = useSessionCommentsState("/repo", "/repo", hasInput);
  if (tree === undefined) return null;
  return h(
    SessionCommentsContext.Provider,
    { value: comments },
    h(
      "main",
      { class: "session-view" },
      h(Timeline, {
        key: SID,
        sid: SID,
        timeline: tree.timeline,
        search: tree.timelineSearch,
        sessionStatus: undefined,
        agent,
        active: true,
        visible: true,
      }),
      hasInput
        ? h(SessionInputComposer, { sid: SID, timelineAgentId: agent?.agentId ?? null })
        : null,
    ),
  );
}

/** The session's input panel under `root` while it is open, else null. */
export function inputPanelOf(root: HTMLElement): HTMLElement | null {
  const panel = root.querySelector('[role="dialog"][aria-label="セッションへの入力"]');
  return panel instanceof HTMLElement ? panel : null;
}

/** The session's input panel under `root`, open. */
export function inputPanel(root: HTMLElement): HTMLElement {
  return instanceOf(inputPanelOf(root), HTMLElement, "the session's input panel");
}

/** The closed input's FAB under `root`. */
export function inputFab(root: HTMLElement): HTMLButtonElement {
  return instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
}

/** The tab `name` (main, comment, agent) of the open panel under `root`: a
 * button while it can be pressed, a span while it cannot. Null when the
 * panel has no such tab. */
export function inputTab(
  root: HTMLElement,
  name: "main" | "comment" | "agent",
): HTMLElement | null {
  const tab = [
    ...inputPanel(root).querySelectorAll('[role="tablist"][aria-label="入力の種類"] [role="tab"]'),
  ].find((el) => (el.textContent ?? "").replace("💬", "").trim() === name);
  return tab instanceof HTMLElement ? tab : null;
}

/** The tab chosen in the open panel under `root`. */
export function chosenInputTab(root: HTMLElement): string | undefined {
  return inputPanel(root)
    .querySelector('[role="tablist"][aria-label="入力の種類"] [role="tab"][aria-selected="true"]')
    ?.textContent?.replace("💬", "")
    .trim();
}

/** The text of the comment being written in the open panel under `root`
 * (its comment tab is the one chosen). */
export function commentText(root: HTMLElement): HTMLTextAreaElement {
  return instanceOf(
    inputPanel(root).querySelector('textarea[aria-label="コメントの本文"]'),
    HTMLTextAreaElement,
    "the comment's text",
  );
}

/** The ✕ of the open panel under `root`. */
export function inputClose(root: HTMLElement): HTMLButtonElement {
  return instanceOf(
    inputPanel(root).querySelector('button[aria-label="入力欄を閉じる"]'),
    HTMLButtonElement,
    "✕",
  );
}

/** Why the comment was not kept or not sent, as the open panel under `root`
 * says it ("" when it says nothing). */
export function commentFailure(root: HTMLElement): string {
  return inputPanel(root).querySelector('[role="alert"]')?.textContent ?? "";
}

/** Chooses `words` in the text below `scope`, as a person's drag does, and
 * lets the page hear of it. What watches the selection reads it once it has
 * settled (useQuotableSelection): `HeldTimers.run` after this. */
export async function chooseText(scope: Element, words: string): Promise<void> {
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = node.nodeValue?.indexOf(words) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    await chooseRange(range);
    return;
  }
  throw new Error(`no ${words} below the scope`);
}

/** Makes `range` the page's selection (none when null), and lets the page
 * hear of it. */
export async function chooseRange(range: Range | null): Promise<void> {
  await act(() => {
    const selection = document.getSelection();
    selection?.removeAllRanges();
    if (range !== null) selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

/** Timers a test runs by hand, so that what waits for a time (the selection
 * settling, SELECTION_SETTLE_MS) runs when the test says, not after a wait. */
export interface HeldTimers {
  /** Runs every timer set and not cleared, in the order set, whatever its
   * delay, and lets what they render be drawn. */
  run: () => Promise<void>;
  /** Puts the runtime's timers back. */
  restore: () => void;
}

/** Holds every `setTimeout` from now until `restore`: none runs by itself. A
 * timer set before this is the runtime's, and is cleared as one. */
export function holdTimers(): HeldTimers {
  const realClear = clearTimeout;
  let next = 1;
  const waiting = new Map<number, () => void>();
  const restores = [
    stubGlobal("setTimeout", (run: () => void): number => {
      const id = next;
      next += 1;
      waiting.set(id, run);
      return id;
    }),
    stubGlobal("clearTimeout", (id: Parameters<typeof clearTimeout>[0]): void => {
      if (typeof id === "number" && waiting.delete(id)) return;
      realClear(id);
    }),
  ];
  return {
    run: () =>
      act(() => {
        const due = [...waiting.values()];
        waiting.clear();
        for (const run of due) run();
      }),
    restore: () => {
      for (const restore of restores.reverse()) restore();
    },
  };
}
