// TL の位置 (`/s/<sid>/timeline/<uuid>`) の選択と着地。
//
// 位置の意味は `#id` 付き URL を開いたときと同じ: その位置へ着地 (スクロール)
// するのは外から遷移した時 (直リンク / 戻る・進む / フィルタ中の項目クリック、
// DR-0050 §6・DR-0058 §6) だけで、以降は選択装飾を出すだけにする。画面内の
// バルーンをクリックした選択ではスクロールしない (ダブルクリックの単語選択を
// 妨げ、2 クリック目が別位置に当たる誤操作を防ぐため)。判断は
// timeline-position.ts、ここは store / URL / DOM への配線。
//
// エージェントの TL (subagent / teammate / workflow の agent、agy の会話) の
// 位置は、その TL の path の末尾に書く (`/timeline/agent/.../<position>`、
// DR-0073 §7)。フィルタと `seek` はセッション自身の TL だけが持つ (§8)。
// セッションへ戻った時の位置として覚える (rememberTimelinePosition) のは、
// セッション自身の TL の位置だけ: エージェントの行の位置は、セッション自身の
// TL には無い。
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { positionHref, type AgentRef, type TimelineFilter } from "../../locator.ts";
import { currentEntryId, rememberTimelinePosition, replaceNavigation } from "../../navigation.ts";
import type { TimelineState } from "../../store.ts";
import type { ParsedLine } from "../../transcript-model.ts";
import type { ScrollCause } from "../../scroll-motion.ts";
import type { ScrollHold } from "../../useScrollHold.ts";
import {
  positionLandingKey,
  shouldLandOnPosition,
  shouldReturnToHead,
  togglePosition,
} from "../timeline-position.ts";
import { topBelowToolbar } from "./toolbar-offset.ts";

/** 位置の選択・着地・解除が共有する、render をまたいで覚えておく 3 つの事実。
 * どちらも描画には出ない (変わっても描き直さない) ので state でなくここに
 * 持つ。usePositionPin が作り、usePositionLanding と末尾の検知が読み書きする。 */
export class PinTracker {
  /** 直近に着地した (またはクリックで着地済みとした) 位置のキー。 */
  private landedKey: string | null = null;
  /** 位置を張ってから読み手自身がスクロールしたか (wheel / touch / キー /
   * scrollbar のドラッグ)。最下部に来た時に位置を外してよいかの判定に使う。 */
  private userScrolledSincePin = false;
  /** 次の着地を起こすのが何か: この TL のボタン (`arriving`) なら読み手の操作、
   * それ以外 (URL を開いた、戻る / 進む) は位置の復元。 */
  private nextLandingCause: ScrollCause = "machine";

  /** TL `scope` (landingScope) でクリックで `next` を選んだ: その場で着地済み
   * とし (着地のスクロールを空振りさせる)、スクロールしたかを数え直す。 */
  selected(scope: string, next: string): void {
    this.landedKey = next === "head" ? null : positionLandingKey(scope, next);
    this.userScrolledSincePin = false;
    this.nextLandingCause = "machine";
  }

  /** 読み手自身のスクロール操作があった。 */
  userScrolled(): void {
    this.userScrolledSincePin = true;
  }

  /** 最下部に来た時、位置 `position` を外して head に戻してよいか。 */
  mayReturnToHead(position: string): boolean {
    return shouldReturnToHead(position, this.userScrolledSincePin);
  }

  /** head に戻った (セッションや画面を離れた時も、この TL の位置は head に
   * なる): 同じ位置を選び直したら、それは新しい遷移として着地させる。位置を
   * 張っていない間のスクロールは、次に張る位置について数えない — 戻る / 進む
   * で戻ってきた位置を、着地の前に測られた最下部で外さないため。 */
  backToHead(): void {
    this.landedKey = null;
    this.userScrolledSincePin = false;
  }

  /** 位置へ来る遷移をこの TL が自分で始める (フィルタの間の項目のクリック): 次に
   * 来る位置へは、今選んでいる位置と同じでも着地させる。押す前の操作 (ボタンを
   * 押した mousedown も読み手の操作に数えられる) は次の位置について数えない —
   * フィルタが外れてから着地するまでの間に測られた最下部で、来た位置を外さない
   * ため。押して起こした移動なので、着地は読み手の操作として動かす。 */
  arriving(): void {
    this.landedKey = null;
    this.userScrolledSincePin = false;
    this.nextLandingCause = "user";
  }

  /** `key` へまだ着地していなければ着地したことにして、その着地を起こしたもの
   * (`arriving` の後なら "user"、それ以外は "machine") を返す。着地済みなら
   * null。着地のスクロールは読み手のスクロール操作ではないので、ここから
   * スクロールしたかを数え直す。 */
  claimLanding(key: string): ScrollCause | null {
    if (!shouldLandOnPosition(this.landedKey, key)) return null;
    this.landedKey = key;
    this.userScrolledSincePin = false;
    const cause = this.nextLandingCause;
    this.nextLandingCause = "machine";
    return cause;
  }
}

/** 着地済みかを記録するキーの TL の部分: TL ごとに異なる (セッション自身の TL
 * と、エージェントごとの TL)。同じセッションの別のエージェントの同じ位置も、
 * 別の位置として着地する。 */
function landingScope(sid: string, agent: AgentRef | null): string {
  return positionHref(sid, agent, "head");
}

/** 位置 `position` を、セッションへ戻った時の位置として覚える。覚えるのは
 * セッション自身の TL (`agent` が null) の位置だけ。 */
function rememberPosition(sid: string, agent: AgentRef | null, position: string): void {
  if (agent === null) rememberTimelinePosition(sid, position);
}

export function usePositionPin({
  sid,
  agent,
  currentPosition,
  currentFilter,
}: {
  sid: string;
  /** この TL が描くエージェント。セッション自身の TL なら null。 */
  agent: AgentRef | null;
  /** URL が指す位置 (無選択なら "head")。 */
  currentPosition: string;
  /** URL のフィルタ (DR-0050 §4)。位置を書き換える遷移はこれを引き継ぐ。 */
  currentFilter: TimelineFilter | null;
}): {
  tracker: PinTracker;
  /** 項目のクリック: その位置を選ぶ。選択中の項目なら解除して head に戻す
   * (head に戻してもその場ではスクロールしない)。 */
  selectPosition: (uuid: string) => void;
  /** フィルタを外して `uuid` の位置へ移り、外からその位置へ来た時と同じに
   * 着地させる (TL 表示領域の一番上に置く)。フィルタの間の項目のクリックが使う。
   * 今選んでいる位置と同じでも着地する。 */
  landOn: (uuid: string) => void;
  /** scroller を測った結果 (最下部付近か) を位置に反映する: 最下部なら head
   * (位置を張っていれば、読み手が自分でスクロールして来た時だけ外す)、そう
   * でなければ表示領域の先頭の項目を、セッションへ戻った時の位置として覚える。 */
  onScrollMeasured: (scroller: HTMLElement, nearBottom: boolean) => void;
  /** 読み手自身のスクロール操作 (wheel / touch / キー / scrollbar)。 */
  onUserScrollIntent: () => void;
} {
  const [tracker] = useState(() => new PinTracker());
  const selectPosition = useCallback(
    (uuid: string) => {
      const next = togglePosition(currentPosition, uuid);
      tracker.selected(landingScope(sid, agent), next);
      rememberPosition(sid, agent, next);
      replaceNavigation(positionHref(sid, agent, next, currentFilter));
    },
    [sid, agent, currentPosition, currentFilter, tracker],
  );
  const landOn = useCallback(
    (uuid: string) => {
      tracker.arriving();
      rememberPosition(sid, agent, uuid);
      // seek: the URL says how to find the row again (reloaded, or opened in
      // another window, the Timeline reads older pages until it is in).
      replaceNavigation(positionHref(sid, agent, uuid, null, true));
    },
    [sid, agent, tracker],
  );
  const onScrollMeasured = useCallback(
    (scroller: HTMLElement, nearBottom: boolean) => {
      if (nearBottom) {
        // 位置を張った直後 (= 画面内クリックでの選択) にここで外すと、選択した
        // 瞬間に URL と装飾が剥がされて最下部が見えている間は項目を選べなくなる
        // (内容が縮んでスクロール位置が詰まった時のように、読み手が動かさなくても
        // scroll は発火する)。
        if (currentPosition !== "head") {
          if (!tracker.mayReturnToHead(currentPosition)) return;
          rememberPosition(sid, agent, "head");
          replaceNavigation(positionHref(sid, agent, "head", currentFilter));
          return;
        }
        rememberPosition(sid, agent, "head");
        return;
      }
      if (agent !== null) return;
      const viewportTop = scroller.getBoundingClientRect().top;
      const visible = [...scroller.querySelectorAll<HTMLElement>("[data-timeline-uuid]")].find(
        (item) => item.getBoundingClientRect().bottom > viewportTop,
      );
      const uuid = visible?.dataset.timelineUuid;
      if (uuid) rememberTimelinePosition(sid, uuid);
    },
    [currentPosition, currentFilter, sid, agent, tracker],
  );
  const onUserScrollIntent = useCallback(() => tracker.userScrolled(), [tracker]);
  return { tracker, selectPosition, landOn, onScrollMeasured, onUserScrollIntent };
}

/** 位置への着地。**その位置を開いた / その位置へ遷移した最初の 1 回だけ**
 * スクロールし、以降は選択装飾を出すだけ。この effect は tail 追記や markdown /
 * highlight 差し替えによる `parsed` の変化でも走るので、着地済みのキーを
 * tracker に覚えて再スクロールを止める — さもないと位置を張ったまま上を読んで
 * いる最中に TL が更新されるたび引き戻される。
 *
 * 位置は境界の吹き出しだけでなく fold の中の行でもよい (DR-0058 §2)。fold の
 * 中の行は、囲む fold が閉じている間は描かれていない (本文は開いた時に初めて
 * 描く) ので、窓の中の行 (`rowOffset` が offset を返す) なのに要素が無ければ
 * 囲む fold を開き (`openFoldsAt`)、描かれて (`mountRevision` が進んで) から
 * 着地する。着地する fold の中の行は、行の中の fold (tool の中身、thinking 等)
 * も開く。
 *
 * 読み込み済みの窓に無い位置は head に戻す。ただし URL が `seek=true` を持つ
 * 時は、その行が窓に入るまで過去分を読み (`seekOlder`)、入ったら着地する。
 * 先頭まで読んでも無ければ `onMissing` を呼んで head に戻す。 */
export function usePositionLanding({
  sid,
  agent,
  currentPosition,
  currentFilter,
  timelineStatus,
  parsed,
  scrollRef,
  scrollHold,
  tracker,
  rowOffset,
  openFoldsAt,
  mountRevision,
  seek,
  seekOlder,
  onMissing,
  arrivedAnew,
}: {
  sid: string;
  /** この TL が描くエージェント。セッション自身の TL なら null。 */
  agent: AgentRef | null;
  currentPosition: string;
  /** URL のフィルタ。窓の外の位置を head に戻す時に引き継ぐ。 */
  currentFilter: TimelineFilter | null;
  timelineStatus: TimelineState["status"];
  /** 描かれる行。変わるたびに対象を探し直す (着地済みなら何もしない)。 */
  parsed: readonly ParsedLine[];
  scrollRef: { readonly current: HTMLElement | null };
  scrollHold: ScrollHold;
  tracker: PinTracker;
  /** 窓の中で項目として描かれる行の uuid → その行の offset。無ければ窓に無い。 */
  rowOffset: (uuid: string) => number | undefined;
  /** `offset` の行を囲む fold を開く。 */
  openFoldsAt: (offset: number) => void;
  /** fold の本文が初めて描かれるたびに進む。開いた fold の中の行を待つ。 */
  mountRevision: number;
  /** URL の `seek=true`。 */
  seek: boolean;
  /** `uuid` の行が窓に入るまで過去分を読む。見つけた uuid か、先頭まで読んでも
   * 無い・読めない時は null。 */
  seekOlder: (uuid: string) => Promise<string | null>;
  /** `seek=true` の位置が先頭まで読んでも無かった。 */
  onMissing: (uuid: string) => void;
  /** URL の entry に新規に到達したか (store の `entryArrivedAnew`)。戻る /
   * 進む・リロードで来た entry では、窓に無い位置の URL を書き換えない。 */
  arrivedAnew: boolean;
}): void {
  // seek で過去分を読んでいる位置 (同じ位置で 2 度読み始めない)。
  const seekingRef = useRef("");
  // head に戻した窓に無い位置。URL が head に替わる前に、既定で開く fold の本文が
  // 描かれる等でこの effect が再び動いても、同じ位置で 2 度戻さない。
  const sentBackRef = useRef("");
  // 窓に無い位置は head に戻し、末尾へ移動する (位置の行が無い時に先頭に
  // 残さない)。位置の復元の続きなので、機械的な移動として即時 (DR-0056)。
  // URL を head に書き換えるのは新規に到達した entry のみ (DR-0075)。戻る /
  // 進む・リロードで来た entry の URL は積まれたとおりに残し、末尾への移動
  // のみ行う。
  const backToHead = useCallback(() => {
    rememberPosition(sid, agent, "head");
    if (arrivedAnew) replaceNavigation(positionHref(sid, agent, "head", currentFilter));
    scrollHold.toBottom("machine");
  }, [sid, agent, currentFilter, scrollHold, arrivedAnew]);
  useEffect(() => {
    if (currentPosition === "head") {
      tracker.backToHead();
      sentBackRef.current = "";
    }
    if (timelineStatus !== "loaded" || currentPosition === "head") return;
    const key = positionLandingKey(landingScope(sid, agent), currentPosition);
    const sendBack = () => {
      if (sentBackRef.current === key) return;
      sentBackRef.current = key;
      // URL が位置を指したまま残る (戻る / 進む・リロードで来た entry) 時は、
      // 着地済みとする: 後で過去分を読んで行が窓に入っても、読み手が見ている
      // 所からその位置へ引き戻さない。
      if (!arrivedAnew) tracker.claimLanding(key);
      backToHead();
    };
    const target = scrollRef.current?.querySelector<HTMLElement>(
      `[data-timeline-uuid="${CSS.escape(currentPosition)}"]`,
    );
    if (!target) {
      const offset = rowOffset(currentPosition);
      if (offset !== undefined) {
        // 窓の中の行: 囲む fold を開いて (開いていれば何もしない)、描かれる
        // (mountRevision が進む) のを待つ。auto open の設定が後から届いて
        // fold が既定に戻った時も、次の実行でまた開く。
        openFoldsAt(offset);
        return;
      }
      if (seek) {
        // 読んでも見つからず戻した位置は、行が増えて再び実行されても読み直さず、
        // 末尾へも動かさない。
        if (seekingRef.current === key || sentBackRef.current === key) return;
        seekingRef.current = key;
        const uuid = currentPosition;
        // 読み終えた時に、読み始めた entry を表示している時のみ結果を反映する
        // (読んでいる間に別の場所へ移っていれば、その entry の URL を書き換え
        // ない)。
        const entry = currentEntryId();
        void seekOlder(uuid).then((found) => {
          if (seekingRef.current === key) seekingRef.current = "";
          if (found !== null || currentEntryId() !== entry) return;
          onMissing(uuid);
          sendBack();
        });
        return;
      }
      sendBack();
      return;
    }
    rememberPosition(sid, agent, currentPosition);
    const cause = tracker.claimLanding(key);
    if (cause === null) return;
    // fold の中の行 (行の列の直下でない項目) は、行の中の fold も開く。
    if (!target.parentElement?.classList.contains("tl-lines")) openOwnFolds(target);
    // 1 行に畳んだ項目 (解決済みのスレッドの吹き出し、DR-0062 P37) は開いてから
    // 着地する (`openFoldsAt` はその行の畳んだ項目も開く)。開いて伸びる分は、下の
    // 保持が着地の位置に留める。
    const folded = scrollRef.current?.querySelector(
      `[data-timeline-uuid="${CSS.escape(currentPosition)}"][data-folded]`,
    );
    if (folded !== null && folded !== undefined) {
      const offset = rowOffset(currentPosition);
      if (offset !== undefined) openFoldsAt(offset);
    }
    // 着地は対象を TL 表示領域の一番上 (toolbar 直下) に置く。useScrollHold で
    // 保持するため、着地後に上の項目が伸びても対象は toolbar 直下に留まる。
    // この effect の再実行 (parsed の変化) は着地済みとして上で抜けるので、
    // 保持を取り消さない。フィルタ中の項目クリックは読み手の操作なので短い
    // smooth、URL 直開き・戻る / 進むは位置復元なので一瞬 (DR-0056)。
    scrollHold.toElement(target, topBelowToolbar, cause);
  }, [
    sid,
    agent,
    currentPosition,
    timelineStatus,
    parsed,
    scrollRef,
    scrollHold,
    tracker,
    rowOffset,
    openFoldsAt,
    mountRevision,
    seek,
    seekOlder,
    onMissing,
    backToHead,
    arrivedAnew,
  ]);
}

/** `item` の中の一番外側の fold (`<details>`) を開く: tool の中身、thinking 等。
 * 中の fold の開閉は各部品が `toggle` で拾う。 */
function openOwnFolds(item: HTMLElement): void {
  for (const details of item.querySelectorAll("details")) {
    const outer = details.parentElement?.closest("details");
    if (outer === null || outer === undefined || !item.contains(outer)) details.open = true;
  }
}
