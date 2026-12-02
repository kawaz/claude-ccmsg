// Where CountBadge's counter goes (DR-0050 §3): its right edge on the right
// edge of the content's drawn picture and its bottom edge on the picture's
// bottom edge, inside the picture.
//
// An emoji's box (its advance, and the line box CSS gives it) is not its
// picture, and how the two differ is the browser's: with the 16px Apple Color
// Emoji, Chromium draws the picture 4px short of the advance's right end and
// 0.5px above the box's bottom, WebKit 2px short and 1.5px below it
// (docs/findings/2026-12-02-count-badge-counter-flush.md). CSS knows neither,
// and canvas `measureText`'s `actualBoundingBox*` gives the font's box, the
// same for every emoji and wider than any picture. So the browser draws the
// same text with the same font in a canvas, and the drawn pixels say where the
// picture ends: a canvas draws text as the page does (same font, same device
// pixel ratio), to within about a device pixel in both engines.
//
// The picture is found from the pen's origin and the baseline. In the page the
// origin is the box's left edge (the box has no padding), and the baseline is
// found by laying out a zero-size inline-block at it inside the box for the
// one read, then taking it out.
//
// One place per text, font, line height and device pixel ratio, kept for the
// page's life: the badges are a handful of emoji in one or two fonts.

/** Where the counter's edges go, in CSS px from the box's right and bottom
 * edges, inward positive (negative = past the box: WebKit draws the picture
 * below the box's bottom). */
export interface CounterPlace {
  right: number;
  bottom: number;
}

/** The smallest alpha (of 255) a drawn pixel counts with: the edge's faint
 * antialiasing is not where the picture is seen to end. */
export const INK_MIN_ALPHA = 32;

/** The bounding rectangle, in pixels, of the pixels of an RGBA buffer whose
 * alpha is at least `minAlpha`, right and bottom exclusive; null when none
 * is. */
export function inkBounds(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  minAlpha: number,
): { left: number; top: number; right: number; bottom: number } | null {
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) < minAlpha) continue;
      if (x < left) left = x;
      if (x >= right) right = x + 1;
      if (y < top) top = y;
      if (y >= bottom) bottom = y + 1;
    }
  }
  return right === 0 ? null : { left, top, right, bottom };
}

/** Where `text` drawn in `font` ends, in CSS px: `right` from the pen's
 * origin, `bottom` below the baseline. Drawn at `dpr` device pixels a CSS
 * px, as the page draws it. Null when there is no 2D canvas or nothing is
 * drawn. */
export function measureInk(
  text: string,
  font: string,
  fontSize: number,
  dpr: number,
): { right: number; bottom: number } | null {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return null;
  ctx.font = font;
  // Room of an em on each side and two above the baseline: a picture can
  // stand past its advance and its font's ascent.
  const room = Math.ceil(fontSize);
  const width = Math.ceil((ctx.measureText(text).width + 2 * room) * dpr);
  const height = Math.ceil(3 * room * dpr);
  canvas.width = width;
  canvas.height = height;
  // Resizing a canvas resets its state.
  ctx.scale(dpr, dpr);
  ctx.font = font;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#000000";
  const baseline = 2 * room;
  ctx.fillText(text, room, baseline);
  const ink = inkBounds(ctx.getImageData(0, 0, width, height).data, width, height, INK_MIN_ALPHA);
  if (ink === null) return null;
  return { right: ink.right / dpr - room, bottom: ink.bottom / dpr - baseline };
}

/** How far the box's bottom edge is below its baseline, in CSS px, laid out
 * as it is. */
function baselineToBottom(box: HTMLElement, before: Node | null): number {
  const probe = document.createElement("span");
  probe.style.display = "inline-block";
  probe.style.width = "0";
  probe.style.height = "0";
  box.insertBefore(probe, before);
  const offset = box.getBoundingClientRect().bottom - probe.getBoundingClientRect().bottom;
  probe.remove();
  return offset;
}

const places = new Map<string, CounterPlace>();

/** Where the counter of `box` goes: its content is `box`'s children up to
 * `counter` (the counter itself is not measured). Null while `box` is not
 * laid out (in a hidden part of the page) or its content draws nothing. Kept
 * once the page's fonts are loaded, so the same text in the same font is
 * measured once. */
export function counterPlace(box: HTMLElement, counter: Element, dpr: number): CounterPlace | null {
  if (box.getClientRects().length === 0) return null;
  let text = "";
  for (const node of box.childNodes) {
    if (node === counter) break;
    text += node.textContent ?? "";
  }
  const style = getComputedStyle(box);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const key = [dpr, font, style.lineHeight, text].join("\n");
  const known = places.get(key);
  if (known !== undefined) return known;
  const ink = measureInk(text, font, Number.parseFloat(style.fontSize), dpr);
  if (ink === null) return null;
  const place: CounterPlace = {
    right: box.getBoundingClientRect().width - ink.right,
    bottom: baselineToBottom(box, counter) - ink.bottom,
  };
  if (document.fonts.status === "loaded") places.set(key, place);
  return place;
}

/** Hear when the device pixel ratio changes (the page is zoomed, or the
 * window goes to a screen of another density): useSyncExternalStore's
 * subscribe, with `devicePixelRatio` as the snapshot. A media query matches
 * one ratio, so each change sets up the query for the new one. */
export function subscribeDevicePixelRatio(onChange: () => void): () => void {
  let query: MediaQueryList | null = null;
  const changed = (): void => {
    listen();
    onChange();
  };
  const listen = (): void => {
    query?.removeEventListener("change", changed);
    query = matchMedia(`(resolution: ${String(devicePixelRatio)}dppx)`);
    query.addEventListener("change", changed);
  };
  listen();
  return () => query?.removeEventListener("change", changed);
}
