// The input box's textarea keeps the person's focus across the box's own
// controls (DR-0062 §3, §15, kawaz 2026-11-24): the btw / 後で pill, the
// attachments' ×, the 📎 and its file choice. On a phone, a focus that leaves
// the textarea puts the keyboard away and moves the screen, and the person is
// in the middle of writing.
//
// The controls do not take the focus at all, rather than taking it and giving
// it back (which puts the keyboard away and brings it out again): a press
// that starts on one while the textarea has the focus takes no default, so no
// focus moves (as the selection toolbar's buttons do, comment-quotes.tsx).
// A press from the keyboard (Tab to it, Enter / Space) or from assistive
// technology starts no pointer, and goes as before; a press while the
// textarea did not have the focus moves it as before, and not to the
// textarea. A filter box keeps its input's focus across its own controls (the
// save pill, the ×, the saved words) the same way (DR-0043 §9).
//
// The file choice is the system's own screen, which the focus leaves for
// whatever the page does. When it closes (a choice, or none), the textarea
// gets the focus and the caret it had back, if it had them when the choice
// opened.
//
// Tab and Shift+Tab in the FAB's box and the comment form stop at the
// textarea and the split button's chosen side alone, and go round between the
// two (kawaz 2026-11-30): the box's other controls (📎, the clipboard, md |
// source, effort, ✕, ...) take no Tab stop, and are pressed with a pointer as
// before.
import { createContext } from "preact";
import { useContext, useRef } from "preact/hooks";

/** The textarea of the input box a control is in (provided by the box). */
export type ComposeTextarea = { readonly current: HTMLTextAreaElement | null };

export const ComposeTextareaContext = createContext<ComposeTextarea | null>(null);

function focused(element: HTMLElement | null): boolean {
  return element !== null && element.ownerDocument.activeElement === element;
}

/** The capturing `onPointerDownCapture` / `onMouseDownCapture` of an input
 * box (the FAB's panel, the comment form): a press on any button of the box
 * while its textarea has the focus takes no default, so the focus stays and
 * a phone's keyboard stays out (kawaz 2026-12-01: a tap that takes the focus
 * puts the keyboard away and moves the screen, and the second tap of a double
 * tap then misses). It covers every button of the box at once, not only those
 * that ask (`useKeepsComposeFocus`), and mousedown too: iOS Safari moves the
 * focus on the mouse events it makes after a tap. A select, a text field and
 * a link are left alone (a select has to open, a field takes the caret). */
export function keepComposeFocusIn(textarea: ComposeTextarea): (event: Event) => void {
  return (event) => {
    if (!focused(textarea.current)) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("button") === null) return;
    event.preventDefault();
  };
}

/** The `onPointerDown` of a control beside a field that leaves the field's
 * focus where it is: while the field has it, the press takes no default. The
 * same holds for a filter box's own controls (FilterField.tsx). */
export function keepsFocusOf(field: {
  readonly current: HTMLElement | null;
}): (event: PointerEvent) => void {
  return (event) => {
    if (focused(field.current)) event.preventDefault();
  };
}

/** The box's own controls take no Tab stop: true in a box whose Tab goes
 * between its textarea and its send button (`tabWithinCompose`). */
export const ComposeTabCycleContext = createContext(false);

/** The `tabIndex` of a control of the box: -1 in a box whose Tab goes between
 * its textarea and its send button, the control's own elsewhere. */
export function useComposeControlTabIndex(): -1 | undefined {
  return useContext(ComposeTabCycleContext) ? -1 : undefined;
}

/** The `onKeyDown` of a box whose Tab stops are its textarea and its split
 * button's chosen side (SendSplitButton) alone: Tab and Shift+Tab move the
 * focus from one to the other, from anywhere else in the box to the first
 * (Tab) or the last (Shift+Tab). A stop that cannot take the focus now (the
 * side disabled, the textarea hidden under md) is passed over; the focus
 * stays in the box. */
export function tabWithinCompose(
  event: KeyboardEvent,
  box: HTMLElement,
  textarea: HTMLTextAreaElement | null,
): void {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.isComposing) return;
  event.preventDefault();
  const side = box.querySelector('.send-split > [aria-current="true"]');
  const stops = [textarea, side instanceof HTMLElement ? side : null].filter(
    (stop): stop is HTMLElement => stop !== null,
  );
  const count = stops.length;
  const at = stops.findIndex((stop) => focused(stop));
  const step = event.shiftKey ? -1 : 1;
  const first = at === -1 ? (event.shiftKey ? 0 : count - 1) : at;
  for (let n = 1; n <= count; n++) {
    const stop = stops[(((first + step * n) % count) + count) % count];
    if (stop === undefined || stop === stops[at]) continue;
    stop.focus();
    if (focused(stop)) return;
  }
}

const NO_TEXTAREA: ComposeTextarea = { current: null };

/** The `onPointerDown` of a control of the box that leaves the textarea's
 * focus where it is: while the textarea has it, the press takes no default. */
export function useKeepsComposeFocus(): (event: PointerEvent) => void {
  return keepsFocusOf(useContext(ComposeTextareaContext) ?? NO_TEXTAREA);
}

/** Around the system's file choice: `opening` notes whether the textarea had
 * the focus and where its caret was, `closed` (a choice made, or none) gives
 * them back. Called in that order for each choice. */
export function useComposeFocusAcrossChoice(): { opening: () => void; closed: () => void } {
  const textarea = useContext(ComposeTextareaContext);
  const held = useRef<{ start: number; end: number } | null>(null);
  return {
    opening: () => {
      const el = textarea?.current ?? null;
      held.current =
        el !== null && focused(el) ? { start: el.selectionStart, end: el.selectionEnd } : null;
    },
    closed: () => {
      const el = textarea?.current ?? null;
      const was = held.current;
      held.current = null;
      if (el === null || was === null) return;
      if (!focused(el)) el.focus({ preventScroll: true });
      el.setSelectionRange(was.start, was.end);
    },
  };
}
