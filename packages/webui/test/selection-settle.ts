// The wait of useQuotableSelection (SELECTION_SETTLE_MS after the last
// `selectionchange`) driven by hand: a test says when the selection has
// settled instead of waiting the time out. Only the timers of that length
// are held; every other timer runs as it does.
import { SELECTION_SETTLE_MS } from "../src/client/useQuotableSelection.ts";
import { stubGlobal } from "./helpers.ts";

export interface SelectionSettle {
  /** The selection has stayed as it is long enough: the waits held run. */
  settle: () => void;
  /** How many waits are held (a wait started again replaces the one before). */
  pending: () => number;
  /** Puts the timers back; call it in the test's afterEach. */
  restore: () => void;
}

/** Holds the selection's waits from now until `restore`. */
export function holdSelectionSettle(): SelectionSettle {
  const setReal = globalThis.setTimeout;
  const clearReal = globalThis.clearTimeout;
  const held = new Map<unknown, () => void>();
  const restoreSet = stubGlobal(
    "setTimeout",
    (run: () => void, ms?: number, ...rest: unknown[]): unknown => {
      if (ms !== SELECTION_SETTLE_MS) return setReal(run, ms, ...rest);
      const id = { held: "selection settle" };
      held.set(id, run);
      return id;
    },
  );
  const restoreClear = stubGlobal("clearTimeout", (id: Parameters<typeof clearTimeout>[0]) => {
    if (!held.delete(id)) clearReal(id);
  });
  return {
    settle: () => {
      const runs = [...held.values()];
      held.clear();
      for (const run of runs) run();
    },
    pending: () => held.size,
    restore: () => {
      restoreClear();
      restoreSet();
    },
  };
}
