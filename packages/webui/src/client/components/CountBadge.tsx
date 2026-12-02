// A count laid over what it is about (DR-0050 §3): the content (an emoji, an
// icon) in a box with no padding, as wide as the content written as text, and
// the count in a small red counter whose right and bottom edges are the right
// and bottom edges of the drawn picture, inside it. The browser alone knows
// where it draws the picture in the box, so the counter's place is measured
// in the page (count-badge-place.ts) and handed to app.css as
// `--count-badge-right` / `--count-badge-bottom`. The counter is absolute, so
// whether it shows changes neither the box's size nor where anything around
// it sits. What the content is, what pressing it does, and how much room is
// around it are the caller's: wrap it (a link, a button) and give the wrapper
// the room its place wants.
import type { ComponentChildren } from "preact";
import { useSyncExternalStore } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  counterPlace,
  subscribeDevicePixelRatio,
  type CounterPlace,
} from "../count-badge-place.ts";

/** What the counter says: none for 0, the number from 1, and 99 past 99 —
 * no `+` and no third digit (kawaz 2026-12-02「99 で cap して良い。+99 とかも
 * いらん」). */
export function countBadgeText(count: number): string | null {
  if (count <= 0) return null;
  return String(Math.min(count, 99));
}

const devicePixelRatioNow = (): number => devicePixelRatio;

/** Where the counter goes while it shows: measured before the page is
 * painted, and again when the box changes size (a font size of its place, or
 * the part of the page it is in shown), the page's fonts finish loading, or
 * the device pixel ratio changes. Null until measured, and where it cannot be
 * (app.css then puts the counter on the box's corner). */
function useCounterPlace(
  box: { current: HTMLElement | null },
  counter: { current: HTMLElement | null },
  shown: boolean,
  content: ComponentChildren,
): CounterPlace | null {
  const dpr = useSyncExternalStore(subscribeDevicePixelRatio, devicePixelRatioNow);
  const [place, setPlace] = useState<CounterPlace | null>(null);
  useLayoutEffect(() => {
    const boxEl = box.current;
    const counterEl = counter.current;
    if (!shown || boxEl === null || counterEl === null) return;
    const measure = (): void => setPlace(counterPlace(boxEl, counterEl, dpr));
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(boxEl);
    document.fonts.addEventListener("loadingdone", measure);
    return () => {
      resized.disconnect();
      document.fonts.removeEventListener("loadingdone", measure);
    };
  }, [box, counter, shown, content, dpr]);
  return place;
}

export function CountBadge({ count, children }: { count: number; children: ComponentChildren }) {
  const counter = countBadgeText(count);
  const boxRef = useRef<HTMLSpanElement>(null);
  const counterRef = useRef<HTMLSpanElement>(null);
  const place = useCounterPlace(boxRef, counterRef, counter !== null, children);
  return (
    <span class="count-badge" ref={boxRef}>
      {children}
      {counter !== null ? (
        <span
          class="count-badge-counter"
          aria-hidden="true"
          ref={counterRef}
          style={
            place === null
              ? undefined
              : {
                  "--count-badge-right": `${String(place.right)}px`,
                  "--count-badge-bottom": `${String(place.bottom)}px`,
                }
          }
        >
          {counter}
        </span>
      ) : null}
    </span>
  );
}
