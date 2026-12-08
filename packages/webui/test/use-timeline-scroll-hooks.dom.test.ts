// Timeline のスクロールまわりの hook をマウントして、hook ごとの契約を固定する。
// - classifyEndChange: transcript の終わりの動きを、開いた / 初回の読み込み /
//   追記 / 縮んだ / 同じ に分ける
// - useStickToBottom: 開いた時・初回の読み込み・タブの再表示で末尾へ寄せ、
//   追記と行の列の末尾の表示 (agent の数の行) の出入りは最下部付近に居る時だけ
//   追う。いずれも位置を張っていない時だけ。
//   scroller を測るたびに結果を渡し、読み手のスクロール操作を知らせる
// - usePositionPin / usePositionLanding: 位置はクリックで選んで (もう一度で
//   外す) URL に書き、外から来た位置には 1 度だけ着地する。最下部に来ても、
//   読み手が自分でスクロールしてきた時だけ位置を外す
// - 動かし方 (DR-0056): 追従・URL の位置への着地は機械的なので一瞬、TL の
//   操作 (フィルタの間の項目のクリック) で来た着地は読み手の操作なので smooth。読み手の操作で
//   smooth に動いている途中は、行き先で最下部付近かを測り、追記に追従しない
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { useRef } from "preact/hooks";
import { act } from "preact/test-utils";
import {
  agentTimelineHref,
  timelineHref,
  type AgentRef,
  type TimelineFilter,
} from "../src/client/locator.ts";
import { rememberedTimelinePosition, rememberTimelinePosition } from "../src/client/navigation.ts";
import type { ScrollCause } from "../src/client/scroll-motion.ts";
import type { ScrollHold } from "../src/client/useScrollHold.ts";
import { classifyEndChange } from "../src/client/components/timeline/transcript-end.ts";
import {
  usePositionLanding,
  usePositionPin,
} from "../src/client/components/timeline/usePositionPin.ts";
import { useStickToBottom } from "../src/client/components/timeline/useStickToBottom.ts";
import { instanceOf, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { renderHook, type RenderedHook } from "./render-hook.ts";
import { SID, uuidOf } from "./timeline-harness.ts";

withDom();

let unmounts: Array<() => Promise<void>> = [];
let restores: Array<() => void> = [];
let navigations: string[] = [];

beforeEach(() => {
  navigations = [];
  restores = [
    stubGlobal("navigation", {
      navigate(url: string) {
        navigations.push(url);
      },
    }),
    stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
    })),
  ];
});

afterEach(async () => {
  for (const unmount of unmounts) await unmount();
  unmounts = [];
  for (const restore of restores.reverse()) restore();
});

function track<P, R>(hook: RenderedHook<P, R>): RenderedHook<P, R> {
  unmounts.push(hook.unmount);
  return hook;
}

/** 呼ばれた順に寄せ先と、それぞれを起こしたもの (渡されなければ undefined)
 * を記録する ScrollHold。`moving.to` を入れると、smooth で動いている途中として
 * その行き先を返す。 */
function recordingHold(): {
  hold: ScrollHold;
  calls: string[];
  causes: Array<ScrollCause | undefined>;
  moving: { to: number | null };
} {
  const calls: string[] = [];
  const causes: Array<ScrollCause | undefined> = [];
  const moving: { to: number | null } = { to: null };
  return {
    calls,
    causes,
    moving,
    hold: {
      toBottom: (cause) => {
        calls.push("bottom");
        causes.push(cause);
      },
      toTop: (cause) => {
        calls.push("top");
        causes.push(cause);
      },
      toElement: (target, topOf, cause) => {
        calls.push(`element:${target.dataset.timelineUuid ?? target.className}`);
        causes.push(cause);
        const scroller = target.closest(".scroller");
        if (scroller instanceof HTMLElement) scroller.scrollTop = topOf(scroller, target);
      },
      release: () => {
        calls.push("release");
      },
      movingTo: () => moving.to,
    },
  };
}

/** 高さを決め打ちにした scroller (happy-dom はレイアウトしない)。 */
function setGeometry(el: HTMLElement, geometry: { scrollHeight: number; clientHeight: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: geometry.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: geometry.clientHeight });
}

describe("classifyEndChange", () => {
  test("tells entering, the first load, an append, a shrink and no change apart", () => {
    expect(classifyEndChange(null, "s", 0)).toBe("entered");
    expect(classifyEndChange({ sid: "other", end: 10 }, "s", 10)).toBe("entered");
    expect(classifyEndChange({ sid: "s", end: 0 }, "s", 10)).toBe("initial-load");
    expect(classifyEndChange({ sid: "s", end: 10 }, "s", 20)).toBe("appended");
    expect(classifyEndChange({ sid: "s", end: 20 }, "s", 10)).toBe("shrank");
    expect(classifyEndChange({ sid: "s", end: 10 }, "s", 10)).toBe("unchanged");
  });
});

describe("useStickToBottom", () => {
  interface Props {
    end: number;
    atHead: boolean;
    visible: boolean;
    content: number;
    endShape?: boolean;
  }

  async function mountStick(initial: Partial<Props> = {}) {
    const { hold, calls, causes, moving } = recordingHold();
    const measured: boolean[] = [];
    let intents = 0;
    // Timeline が渡すのと同じく、render をまたいで同じ関数。
    const onScrollMeasured = (_scroller: HTMLElement, nearBottom: boolean) => {
      measured.push(nearBottom);
    };
    const onUserScrollIntent = () => {
      intents += 1;
    };
    function useProbe(props: Props) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const stick = useStickToBottom({
        sid: SID,
        ...props,
        scrollRef,
        scrollHold: hold,
        onScrollMeasured,
        onUserScrollIntent,
      });
      return { stick, scrollRef };
    }
    const hook = track(
      await renderHook(
        useProbe,
        { end: 0, atHead: true, visible: true, content: 0, ...initial },
        { extra: ({ scrollRef }) => h("div", { class: "scroller", ref: scrollRef }) },
      ),
    );
    const scroller = instanceOf(document.querySelector(".scroller"), HTMLElement, "scroller");
    return { hook, calls, causes, moving, measured, scroller, intents: () => intents };
  }

  /** 読み手が上へスクロールして、そこで測られた状態にする。 */
  async function scrollUp(scroller: HTMLElement): Promise<void> {
    setGeometry(scroller, { scrollHeight: 1000, clientHeight: 200 });
    await act(async () => {
      scroller.dispatchEvent(new Event("wheel"));
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
  }

  test("opening at the head goes to the bottom; opening at a position does not", async () => {
    const atHead = await mountStick();
    expect(atHead.calls).toEqual(["bottom"]);
    const pinned = await mountStick({ atHead: false });
    expect(pinned.calls).toEqual([]);
  });

  test("the first load goes to the bottom even when the reader is not near it", async () => {
    const { hook, calls, scroller } = await mountStick();
    await scrollUp(scroller);
    calls.length = 0;
    await hook.rerender({ end: 500, atHead: true, visible: true, content: 1 });
    expect(calls).toEqual(["bottom"]);
  });

  test("an append follows only a reader near the bottom", async () => {
    const { hook, calls, scroller } = await mountStick({ end: 100 });
    setGeometry(scroller, { scrollHeight: 1000, clientHeight: 200 });
    scroller.scrollTop = 800;
    calls.length = 0;
    await hook.rerender({ end: 200, atHead: true, visible: true, content: 1 });
    expect(calls).toEqual(["bottom"]);

    await scrollUp(scroller);
    calls.length = 0;
    await hook.rerender({ end: 300, atHead: true, visible: true, content: 2 });
    expect(calls).toEqual([]);

    await act(() => hook.current().stick.resumeFollowing());
    expect(calls).toEqual(["bottom"]);
    calls.length = 0;
    // 読み直しの後は、測り直しが来るまで最下部扱いで追う。
    await hook.rerender({ end: 400, atHead: true, visible: true, content: 2 });
    expect(calls).toEqual(["bottom"]);
  });

  test("an append does not move a reader at a position", async () => {
    const { hook, calls } = await mountStick({ end: 100, atHead: false });
    await hook.rerender({ end: 200, atHead: false, visible: true, content: 1 });
    expect(calls).toEqual([]);
  });

  test("becoming visible again goes to the bottom at the head", async () => {
    const { hook, calls } = await mountStick({ end: 100 });
    await hook.rerender({ end: 100, atHead: true, visible: false, content: 0 });
    calls.length = 0;
    await hook.rerender({ end: 100, atHead: true, visible: true, content: 0 });
    expect(calls).toEqual(["bottom"]);
  });

  // 追従は機械的な寄せ直しなので一瞬: cause を "user" にしない (高頻度の追記
  // ごとに smooth が重なると遅れて追いつかない)。
  test("following the bottom is a machine move", async () => {
    const { hook, calls, causes, scroller } = await mountStick({ end: 100 });
    setGeometry(scroller, { scrollHeight: 1000, clientHeight: 200 });
    scroller.scrollTop = 800;
    await hook.rerender({ end: 200, atHead: true, visible: true, content: 1 });
    expect(calls).toEqual(["bottom", "bottom"]);
    expect(causes.every((cause) => cause !== "user")).toBe(true);
  });

  // 末尾から日付の帯の ↑ で上へ smooth に動き始めた直後は、まだ最下部付近に
  // 見える。そこで測った「最下部付近」で追記に追従すると、押した移動が末尾へ
  // 引き戻されて消える。動いている途中は行き先で測り、追記にも追従しない。
  test("during a smooth move the bottom is measured at its destination, and an append does not pull to the bottom", async () => {
    const { hook, calls, moving, measured, scroller } = await mountStick({ end: 100 });
    setGeometry(scroller, { scrollHeight: 1000, clientHeight: 200 });
    moving.to = 300;
    await act(async () => {
      scroller.scrollTop = 790;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(measured).toEqual([false]);
    calls.length = 0;
    await hook.rerender({ end: 200, atHead: true, visible: true, content: 1 });
    expect(calls).toEqual([]);

    // ⤓ で末尾へ動いている途中なら、行き先で最下部付近: それでも追記で一瞬の
    // 追従をかけない (行き先を保つのは保持の側で、動き終わりに伸びた末尾へ置き
    // 直す)。
    moving.to = 800;
    await act(async () => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(measured).toEqual([false, true]);
    await hook.rerender({ end: 300, atHead: true, visible: true, content: 2 });
    expect(calls).toEqual([]);

    // 動き終わった後の追記は、最下部付近なので今までどおり追う。
    moving.to = null;
    await hook.rerender({ end: 400, atHead: true, visible: true, content: 2 });
    expect(calls).toEqual(["bottom"]);
  });

  // 末尾の経過時間の上の agent の数の行が出入りする (追記無しに末尾の高さが
  // 変わる) 時も、追記と同じく最下部付近の読み手だけを、一瞬で末尾へ寄せる
  // (DR-0054 §4)。読み手が自分で最下部まで来た後は保持が無く、scroll anchoring
  // の無い WebKit では寄せないと伸びた分だけ末尾が隠れる。
  test("a change of the end's shape follows only a reader near the bottom, as a machine move", async () => {
    const { hook, calls, causes, moving, scroller } = await mountStick({
      end: 100,
      endShape: false,
    });
    setGeometry(scroller, { scrollHeight: 1000, clientHeight: 200 });
    scroller.scrollTop = 800;
    calls.length = 0;
    causes.length = 0;
    await hook.rerender({ end: 100, atHead: true, visible: true, content: 1, endShape: true });
    expect(calls).toEqual(["bottom"]);
    expect(causes.every((cause) => cause !== "user")).toBe(true);

    // The same shape again is no change.
    calls.length = 0;
    await hook.rerender({ end: 100, atHead: true, visible: true, content: 1, endShape: true });
    expect(calls).toEqual([]);

    // During a smooth move the reader's destination is kept.
    moving.to = 300;
    await hook.rerender({ end: 100, atHead: true, visible: true, content: 1, endShape: false });
    expect(calls).toEqual([]);
    moving.to = null;

    await scrollUp(scroller);
    calls.length = 0;
    await hook.rerender({ end: 100, atHead: true, visible: true, content: 1, endShape: true });
    expect(calls).toEqual([]);
  });

  // 開いた時の値は変化として数えない (開いた時の寄せだけ)。
  test("the end's shape when opening is no change", async () => {
    const { calls } = await mountStick({ end: 100, endShape: true });
    expect(calls).toEqual(["bottom"]);
  });

  test("a change of the end's shape does not move a reader at a position", async () => {
    const { hook, calls } = await mountStick({ end: 100, atHead: false, endShape: false });
    await hook.rerender({ end: 100, atHead: false, visible: true, content: 0, endShape: true });
    expect(calls).toEqual([]);
  });

  test("a scroll is measured and reported, and the reader's own scrolling is passed on", async () => {
    const { hook, measured, scroller, intents } = await mountStick();
    expect(measured).toEqual([]);
    await scrollUp(scroller);
    expect(measured).toEqual([false]);
    expect(intents()).toBe(1);
    // 内容が変わっても読み手は動いていないので、測らない。
    scroller.scrollTop = 800;
    await hook.rerender({ end: 0, atHead: true, visible: true, content: 1 });
    expect(measured).toEqual([false]);
  });
});

describe("usePositionPin and usePositionLanding", () => {
  interface Props {
    position: string;
    status: "loading" | "loaded";
    parsedVersion: number;
    agent?: AgentRef | null;
    filter?: TimelineFilter | null;
  }

  const UUIDS = [uuidOf("u", 1), uuidOf("u", 2)];

  async function mountPin(initial: Props) {
    const { hold, calls, causes } = recordingHold();
    const parsedBy = new Map<number, readonly never[]>();
    function useProbe({ position, status, parsedVersion, agent, filter }: Props) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      const pin = usePositionPin({
        sid: SID,
        agent: agent ?? null,
        currentPosition: position,
        currentFilter: filter ?? null,
      });
      let parsed = parsedBy.get(parsedVersion);
      if (parsed === undefined) {
        parsed = [];
        parsedBy.set(parsedVersion, parsed);
      }
      usePositionLanding({
        sid: SID,
        agent: agent ?? null,
        currentPosition: position,
        currentFilter: filter ?? null,
        timelineStatus: status,
        parsed,
        scrollRef,
        scrollHold: hold,
        tracker: pin.tracker,
        // The rows here are all drawn (no fold to open) and no `seek`.
        rowOffset: () => undefined,
        openFoldsAt: () => {},
        mountRevision: 0,
        seek: false,
        seekOlder: () => Promise.resolve(null),
        onMissing: () => {},
        arrivedAnew: true,
      });
      return { pin, scrollRef };
    }
    const hook = track(
      await renderHook(useProbe, initial, {
        extra: ({ scrollRef }) =>
          h(
            "div",
            { class: "scroller", ref: scrollRef },
            UUIDS.map((uuid) => h("div", { key: uuid, "data-timeline-uuid": uuid })),
          ),
      }),
    );
    const scroller = instanceOf(document.querySelector(".scroller"), HTMLElement, "scroller");
    return { hook, calls, causes, scroller };
  }

  test("a position from outside lands once, and again only after going back to the head", async () => {
    const target = UUIDS[1] ?? "";
    const { hook, calls } = await mountPin({
      position: target,
      status: "loaded",
      parsedVersion: 0,
    });
    expect(calls).toEqual([`element:${target}`]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 1 });
    expect(calls).toEqual([`element:${target}`]);

    await hook.rerender({ position: "head", status: "loaded", parsedVersion: 1 });
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 1 });
    expect(calls).toEqual([`element:${target}`, `element:${target}`]);
  });

  // 位置の行が無い時は head に戻し、末尾へ即時に移動する (先頭に残さない)。
  test("nothing lands before the transcript is loaded; a position not loaded falls back to the head at the bottom", async () => {
    const { hook, calls, causes } = await mountPin({
      position: uuidOf("u", 9),
      status: "loading",
      parsedVersion: 0,
    });
    expect(calls).toEqual([]);
    expect(navigations).toEqual([]);
    await hook.rerender({ position: uuidOf("u", 9), status: "loaded", parsedVersion: 0 });
    expect(navigations).toEqual([timelineHref(SID)]);
    expect(calls).toEqual(["bottom"]);
    expect(causes).toEqual(["machine"]);
  });

  test("a click selects without landing, and clicking the selected one clears it", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, calls } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
    });
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations).toEqual([timelineHref(SID, target)]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0 });
    expect(calls).toEqual([]);
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations.at(-1)).toBe(timelineHref(SID));
  });

  // DR-0050 §4: the filter is the URL's query beside the position, and no
  // write of the position may drop it.
  test("selecting, clearing and returning to the head keep the filter", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, scroller } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
      filter: "say",
    });
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations).toEqual([timelineHref(SID, target, "say")]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: "say" });
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations.at(-1)).toBe(timelineHref(SID, "head", "say"));
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: "say" });
    hook.current().pin.onUserScrollIntent();
    hook.current().pin.onScrollMeasured(scroller, true);
    expect(navigations.at(-1)).toBe(timelineHref(SID, "head", "say"));
    await hook.rerender({
      position: uuidOf("u", 9),
      status: "loaded",
      parsedVersion: 0,
      filter: "permit",
    });
    expect(navigations.at(-1)).toBe(timelineHref(SID, "head", "permit"));
  });

  // A click on an item under a filter (DR-0050 §6, DR-0058 §6): the filter comes off and the
  // position is landed on as if arrived at from outside, the one already
  // selected under the filter included. Taking the filter off at that
  // position otherwise (「TL に戻る」, the badge) does not land.
  test("landOn takes the filter off and lands, even on the position already selected", async () => {
    const target = UUIDS[1] ?? "";
    const { hook, calls } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
      filter: "permit",
    });
    await act(() => hook.current().pin.selectPosition(target));
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: "permit" });
    expect(calls).toEqual([]);

    await act(() => hook.current().pin.landOn(target));
    expect(navigations.at(-1)).toBe(timelineHref(SID, target, null, true));
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: null });
    expect(calls).toEqual([`element:${target}`]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 1, filter: null });
    expect(calls).toEqual([`element:${target}`]);
  });

  test("taking the filter off at the selected position does not land on it", async () => {
    const target = UUIDS[1] ?? "";
    const { hook, calls } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
      filter: "permit",
    });
    await act(() => hook.current().pin.selectPosition(target));
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: "permit" });
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: null });
    expect(calls).toEqual([]);
  });

  // Pressing the bar is a mousedown on the scroller, which counts as the
  // reader's own scrolling; the bottom measured after the filter came off and
  // before the landing must not take the position the bar moved to away.
  test("the press before landOn does not count: the bottom measured before landing keeps the position", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, scroller } = await mountPin({
      position: "head",
      status: "loading",
      parsedVersion: 0,
      filter: "permit",
    });
    hook.current().pin.onUserScrollIntent();
    await act(() => hook.current().pin.landOn(target));
    await hook.rerender({ position: target, status: "loading", parsedVersion: 0, filter: null });
    hook.current().pin.onScrollMeasured(scroller, true);
    expect(navigations).toEqual([timelineHref(SID, target, null, true)]);
  });

  // URL を開いた・戻る / 進むで来た位置への着地は位置の復元なので一瞬。この TL
  // の操作 (フィルタの間の項目のクリック、landOn) で来た着地は読み手が押した移動
  // なので smooth。押した移動の印はその 1 回の着地で使い切り、次に URL で来た
  // 位置は一瞬に戻る。
  test("landing from the URL is a machine move, and the one landOn starts is the user's", async () => {
    const [first, second] = UUIDS;
    const { hook, causes } = await mountPin({
      position: first ?? "",
      status: "loaded",
      parsedVersion: 0,
      filter: "permit",
    });
    expect(causes).toEqual(["machine"]);

    await act(() => hook.current().pin.landOn(second ?? ""));
    await hook.rerender({
      position: second ?? "",
      status: "loaded",
      parsedVersion: 0,
      filter: null,
    });
    expect(causes).toEqual(["machine", "user"]);

    await hook.rerender({ position: "head", status: "loaded", parsedVersion: 0, filter: null });
    await hook.rerender({
      position: first ?? "",
      status: "loaded",
      parsedVersion: 0,
      filter: null,
    });
    expect(causes).toEqual(["machine", "user", "machine"]);
  });

  test("landOn from the head lands on the position it moves to", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, calls } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
      filter: "permit",
    });
    await act(() => hook.current().pin.landOn(target));
    expect(navigations).toEqual([timelineHref(SID, target, null, true)]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, filter: null });
    expect(calls).toEqual([`element:${target}`]);
  });

  // DR-0073 §2・§7: an agent's Timeline selects positions too, written last in
  // its own path (never with a filter or seek, §8). The session's own
  // Timeline's position to return to is left as it was: an agent's row is not
  // a row of the session's own Timeline.
  test("an agent Timeline selects positions in its own path and leaves the session's", async () => {
    const agent: AgentRef = { agentId: "a0123456789abcdef" };
    const target = UUIDS[0] ?? "";
    rememberTimelinePosition(SID, uuidOf("a", 7));
    const { hook, calls, scroller } = await mountPin({
      position: "head",
      status: "loaded",
      parsedVersion: 0,
      agent,
    });
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations).toEqual([agentTimelineHref(SID, agent, target)]);
    await hook.rerender({ position: target, status: "loaded", parsedVersion: 0, agent });
    expect(calls).toEqual([]);
    await act(() => hook.current().pin.selectPosition(target));
    expect(navigations.at(-1)).toBe(agentTimelineHref(SID, agent));
    hook.current().pin.onScrollMeasured(scroller, false);
    expect(rememberedTimelinePosition(SID)).toBe(uuidOf("a", 7));
    rememberTimelinePosition(SID, "head");
  });

  // DR-0073 §3: a position in the URL of an agent's Timeline is landed on as
  // the session's own is (a machine move), and one not loaded falls back to
  // the agent's head, not to the session's.
  test("an agent Timeline lands on its URL's position and falls back to its own head", async () => {
    const agent: AgentRef = { agyid: "0f1e2d3c-4b5a-4968-8776-655443322110" };
    const target = UUIDS[1] ?? "";
    const { hook, calls, causes } = await mountPin({
      position: target,
      status: "loaded",
      parsedVersion: 0,
      agent,
    });
    expect(calls).toEqual([`element:${target}`]);
    expect(causes).toEqual(["machine"]);
    await hook.rerender({ position: uuidOf("u", 9), status: "loaded", parsedVersion: 0, agent });
    expect(navigations).toEqual([agentTimelineHref(SID, agent)]);
    expect(calls).toEqual([`element:${target}`, "bottom"]);
  });

  test("at the bottom the position is dropped only after the reader scrolled there", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, scroller } = await mountPin({
      position: target,
      status: "loaded",
      parsedVersion: 0,
    });
    hook.current().pin.onScrollMeasured(scroller, true);
    expect(navigations).toEqual([]);
    hook.current().pin.onUserScrollIntent();
    hook.current().pin.onScrollMeasured(scroller, true);
    expect(navigations).toEqual([timelineHref(SID)]);
  });

  test("scrolling done before going back to the head does not drop a position arrived at later", async () => {
    const target = UUIDS[0] ?? "";
    const { hook, scroller } = await mountPin({
      position: target,
      status: "loaded",
      parsedVersion: 0,
    });
    hook.current().pin.onUserScrollIntent();
    await hook.rerender({ position: "head", status: "loaded", parsedVersion: 0 });
    // 戻ってきた位置へ着地する前 (読み込み中) に、スクロール位置の復元で
    // 最下部が測られる。
    await hook.rerender({ position: target, status: "loading", parsedVersion: 0 });
    hook.current().pin.onScrollMeasured(scroller, true);
    expect(navigations).toEqual([]);
  });
});
