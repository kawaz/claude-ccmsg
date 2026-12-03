---
title: just e2e 全体の先頭で compose-keys.e2e.ts の FAB の Tab の試験が 1 回落ちた (単独では通る、原因未特定)
status: open
category: bug
created: 2026-12-02
---

# just e2e 全体の先頭で compose-keys.e2e.ts の FAB の Tab の試験が 1 回落ちた (単独では通る、原因未特定)

## 観測

2026-12-02、worker が md の既定をプレビューにする変更の確認で `just e2e` 全体を流した時、全体の最初に流れたファイル `packages/webui/e2e/compose-keys.e2e.ts` の 1 件が chromium で落ちた。

```
(fail) the input boxes' keys, in chromium > the FAB's box: Tab goes round the textarea and the chosen side, ← / → choose, Space runs, Esc closes [78.26ms]
 337 pass
 1 fail
```

90 行目で、Tab の後のフォーカスが `send-split-side send-split-now` でなく `session-input-textarea` のままだった。同じファイルを単独で 2 回流すと 2 回とも通った (4 pass / 0 fail)。変更 (Files の markdown の既定のモード) はこの試験の画面に触れていない。

## 未特定

- 全体の先頭で流れる時だけ落ちるのか (ブラウザの起動直後のフォーカスの状態、ページの読み込みの順) は確かめていない
- 再現の条件が分かるまで、試験の側を変えない (待ちを足す・timeout を延ばすのは不可)

## 次に要る観測

- `just e2e` 全体を数回流し、毎回この試験が先頭で落ちるかを記録する (ログを残す)
- 落ちる時の Tab の直前のフォーカスの位置 (`document.activeElement`) を試験の失敗時に出す

## 追加の観測

- 2026-12-03、左ペインのスワイプの修正の確認で `just e2e` 全体を 2 回流し、2 回とも全体の先頭の `compose-keys.e2e.ts` の同じ試験が chromium で同じ所 (90 行目、フォーカスが `session-input-textarea` のまま) で落ちた。同じ日に main (変更なし) の workspace で `just e2e` 全体を流しても同じく落ちた。単独では 2 回とも通った。どれも画面が消えていて webkit は流れていない
