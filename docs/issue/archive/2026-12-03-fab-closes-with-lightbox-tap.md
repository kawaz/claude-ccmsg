---
title: FAB の添付のチップから開いた画像の lightbox を、画像のタップか × で閉じると FAB のパネルまで閉じる
status: resolved
category: bug
created: 2026-12-03
close_reason: implemented
---

# FAB の添付のチップから開いた画像の lightbox を、画像のタップか × で閉じると FAB のパネルまで閉じる

## 観測

2026-12-03、lightbox の Esc の直し (lightbox をモーダルの `<dialog>` にした) の e2e を書いた worker が見つけた。FAB のパネルの添付のチップから lightbox を開き、画像のタップか × で閉じると、FAB のパネルも閉じる。直す前の main のコードでも同じく落ちたので、Esc の直しで生じたものではない。コメントのフォームでは起きない。

## 見立て (未確認)

`useFabPopup` の外側のクリックで閉じる処理が、箱の外にある lightbox のクリックを外側のクリックと見ている。

## 直す方向

lightbox (と、箱から開いた他のモーダル) の中のクリックを、FAB のパネルの外側のクリックとして扱わない。e2e の `attachment-lightbox.e2e.ts` に FAB のパネルの「画像のタップと × で lightbox だけが閉じる」を足して確かめる。

## 結末

見立てどおりだった。lightbox は自分の click で `close()` するので、document の bubble に来た時にはもう `:modal` でなく、`useFabPopup` が外側の click と見ていた。click の capture phase で target がパネルを含まない `dialog:modal` の中かを見て、その click では閉じないようにした (キーボードの × も含む)。`e2e/attachment-lightbox.e2e.ts` (Chromium と WebKit) で確かめる。
