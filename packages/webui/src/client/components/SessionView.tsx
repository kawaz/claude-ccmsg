// Top-level "session" screen (DR-0008 Files pane, DR-0009 Timeline pane,
// DR-0020 Status tab). Selected via the `#s<sid>[:<path>]` (Files) or
// `#t<sid>` (Timeline) locator (App.tsx routes here when state.view is
// "session" or "timeline"). Files/Timeline/Status all
// share one sid-keyed SessionTreeState cache so switching tabs never
// refetches what's already loaded.
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import type { AgentInfo, PeerInfo, PromptDraftRecord } from "@ccmsg/protocol";
import {
  DEFAULT_TIMELINE_SEARCH,
  sessionEnded,
  type AppState,
  type SessionTreeState,
} from "../store.ts";
import { lookUpSession } from "../session-lookup.ts";
import {
  fileHref,
  filesHref,
  statusHref,
  terminalHref,
  timelineHref,
  type AgentRef,
  type SessionTab,
} from "../locator.ts";
import { replaceNavigation } from "../navigation.ts";
import { hasSessionTranscript, sessionTimelineSource } from "../utils.ts";
import {
  isSessionBookmarked,
  type SessionBookmark,
  sessionBookmarkForSid,
  sessionBookmarkFromHit,
  sessionBookmarkFromLive,
} from "../session-bookmarks.ts";
import { cleanupStaleFilesViews, loadFilesView } from "../files-view-store.ts";
import { AppContext, useApp } from "../context.ts";
import { pausableStore, sameJson, shallowEqual, useStoreState } from "../useStore.ts";
import { useEffectEvent } from "../useEffectEvent.ts";
import { FilesPanes } from "./FilesPanes.tsx";
import { useSessionCommentsState } from "./session-comments.ts";
import { SessionCommentsContext } from "./timeline/comment-context.ts";
import { TimelinePanes } from "./TimelinePanes.tsx";
import { StatusPanel, useSessionRestart } from "./StatusPanel.tsx";
import {
  type ComposerOpenRequest,
  EditDraftContext,
  OpenComposerContext,
  SessionInputComposer,
} from "./SessionInputComposer.tsx";
import { TerminalPanel } from "./TerminalPanel.tsx";
import { sessionInputReadiness, terminalAbsenceNotice } from "./session-input.ts";
import { Tabs, type TabItem } from "./Tabs.tsx";
import { StarMark } from "./StarMark.tsx";
import { SessionPaneToggle } from "./PaneTreeToggle.tsx";

/** The Timeline's, wherever sessionTimelineSource is `"none"` (the Status
 * tab draws its usual frame instead, DR-0020). Names all three sources that
 * came up empty and the one way left to open the session, since a sid with no
 * peer, no bookmarked/searched file and no agents row is one nothing on this
 * screen can resolve to a jsonl (its lookup by sid found nothing either, or is
 * still out). A session connected to ccmsg that names no transcript yet is not
 * one of these: its Timeline is empty until the transcript comes. Exported so
 * the style catalog's disabled-tab specimen shows the same words the app
 * does. */
export const NO_TRANSCRIPT_MESSAGE =
  "transcript が見つかりません (ccmsg 未接続 + 実行中セッション一覧にも無し)。Session Search から開き直してください";

/** Terminal appears only for sessions that have one — an always-present but
 * dead Terminal tab would invite clicks that do nothing. Timeline instead
 * stays, and goes disabled only for a sid nothing names
 * (sessionTimelineSource `"none"`), because that is the unusual case and
 * saying so is more useful than hiding it. A running session is never one of
 * these, its transcript there yet or not (kawaz 2026-12-08). */
export function sessionTabItems(
  sid: string,
  timelineOpens: boolean,
  hasTerminal: boolean,
): TabItem<SessionTab>[] {
  return [
    { id: "files", label: "Files", href: filesHref(sid) },
    timelineOpens
      ? { id: "timeline", label: "Timeline", href: timelineHref(sid) }
      : {
          id: "timeline",
          label: "Timeline",
          disabled: true,
          title: NO_TRANSCRIPT_MESSAGE,
        },
    { id: "status", label: "Status", href: statusHref(sid) },
    ...(hasTerminal
      ? [
          {
            id: "terminal",
            label: "Terminal",
            href: terminalHref(sid),
          } satisfies TabItem<SessionTab>,
        ]
      : []),
  ];
}

const EMPTY_TREE: SessionTreeState = {
  dirs: new Map(),
  dirErrors: new Map(),
  expanded: new Set(),
  selectedPath: null,
  selectedLineRange: null,
  selectedFrom: null,
  selectedSection: null,
  selectedEdit: false,
  file: null,
  timeline: { status: "idle", lines: [], start: 0, end: 0, size: 0, atStart: false },
  timelineSearch: { ...DEFAULT_TIMELINE_SEARCH },
};

/** What the bookmark button bookmarks for this session (DR-0021 §2.4): the record the
 * session left — its bookmark, else the search hit it was opened from, else one
 * built from what it reports live — placed in its directory: the live peer's
 * cwd when connected, else the record's. Null when no directory is known:
 * there is nothing to bookmark. */
function bookmarkCandidate(
  sessionBookmarks: AppState["sessionBookmarks"],
  sid: string,
  tree: SessionTreeState,
  peer: PeerInfo | undefined,
  agent: AgentInfo | undefined,
): SessionBookmark | null {
  const bookmarked = sessionBookmarkForSid(sessionBookmarks, sid);
  const stored = bookmarked ?? tree.searchHit;
  const cwd = peer?.cwd ?? (stored ? stored.cwd : agent?.cwd);
  if (!cwd) return null;
  if (bookmarked) return { ...bookmarked, cwd };
  if (tree.searchHit) return sessionBookmarkFromHit({ ...tree.searchHit, cwd });
  return sessionBookmarkFromLive(sid, cwd, peer, agent);
}

export function SessionView({
  sid,
  tab,
  agent,
  active,
}: {
  sid: string;
  tab: SessionTab;
  agent: AgentRef | null;
  active: boolean;
}) {
  const { store: appStore, ws } = useApp();
  // この表示と配下が読む store。隠れている間 (App の LRU が別セッションの表示を
  // mount したまま残している間) は変更の通知を止め、誰にも見えない変化で
  // Timeline ごと描き直さない。表示に戻った時に、隠れている間の変化を 1 度に
  // 映す。配下へは context で配る。
  const [store] = useState(() => pausableStore(appStore));
  const app = useMemo(() => ({ store, ws }), [store, ws]);
  useLayoutEffect(() => {
    if (active) store.resume();
    else store.pause();
  }, [active, store]);
  const slice = useStoreState(
    store,
    (s) => ({
      tree: s.sessionTrees.get(sid) ?? EMPTY_TREE,
      sessionStatus: s.sessionStatuses.get(sid),
      sessionBookmarks: s.sessionBookmarks,
      terminalGatewayUrl: s.terminalGatewayUrl,
      connStatus: s.connStatus,
      peerCount: s.peers.length,
      entryArrivedAnew: s.entryArrivedAnew,
    }),
    shallowEqual,
  );
  const peer = useStoreState(store, (s) => s.peers.find((p) => p.sid === sid), sameJson);
  const agentForSid = useStoreState(
    store,
    (s) => (sid ? s.agents.find((a) => a.sessionId === sid) : undefined),
    sameJson,
  );
  const ended = useStoreState(store, (s) => sessionEnded(s, sid));
  const tree = slice.tree;
  // Tabs opened at least once stay mounted (hidden) so switching back keeps
  // their scroll and local state. It remembers earlier renders' tabs, so it is
  // state, brought up to date during render: setting it here re-runs this
  // render before anything is committed.
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<SessionTab>>(() => new Set([tab]));
  if (!visitedTabs.has(tab)) setVisitedTabs(new Set([...visitedTabs, tab]));
  // Design rationale: scroll positions are left to the browser. Hiding this
  // view (`hidden` below, when App's LRU keeps it behind another session) or a
  // tab panel keeps every scroller's position: Chromium and WebKit both give an
  // element its scroll offset back when its `display: none` ancestor is shown
  // again, without a scroll event, as long as the element is not moved in the
  // DOM meanwhile (App mounts the kept views in `sessionViewMountOrder` so that
  // none of them moves). Recording them here would mean reading the
  // layout of the view's elements, and in Chromium each such read on an
  // element inside a closed <details> (a Timeline fold) runs a layout of the
  // whole document: on a Timeline read to its start that is minutes of a
  // frozen tab (docs/findings/2026-11-05-older-tab-freeze-fix.md).

  // This view unmounts only when App's LRU drops the session (App.tsx). Its
  // cached transcript is then released: `SessionTreeState.timeline` is the
  // largest thing the store holds per session (megabytes for a long one) and
  // has no other release path, so keeping it would grow the store by a full
  // transcript for every session ever opened. Nothing is lost — Timeline's
  // revisit effect re-reads the tail on every arrival anyway. The rest of the
  // tree (dir listings, expanded set, selected path) is reused on revisit and
  // stays.
  useEffect(() => () => store.dispatch({ type: "timeline/evicted", sids: [sid] }), [store, sid]);

  // Status/Timeline の status データ源は transcript fold (DR-0020 §3.1) —
  // 接続中セッションが申告した transcript_path、無ければ sid から解決した
  // `<configDir>/projects/<project>/<sid>.jsonl` (daemon の resolveTranscript
  // virtualConfigDirs)。early return より前 = hooks 位置で要るのでここで引く。
  // Terminal タブは daemon の config.json で terminal_gateway_url が設定されて
  // いる場合にのみ表示し、未設定ユーザには機能自体を隠す。iframe を出すのは
  // agent の hyoui_session_id が解決済みの時 (無いと iframe の src が組めない)。
  const hyouiSessionId = agentForSid?.hyoui_session_id;
  const terminalGatewayUrl = slice.terminalGatewayUrl;
  // 端末が無い・分からないと分かっているセッション (daemon の input_readiness が
  // no_terminal / no_module / ended) では、タブを出したうえで iframe の代わりに
  // 理由と次の行動を出す。黒いままの iframe では再描画待ちか端末が無いのか見分けが
  // つかない。
  const terminalAbsence = terminalAbsenceNotice(sessionInputReadiness(peer, slice.sessionStatus));
  const hasTerminal = !!terminalGatewayUrl && (!!hyouiSessionId || terminalAbsence !== null);
  // Status の購読のゲート (DR-0021 §2.4/§3.1) — 導出は
  // hasSessionTranscript を見る。agent-only 行 (peer 無し、agents の行
  // --json` に居る) でも jsonl は読めるので両タブとも表示する。Timeline の live
  // tail だけは transcript_subscribe が接続中セッションを要求するため静的
  // read になる (Timeline 自身の refresh ボタンで読み直す)。Status の fold は
  // daemon 側が jsonl を直接 tail するので未接続でも更新が届く。接続したら
  // 5s の agents poll と peers push がこの component を再描画し、通常の
  // subscribe 経路に切り替わる。
  const storedHit = sid
    ? (sessionBookmarkForSid(slice.sessionBookmarks, sid) ?? tree.searchHit)
    : undefined;
  const hasTranscript = hasSessionTranscript(peer, storedHit?.file, !!agentForSid);
  // Timeline タブが表示するもの (sessionTimelineSource、kawaz 2026-12-08)。
  // ccmsg に接続済みで transcript をまだ名乗らないセッション (prompt なしで起動した直後) は、空の Timeline を表示し、タブを無効にしない。
  // 最初の prompt で transcript が作られると daemon が peers の行に transcript_path を載せて配信し、この値が "transcript" に変わって TimelinePanes が読み込みと購読を始める。
  const timelineSource = sessionTimelineSource(peer, storedHit?.file, !!agentForSid);
  // The bookmark button acts on this session's directory (bookmarkCandidate). No
  // directory means nothing to bookmark, so the button is not shown.
  const bookmarkTarget = bookmarkCandidate(slice.sessionBookmarks, sid, tree, peer, agentForSid);
  const bookmarked = isSessionBookmarked(slice.sessionBookmarks, bookmarkTarget?.cwd);
  // Re-hello may keep the same sid while changing transcript/root metadata.
  // Include the concrete fold source in the subscription effect deps so the
  // daemon's subscribe path can invalidate/rebuild its DR-0020/DR-0024 cache.
  // A session with no peer folds from the sid alone (already a dep), so the
  // null here is itself the "virtual source" value — and a later connect flips
  // it to a string, re-subscribing onto the announced path.
  const statusSource = peer?.transcript_path
    ? `${peer.transcript_path}\n${peer.repo_root ?? peer.cwd}`
    : null;

  // Status データ購読 (DR-0020 Phase 2/3, DR-0024): Status/Timeline に加え
  // Files タブも touched_files を要るため、この 3 タブのどれかが開いている間
  // subscribe する。Terminal に切り替わる/セッションが変わる/unmount のいずれかで
  // unsubscribe + キャッシュ破棄する。ひとつの effect が 3 タブの需要を兼ねる
  // — タブ別に effect を分けると、同じ (sid) への
  // subscribe が daemon 側で Set 的に重複排除される一方 unsubscribe は
  // 無条件にその sid を切るため、"片方の tab を閉じたらもう片方の生きた
  // 購読まで道連れで消える" 事故になる。deps は tab そのものではなく
  // 「購読が必要か」の boolean (needsStatus) — tab を直接 deps に入れると
  // Status↔Timeline の切替のたびに unsubscribe→re-subscribe が走り、daemon
  // 側は購読者 0 の時点で fold を破棄するため毎回 transcript 全量 rescan +
  // UI は cleared→loaded の間「読み込み中…」に戻るちらつきになる。
  //
  // サイドバーのミニバッジ (SessionList.tsx) はここで作った
  // `state.sessionStatuses` を読むだけの受動的な消費者 — つまりバッジが出る
  // のは「今まさに Files/Status/Timeline タブを開いているセッション」だけ
  // (DR-0020 §2.1 (a) 案: 全 peer 常時 subscribe はコストに見合わないため、
  // 実装コストとのトレードオフでこちらを採用。全 peer 分の完全なバッジは
  // Phase 3 後続に持ち越す)。
  const needsStatus = tab === "files" || tab === "status" || tab === "timeline";
  // 購読が失敗した理由。daemon が jsonl を解決できない (session_not_found /
  // not_found) セッションでは snapshot が永久に来ないので、StatusPanel を
  // 「読み込み中…」のまま固まらせずここで理由を出す。購読をやり直すたびに
  // null へ戻す。
  const [statusError, setStatusError] = useState<string | null>(null);
  // The Status tab's 再起動 (DR-0028 「restart」), held here so its result
  // outlives the Status panel, which goes while the session's old process is
  // gone and the resumed one has not come back.
  const restart = useSessionRestart(sid, (target, ask) => ws.sessionRestart(target, ask));
  // The session's input (SessionInputComposer) is there while the session is
  // alive: among the peers (connected to ccmsg) or among the agents' rows
  // (its process runs, ccmsg not started).
  const hasInput = !!peer || !!agentForSid;
  // What the session's input writes a comment on and what its 💬 filter
  // selects, for its Timeline, its Files and its input alike (DR-0062 §3,
  // §12).
  const commentHost = useSessionCommentsState(peer?.repo_root ?? peer?.cwd, peer?.cwd, hasInput);
  const letGoOfComment = commentHost.setWriting;
  // The composer's open is its own state; what in the Timeline asks for it
  // (まとめて許可 on a permit bubble, DR-0040 §7) reaches it through this request,
  // with the text to put into an empty textarea. What is asked for is the
  // main tab's, so the comment tab lets go of what it writes on. The callback
  // keeps one identity so the context does not change per render.
  const [composerOpenRequest, setComposerOpenRequest] = useState<ComposerOpenRequest>({
    seq: 0,
  });
  const openComposer = useCallback(
    (fill: string) => {
      letGoOfComment(null);
      setComposerOpenRequest((prev) => ({ seq: prev.seq + 1, fill }));
    },
    [letGoOfComment],
  );
  // The preview area's 直す (DR-0062 §15): the composer opens with the queued
  // draft to change.
  const editDraft = useCallback(
    (draft: PromptDraftRecord) => {
      letGoOfComment(null);
      setComposerOpenRequest((prev) => ({ seq: prev.seq + 1, draft }));
    },
    [letGoOfComment],
  );
  // A session nothing here says the transcript of — no peer, no agents row, no
  // bookmark nor search hit (one that ended: its peer and agents row go with
  // it) — is looked up with the daemon (lookUpSession), once each time it comes
  // to that (opened so, or ending while open). What is found is the hit the
  // session would have been opened from (`searchHit`), so its Status and
  // Timeline read and fold the transcript, and its cwd is the one the Status
  // tab's launch and fork use. Nothing found leaves it as it is here: the 404
  // for a sid naming nothing is the navigation's to show (navigation.ts), which
  // asks the same lookup before it lets a URL in.
  const unlocated = !peer && !agentForSid && storedHit === undefined;
  useEffect(() => {
    if (!active || !sid || !unlocated) return;
    if (slice.connStatus !== "connected") return;
    // An "unknown" answer (the socket closed meanwhile) is asked again on the
    // next connStatus flip to "connected".
    void lookUpSession(ws, store, sid);
  }, [active, sid, unlocated, slice.connStatus, store, ws]);

  const followsStatus =
    active && !!sid && needsStatus && hasTranscript && slice.connStatus === "connected";
  // The sid's state in sessionStatuses lives as long as this view follows the
  // sid's status, not as long as one subscribe: the effect below subscribes
  // again for the same sid when statusSource changes (peers naming the
  // transcript of a session opened by its URL), and its answer replaces the
  // state. Dropping the state there would take the agent list's rows and the
  // Timeline's end marks out of the DOM until the answer, and draw them again
  // as new elements with their open state lost. The state goes when the
  // following ends (a tab without the status, another session shown, the
  // connection lost, unmount). This effect's deps are a subset of the
  // subscribe effect's, so whenever this cleanup runs that one's runs in the
  // same commit and its late answer is dropped.
  useEffect(() => {
    if (!followsStatus) return;
    return () => store.dispatch({ type: "session-status/cleared", sid });
  }, [followsStatus, sid, store]);

  useEffect(() => {
    if (!followsStatus) return;
    setStatusError(null);
    // Cancellation guard (same pattern as Timeline's scroll effect): without
    // it, a tab/session switch that tears this effect down BEFORE the
    // subscribe response resolves would dispatch `session-status/loaded`
    // AFTER the effect above dropped the state — leaving a stale entry in
    // sessionStatuses that violates its "absence = not subscribed" contract
    // (store.ts) with no owner left to ever clear it. A re-run for the same
    // sid drops the earlier answer the same way: the re-run's answer is the
    // one that describes the current source.
    let cancelled = false;
    // The cleanup's unsubscribe goes out after this subscribe is answered, and
    // a re-run for the same sid (statusSource changed) replaces it with the
    // re-run's subscribe: ws.ts orders the two per sid, so neither a fast tab
    // switch nor a re-run can leave the connection following the wrong state.
    void ws
      .sessionStatusSubscribe(sid)
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          // A refused subscribe leaves the connection not following the sid
          // (the daemon drops it), so a state kept from an earlier subscribe
          // of the same sid goes too.
          store.dispatch({ type: "session-status/cleared", sid });
          setStatusError(res.error.msg);
          return;
        }
        // The response is the snapshot plus `ok` / `sid` (same as the
        // ev:"session_status" push in ws.ts): the rest goes to the store as
        // the schema read it.
        const { ok: _ok, sid: _sid, ...snapshot } = res;
        store.dispatch({ type: "session-status/loaded", sid, snapshot });
      })
      .catch(() => {
        // send() rejects while the socket isn't open (ws.ts) — next
        // connStatus flip to "connected" re-runs this effect, same retry
        // policy as Timeline's own transcriptSubscribe effect.
      });
    return () => {
      cancelled = true;
      void ws.sessionStatusUnsubscribe(sid).catch(() => {});
    };
  }, [followsStatus, sid, statusSource, store, ws]);

  // Files タブのファイル選択復元。Files タブのリンクは path なしのため、
  // タブ往復やセッション切替で selectedPath が null になる。保存済みの
  // per-sid record (files-view-store.ts) があれば fileHref へ replace で
  // 差し替える (中間状態を history に残さず戻る操作を保つため)。
  // 新規に到達した entry のみ差し替え、戻る / 進む・リロードで来た entry は
  // そのまま残す (DR-0075)。viewMode の復元は FileViewer 側が担う。
  const selectedPath = slice.tree.selectedPath;
  const entryArrivedAnew = slice.entryArrivedAnew;
  useEffect(() => {
    if (!active || tab !== "files" || selectedPath !== null || !entryArrivedAnew) return;
    const saved = loadFilesView(sid);
    if (saved) replaceNavigation(fileHref(sid, saved.path));
  }, [active, sid, tab, selectedPath, entryArrivedAnew]);

  // 保存 record の sweep (session-input-store.ts の下書き sweep と同じ 2 規則:
  // peers 不在 sid / 10 日超非アクティブ)。peers が hydrate する前 (空) は比較
  // 対象がないので待ち、以降は peers の件数が変わるたびに掃除し直す。反応する
  // のは件数だけで、その時点の state は Effect Event で読む。
  const sweepStaleFilesViews = useEffectEvent(() => cleanupStaleFilesViews(store.getState()));
  const peerCount = slice.peerCount;
  useEffect(() => {
    if (peerCount > 0) sweepStaleFilesViews();
  }, [peerCount]);

  const sessionStatus = slice.sessionStatus;

  return (
    <AppContext.Provider value={app}>
      <SessionCommentsContext.Provider value={commentHost}>
        <main class="session-view" hidden={!active} data-session-id={sid}>
          <div class="session-tabs">
            {/* The ☰ for the shown tab's left pane, first in the bar on every
             * tab, so it never moves (DR-0025 §6). */}
            <SessionPaneToggle tab={tab} />
            {/* Every tab is a location (`#s<sid>...`), so they are links — a tab
             * you can middle-click into a second window is worth more here than
             * one that only flips state. Timeline stays present-but-disabled for
             * a sid nothing names (sessionTimelineSource "none"): its absence
             * would silently change the shape of the row between sessions.
             *
             * Status stays a link even while a sub-agent TL is open
             * (`state.currentAgent` set) — navigating to `statusHref(sid)`
             * clears `currentAgent`, which a `<button>` could not do. */}
            <Tabs
              class="session-tabs-list"
              tabClass="session-tab"
              label="セッションの表示"
              selected={tab}
              items={sessionTabItems(sid, timelineSource !== "none", hasTerminal)}
            />
            {bookmarkTarget ? (
              <button
                type="button"
                class={"session-bookmark-toggle" + (bookmarked ? " active" : "")}
                aria-pressed={bookmarked}
                aria-label={bookmarked ? "ブックマーク解除" : "ブックマーク"}
                title={bookmarked ? "ブックマーク解除" : "ブックマーク"}
                onClick={() =>
                  store.dispatch({ type: "session-bookmarks/toggled", bookmark: bookmarkTarget })
                }
              >
                <StarMark on={bookmarked} fit />
              </button>
            ) : null}
          </div>
          {visitedTabs.has("files") ? (
            <div class="session-tab-panel" hidden={tab !== "files"} data-session-tab="files">
              <FilesPanes
                sid={sid}
                tree={tree}
                peer={peer}
                touchedFiles={sessionStatus?.touched_files ?? []}
                workspaceFolders={sessionStatus?.workspace_folders ?? []}
              />
            </div>
          ) : null}
          {visitedTabs.has("timeline") ? (
            <div class="session-tab-panel" hidden={tab !== "timeline"} data-session-tab="timeline">
              {timelineSource === "transcript" ? (
                <OpenComposerContext.Provider value={openComposer}>
                  <EditDraftContext.Provider value={editDraft}>
                    <TimelinePanes
                      sid={sid}
                      timeline={tree.timeline}
                      search={tree.timelineSearch}
                      sessionStatus={sessionStatus}
                      {...(peer?.last_activity_at !== undefined
                        ? { lastActivityAt: peer.last_activity_at }
                        : {})}
                      sessionEnded={ended}
                      agent={agent}
                      active={active}
                      visible={active && tab === "timeline"}
                    />
                  </EditDraftContext.Provider>
                </OpenComposerContext.Provider>
              ) : timelineSource === "pending" ? (
                // 空の Timeline: transcript が作られるまで表示する行が無い。
                <div class="timeline-view" data-timeline-pending="" />
              ) : (
                <p id="empty-state">{NO_TRANSCRIPT_MESSAGE}</p>
              )}
            </div>
          ) : null}
          {visitedTabs.has("terminal") && hasTerminal ? (
            <div class="session-tab-panel" hidden={tab !== "terminal"} data-session-tab="terminal">
              {terminalAbsence !== null || !hyouiSessionId ? (
                <div class="terminal-pane">
                  <p id="empty-state">{terminalAbsence}</p>
                </div>
              ) : (
                <TerminalPanel hyouiSessionId={hyouiSessionId} gatewayUrl={terminalGatewayUrl} />
              )}
            </div>
          ) : null}
          {visitedTabs.has("status") ? (
            <div class="session-tab-panel" hidden={tab !== "status"} data-session-tab="status">
              <StatusPanel
                snapshot={sessionStatus}
                loading={hasTranscript && statusError === null}
                failure={peer || agentForSid ? statusError : null}
                sid={sid}
                shown={active && tab === "status"}
                onKill={(opts) => ws.sessionKill(sid, opts)}
                restart={restart}
                onLoadEnv={() => ws.sessionEnv(sid)}
                onOverride={(patch) => ws.requestOverride(sid, patch)}
              />
            </div>
          ) : null}
          {/* DR-0035 §1 セッション宛の入力欄 (floating)。Terminal タブでは出さない:
           * ターミナルの画面の右下に重なり、ターミナルは自分の入力を持つ。それ以外の
           * tab (files/timeline/status) では常時表示する。出さない間も instance は
           * unmount せず `hidden` だけにするので、tab 切替を跨いで書きかけ text /
           * attachments / 開閉 / D&D の位置が保たれる (draft は localStorage にも保存)。
           * 出す条件は「その sid のセッションが今も生きていること」= peers に居る
           * (ccmsg 接続済み) か agents の行に居る (ccmsg 未起動だがプロセスは
           * 動いている)。入力はセッションの hooks module が受けるので、subscribe
           * の有無は関係しない。どちらにも居ない sid (bookmarked / 仮想閲覧の死んだ
           * セッション) は宛先が存在しないのでガードのまま。 */}
          {hasInput ? (
            <SessionInputComposer
              sid={sid}
              openRequest={composerOpenRequest}
              timelineAgentId={agent?.agentId ?? null}
              hidden={tab === "terminal"}
              active={active}
            />
          ) : null}
        </main>
      </SessionCommentsContext.Provider>
    </AppContext.Provider>
  );
}
