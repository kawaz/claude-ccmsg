---
title: 添付のチップから開いた画像の lightbox で Esc を押すと、入力の箱まで一緒に閉じる
status: resolved
category: bug
created: 2026-11-30
close_reason: implemented
---

# 添付のチップから開いた画像の lightbox で Esc を押すと、入力の箱まで一緒に閉じる

## 現象

FAB の入力・コメントのフォームの添付のチップのリンクから画像の lightbox (`ImageLightbox.tsx`) を開き、Esc を押すと、フォーカスが箱の中に残っている時は lightbox と箱 (FAB のパネル / コメントのフォーム) が両方閉じる。lightbox だけが閉じるべき。

コメントのフォームでは前からある。FAB は v0.450.0 で Esc で閉じるようになったので、同じことが起きる (2026-11-30 の worker の報告。実機では確かめていない)。

## 直す方向

lightbox が開いている間の Esc は lightbox だけが受け、箱の Esc の処理に届かせない (lightbox の側で止めるか、箱の側で lightbox が開いているかを見る)。

## 結末

lightbox の側で止めた。lightbox をモーダルの `<dialog>` (`showModal()`) にし、Esc はフォーカスのある lightbox の cancel として既定の動作で閉じるので箱の Esc に届かず、閉じるとフォーカスは箱の中に戻る。`e2e/attachment-lightbox.e2e.ts` (Chromium と WebKit) で確かめる。
