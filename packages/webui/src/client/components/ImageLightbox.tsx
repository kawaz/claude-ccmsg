/** @jsxImportSource preact */
// kawaz r26 mid=49: 添付画像プレビューを target="_blank" で新タブに開くと、
// standalone PWA (webui をホーム画面に置いた SPA 起動) では戻る/閉じる/
// アドレスバーが無く画像から脱出できずアプリ強制終了しか無くなる。
// → in-app の lightbox overlay に置き換える。閉じる経路は 3 つ:
//   背景タップ / × ボタン / Esc キー。
//
// モーダルはブラウザに持たせる (ModalDialog と同じ): `showModal()` で top layer
// に置き、下の画面は inert、フォーカスは中に入る。Esc はフォーカスのある
// lightbox の中で受けられて dialog の cancel になり、既定の動作で閉じるので、
// 下にある入力の箱 (FAB のパネル / コメントのフォーム) の Esc には届かない。
// 閉じるとブラウザが開く前のフォーカス (箱の中) を戻す。どの経路で閉じても
// close イベントを受けて外す。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

/** Module-level open function set by the singleton <ImageLightboxHost>.
 * Callers (markdown-view の <img> リンク等) は component 階層に依存せず
 * openImageLightbox(url) するだけでよい — overlay は App 直下の Host が
 * 1 個だけ描画する (多重 mount しても最後の Host が勝つ)。 */
let openFn: ((url: string, alt?: string) => void) | null = null;

export function openImageLightbox(url: string, alt?: string): void {
  openFn?.(url, alt);
}

export function ImageLightboxHost() {
  const [img, setImg] = useState<{ url: string; alt?: string } | null>(null);

  useEffect(() => {
    openFn = (url, alt) => setImg({ url, alt });
    return () => {
      if (openFn !== null) openFn = null;
    };
  }, []);

  if (!img) return null;
  return <ImageLightbox url={img.url} alt={img.alt} onClosed={() => setImg(null)} />;
}

/** Mounted while it is open; the dialog's close event (Esc, ×, a tap) is the
 * closing, `onClosed` unmounting it. */
function ImageLightbox({
  url,
  alt,
  onClosed,
}: {
  url: string;
  alt: string | undefined;
  onClosed: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  // Open as it mounts, before paint, so it never shows as a non-modal box.
  // The focus goes on the dialog itself, not on its × (showModal's choice):
  // WebKit draws a focus ring on the × even when it was opened by a tap.
  // `autofocus` on the dialog would say the same, but Chromium passes it over.
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog === null || dialog.open) return;
    dialog.showModal();
    dialog.focus();
  }, []);

  const close = () => ref.current?.close();

  return (
    <dialog
      ref={ref}
      class="image-lightbox"
      aria-label="画像プレビュー"
      tabIndex={-1}
      onClick={close}
      onClose={onClosed}
    >
      <button type="button" class="image-lightbox-close" aria-label="閉じる" onClick={close}>
        ×
      </button>
      {/* 画像自体のタップでも閉じる (stopPropagation しない) — 「どこを
       * 押しても戻れる」を最優先。pinch zoom したい場合は長押しから OS の
       * プレビューが使える。 */}
      <img class="image-lightbox-img" src={url} alt={alt ?? ""} />
    </dialog>
  );
}
