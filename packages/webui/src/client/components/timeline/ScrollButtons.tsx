// TL の端へ移るボタン。セッション自身の TL とエージェントの TL (Claude Code の
// agent も agy の会話も) が同じ部品を使う (DR-0073 §4)。
// - ツールバーの右端の ⤒ ⤓ (DR-0056)
// - 表示領域の下の中央に浮かせる「↓先頭に移動↓」と、それを出すかを決める末尾の
//   番兵 (DR-0054 §11)
// どちらも押した操作なので、動かし方は呼び出し側が短い smooth にする (DR-0056)。
import type { Ref } from "preact";

/** ツールバーの右端に寄せる ⤒ ⤓ の組 (`.tl-toolbar-end`)。 */
export function ToolbarEdgeButtons({
  onTop,
  onBottom,
}: {
  onTop: () => void;
  onBottom: () => void;
}) {
  return (
    <div class="tl-toolbar-end">
      <button type="button" onClick={onTop} title="最上部へ">
        ⤒
      </button>
      <button type="button" onClick={onBottom} title="最下部へ">
        ⤓
      </button>
    </div>
  );
}

/** 並びの末尾 (scroller の直下) に置く高さ 0 の番兵と、そこから表示領域の下に
 * 浮かせる「↓先頭に移動↓」。番兵が表示領域の下にある間 (`tailInView` が
 * false) だけ出し、一番下の状態の行の箱が見えている間 (`bottomControlsInView`
 * が true) は出さない。どちらも知らせが来ていない間 (undefined) は出さない。 */
export function ToBottomPill({
  tailRef,
  tailInView,
  bottomControlsInView,
  onPress,
}: {
  tailRef: Ref<HTMLDivElement>;
  tailInView: boolean | undefined;
  bottomControlsInView: boolean | undefined;
  onPress: () => void;
}) {
  return (
    <>
      <div class="tl-tail" ref={tailRef} />
      <div class="tl-bottom-pill-slot">
        <button
          type="button"
          class="tl-bottom-pill"
          hidden={tailInView !== false || bottomControlsInView === true}
          onClick={onPress}
        >
          ↓先頭に移動↓
        </button>
      </div>
    </>
  );
}
