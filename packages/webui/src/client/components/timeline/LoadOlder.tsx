// 過去分の読み込み (DR-0009 §3): TL の最上部に左右半幅で並べるボタン 2 種と、
// 読み込んだ後の画面の保ち方。セッション自身の TL と claude の agent の TL
// (Timeline.tsx)、agy の会話の TL (AgyTimeline.tsx、DR-0073 §11) が同じものを
// 使う。読み込む範囲は useTranscriptLoader.ts の loadOlder (daemon の
// transcript_read の `before`) が決める。
import { useState } from "preact/hooks";
import type { TimelineState } from "../../store.ts";
import type { ScrollHold } from "../../useScrollHold.ts";
import { firstRowScrollAnchor, holdScrollAnchor } from "./scrollAnchor.ts";

/** 過去分を読み込んだ後の画面: above は今の先頭の行を画面上で動かさず、below は
 * TL の最上部 (読み込んだ分の最も古い行がボタンの直下に来る)。 */
export type OlderPlacement = "above" | "below";

/** TL の最上部に左から並べる順。 */
const OLDER_PLACEMENTS: readonly OlderPlacement[] = ["above", "below"];

const OLDER_LABELS: Record<OlderPlacement, string> = {
  above: "↑過去分を上に読み込む↑",
  below: "↓過去分を下に読み込む↓",
};

/**
 * 過去分は今の先頭の行の上に足される。読み込んだ後の画面は押したボタンで
 * 決まり、内容が伸びるたびに保ち直す (useScrollHold.ts) ので、読み込んだ行が
 * 描かれた後にずれた分だけ戻る。
 * - above (上に読み込む): ボタンの直下にあった今の先頭の行を、押した時の距離
 *   のまま動かさない (scrollAnchor.ts)。読み込んだ分はその上 (画面の外) に
 *   入り、遡って読み上げる。
 * - below (下に読み込む): TL の最上部に寄せて留める。読み込んだ分の最も古い
 *   行がボタンの直下に来て、上から順に読み進める。押した時に少しスクロール
 *   していても最上部へ: 読み込んで先頭に届けばボタン自体が消えて位置がずれる
 *   ので、押した時の位置を保つ意味が薄い。
 * 押した方のボタンだけを「読み込み中…」にする (読み込みが済んだら戻す)。
 * `load` は読み込みが済んだら解決する (読み込めない時は null)。
 */
export function useLoadOlder({
  loadOlder,
  scrollRef,
  linesRef,
  scrollHold,
}: {
  /** 読み込み済みの先頭より前を 1 ページ読んで前に足す
   * (useTranscriptLoader.ts の loadOlder)。 */
  loadOlder: () => Promise<void> | null;
  scrollRef: { readonly current: HTMLElement | null };
  /** 行の列 (`.tl-lines`)。above で保つ先頭の行を探す。 */
  linesRef: { readonly current: HTMLElement | null };
  scrollHold: ScrollHold;
}): {
  /** 読み込み中のボタン。読み込んでいない間は null。 */
  pressed: OlderPlacement | null;
  load: (placement: OlderPlacement) => Promise<void> | null;
} {
  const [pressed, setPressed] = useState<OlderPlacement | null>(null);
  function load(placement: OlderPlacement): Promise<void> | null {
    const scroller = scrollRef.current;
    const lines = linesRef.current;
    const anchor =
      placement === "above" && scroller && lines ? firstRowScrollAnchor(scroller, lines) : null;
    const read = loadOlder();
    if (read === null) return null;
    if (placement === "below") scrollHold.toTop();
    else if (anchor !== null) holdScrollAnchor(anchor, scrollHold);
    setPressed(placement);
    return read.finally(() => setPressed(null));
  }
  return { pressed, load };
}

/** TL の最上部の「↑過去分を上に読み込む↑」「↓過去分を下に読み込む↓」。先頭まで
 * 読み込んだ後は出さない。読み込み中は両方を押せなくし、押した方だけを
 * 「読み込み中…」と表示する。`hidden` の間も同じ要素のまま隠す (フィルタの
 * 切り替えで要素を作り直さない)。 */
export function LoadOlderButtons({
  timeline,
  hidden,
  pressed,
  onLoad,
}: {
  timeline: Pick<TimelineState, "atStart" | "status">;
  hidden: boolean;
  pressed: OlderPlacement | null;
  onLoad: (placement: OlderPlacement) => void;
}) {
  if (timeline.atStart) return null;
  return (
    <div class="tl-load-older" hidden={hidden}>
      {OLDER_PLACEMENTS.map((placement) => (
        <button
          key={placement}
          type="button"
          class="tl-wide-button"
          data-placement={placement}
          disabled={timeline.status === "loading"}
          onClick={() => onLoad(placement)}
        >
          {timeline.status === "loading" && pressed === placement
            ? "読み込み中…"
            : OLDER_LABELS[placement]}
        </button>
      ))}
    </div>
  );
}
