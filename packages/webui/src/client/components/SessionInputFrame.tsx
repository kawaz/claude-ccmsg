/** @jsxImportSource preact */
// What the tabs of a session's input (SessionInputComposer) share around
// their textarea: the frame the prompt cache's ring and the md preview are
// laid over, and the grip at its top left that changes its height.
import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import type { UseDraggableResult } from "../useDraggable.ts";
import type { useCacheRing } from "../useCacheRing.ts";
import { CacheRing } from "./CacheRing.tsx";
import type { ComposerAttachment } from "./composer-attachments.ts";
import { ComposePreview, type useComposeView } from "./ComposePreview.tsx";
import { PaneSplitter } from "./PaneSplitter.tsx";
import { resizeFromTop } from "./textarea-top-resize.ts";

/** The panel a tab's box is in: the textarea of the tab shown (the panel's
 * own handlers read it), the panel's element and its drag. */
export interface InputPanel {
  textareaRef: { current: HTMLTextAreaElement | null };
  panelRef: { readonly current: HTMLDivElement | null };
  drag: UseDraggableResult;
}

/** What the panel gives the box of its comment tab or its agent tab: the
 * session, the panel, whether a send of the box is under way (the panel
 * holds it: it stays open meanwhile), and the way to close the panel once
 * the box's text has gone. */
export interface InputBoxProps {
  sid: string;
  panel: InputPanel;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onDone: () => void;
}

/** The frame around a tab's textarea (`children`). The ring is drawn while
 * `cacheRing` says the session's prompt cache lives. The frame is there
 * whether or not the ring is: wrapping the textarea differently by it would
 * remount the textarea, and the caret and the focus would go. */
export function InputTextareaFrame({
  panel,
  cacheRing,
  view,
  text,
  attachments,
  children,
}: {
  panel: InputPanel;
  cacheRing: ReturnType<typeof useCacheRing>;
  view: ReturnType<typeof useComposeView>;
  text: string;
  attachments: ComposerAttachment[];
  children: ComponentChildren;
}) {
  // 左上のつまみを掴んだ点と textarea の上端の差。ドラッグの間、上端がつまみと
  // 一緒に動くように。
  const gripOffsetRef = useRef(0);
  return (
    <div
      class={
        cacheRing ? `session-input-textarea-ring ${cacheRing.class}` : "session-input-textarea-ring"
      }
      data-compose-view={view.source ? undefined : "md"}
      ref={view.frameRef}
    >
      {children}
      {view.source ? null : <ComposePreview text={text} attachments={attachments} />}
      {cacheRing ? <CacheRing shape="rect" span={cacheRing} /> : null}
      {/* 左上のつまみ: 上端を掴んで高さを変える (右下はブラウザ組み込みの
       * resize)。上端の位置に、下端はそのまま。 */}
      <PaneSplitter
        class="session-input-resize-top"
        ariaOrientation="horizontal"
        onDragStart={(e) => {
          const el = panel.textareaRef.current;
          if (el) gripOffsetRef.current = e.clientY - el.getBoundingClientRect().top;
        }}
        onDrag={(e) => {
          const el = panel.textareaRef.current;
          const box = panel.panelRef.current;
          if (!el || !box) return;
          const grown = resizeFromTop(el, box, e.clientY - gripOffsetRef.current);
          // 動かしたパネルは上端で置かれているので、伸びた分だけ上へ動かして
          // 下端を保つ。動かしていないパネルは下端で置かれていて、そのまま。
          const at = panel.drag.position;
          if (at && grown !== 0) panel.drag.setPosition({ x: at.x, y: at.y - grown });
        }}
      />
    </div>
  );
}
