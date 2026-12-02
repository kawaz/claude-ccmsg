// `<emoji-badge>` (emoji-badge.ts, DR-0050 §3) as a JSX element of Preact.
// Its attributes are strings, as the element reads them with getAttribute.
import "preact";

declare module "preact" {
  namespace JSX {
    interface IntrinsicElements {
      "emoji-badge": HTMLAttributes<HTMLElement> & {
        count?: string;
        max?: string;
        plus?: "right" | "left" | "none";
        corner?: "br" | "tr" | "tl" | "bl";
        layout?: "inline" | "block";
        label?: string;
      };
    }
  }
}
