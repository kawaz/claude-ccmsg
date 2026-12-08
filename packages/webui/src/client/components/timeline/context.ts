// Timeline 直下でだけ供給できる共有状態の context と、それを読む hook。
import { createContext } from "preact";
import { useCallback, useContext, useEffect, useLayoutEffect, useState } from "preact/hooks";
import { type PeerInfo } from "@ccmsg/protocol";
import { type RoomState } from "../../store.ts";
import { useResettableState } from "../../useKeyedState.ts";
import { type FilePathResolveCtx } from "../../filepath-ref.ts";
import { FoldOpenStore } from "../../fold-open-store.ts";
import {
  defaultTimelineAutoOpen,
  type TimelineAutoOpenSettings,
} from "../../timeline-auto-open.ts";
import { type TimelineAutoOpenContextValue } from "./useAutoOpenSettings.ts";
import { type ItemRawLookup } from "./useTranscriptModel.ts";
import { type ScrollHold } from "../../useScrollHold.ts";
import { type TimelineFilter } from "../../locator.ts";

export const ItemRawContext = createContext<ItemRawLookup | null>(null);

/** The session's bookmarks for the items' ☆ / ⭐ (DR-0058 §2): which rows are
 * bookmarked, and the way to set one. Null where an item cannot be
 * bookmarked: outside a session's own Timeline (an agent's Timeline has
 * positions but no bookmarks, DR-0073 §8). */
export interface TimelineBookmarks {
  marked: ReadonlySet<string>;
  /** Bookmark the row `uuid` (`on`) or take it off. */
  set: (uuid: string, on: boolean) => void;
}
export const TimelineBookmarksContext = createContext<TimelineBookmarks | null>(null);

/** The filter the Timeline shows its items under (DR-0050 §4), for the items
 * to clamp their body to (useFilterClamp). Null without one, and in an agent's
 * Timeline. */
export const TimelineFilterContext = createContext<TimelineFilter | null>(null);

/** The Timeline's position (the URL's `/timeline/<uuid>`, `head` without one)
 * and what a click on an item does with the item's uuid: select it, or under
 * a filter move to it (DR-0058 §6). Every item with a uuid reads it, the
 * boundary bubbles and a fold's rows alike (DR-0058 §2). `select` keeps its
 * identity while the position does not change, so the memoized fold rows
 * re-render only when the position moves. Null outside a Timeline. */
export interface TimelinePosition {
  position: string;
  select: (uuid: string) => void;
}
export const TimelinePositionContext = createContext<TimelinePosition | null>(null);

/** この Timeline の scroller の位置を動かし保つもの (useScrollHold)。TL の中の
 * リンクやボタンが同じ TL の別の位置へ動かす時に使う。TL の外では null。 */
export const TimelineScrollHoldContext = createContext<ScrollHold | null>(null);

export const AgentTimelineHrefsContext = createContext<ReadonlyMap<string, string>>(new Map());
/** agent の名前 → 名前の右に出す model / effort (`agentEngineLabelsByName`)。 */
export const AgentEngineLabelsContext = createContext<ReadonlyMap<string, string>>(new Map());
export const FileToolSidContext = createContext("");

/** Sender-scoped `FilePathResolveCtx` for the session that this Timeline pane
 * belongs to: TL displays this session's own transcript, so the "sender" of every assistant / thinking segment is the session owner
 * itself, and `filepath[:LINE[:COL]]` inline-code tokens should resolve
 * against that session's own cwd/repo_root. Undefined when the daemon has
 * not yet announced the peer row (rare — cleared to plain code, same as
 * before this DR). The `LinkedMarkdownView` at each MarkdownView call site
 * consumes this via useContext. */
export const SessionFilePathCtxContext = createContext<FilePathResolveCtx | undefined>(undefined);

export const TimelineAutoOpenContext = createContext<TimelineAutoOpenContextValue>({
  settings: defaultTimelineAutoOpen(false),
  revision: 0,
});

/** Open/closed state for every fold in this Timeline, so that nav can open one
 * whose body is not mounted yet. The value is a store object created once per
 * Timeline, never a new object per toggle — see fold-open-store.ts. */
export const FoldOpenContext = createContext<FoldOpenStore>(new FoldOpenStore());

/**
 * A fold's own view of that store: `open` for the `<details>`, `mountBody` for
 * whether to render the body at all.
 *
 * A closed fold's body is 72-96% of a real transcript
 * (docs/findings/2026-08-12-timeline-windowing-design.md) and none of it is
 * visible until the fold opens, so it is not rendered until then. A closed
 * `<details>` is exactly as tall either way, so nothing above or below it
 * moves when the body appears — this buys the node count without any of the
 * scroll-anchoring machinery a windowed list would need.
 *
 * `mountBody` stays true once opened, so closing does not throw away state the
 * reader can see (a translated thinking segment, an item toggled to jsonl).
 */
export function useFoldOpen(
  key: string,
  defaultOpen: boolean,
): {
  open: boolean;
  mountBody: boolean;
  setOpen: (open: boolean) => void;
} {
  const store = useContext(FoldOpenContext);
  const [, bump] = useState(0);
  // Subscribed in a layout effect: those run in the commit, before any
  // effect, so a fold opened by an effect of the same commit (the Timeline's
  // landing on a row inside it, usePositionLanding) is not missed.
  useLayoutEffect(() => store.subscribe(key, () => bump((n) => n + 1)), [store, key]);
  const open = store.isOpen(key, defaultOpen);
  useEffect(() => {
    if (open) store.markMounted(key);
  }, [store, key, open]);
  const setOpen = useCallback((next: boolean) => store.set(key, next), [store, key]);
  return { open, mountBody: open || store.isBodyMounted(key), setOpen };
}

/** Fold group 内で peer 発 CcmsgBubble を描画するために Timeline 直下から
 * 供給する共有状態 (peer 発 ccmsg は boundary から外し、fold group 内で
 * thinking/agent と同格に扱う)。
 *
 * - now: 相対時刻の再描画 tick (useNow)
 * - rooms/peers: CcmsgBubble の rich 表示 (identicon / hue / filepath-linker) に必要な投影
 * - visibleCcmsgKeys: `ccmsgRenderTargets` で確定済みの描画対象 key 集合
 *   (boundary 側と共有し、同一 ccmsg の二重表示を防ぐ)
 */
export interface CcmsgRenderCtxValue {
  now: number;
  rooms: ReadonlyMap<string, RoomState>;
  peers: readonly PeerInfo[];
  visibleCcmsgKeys: ReadonlySet<string>;
}
export const CcmsgRenderContext = createContext<CcmsgRenderCtxValue | null>(null);

export function useCategoryOpen(
  category: Exclude<keyof TimelineAutoOpenSettings, "items">,
): [boolean, (open: boolean) => void] {
  const { settings, revision } = useContext(TimelineAutoOpenContext);
  // 自動展開の設定が変わる (revision が進む) たびに、その設定の既定値へ戻す。
  return useResettableState([revision], () => settings[category]);
}

/** エージェントの TL への依頼文 (subagent の TL の親からの依頼、agy の TL の
 * `USER_INPUT`) の fold の開閉。agent との通信 (A) の既定とは別に、既定で開く
 * (DR-0073 §12): TL を開いた時に何を依頼されたかを読める状態にするため。
 * 自動展開の設定が変わるたびに、A の項目と同じく既定 (開く) へ戻す。 */
export function useAgentRequestOpen(): [boolean, (open: boolean) => void] {
  const { revision } = useContext(TimelineAutoOpenContext);
  return useResettableState([revision], () => true);
}
