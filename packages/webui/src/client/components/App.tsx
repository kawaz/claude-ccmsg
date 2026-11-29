import { memo } from "preact/compat";
import { shallowEqual, useStoreState } from "../useStore.ts";
import { useApp } from "../context.ts";
import { SIDEBAR_OPEN_KEY, type AppState, type MissingTarget } from "../store.ts";
import { Avatar } from "../avatar.tsx";
import { documentTitleFor, lastPathSegment, resolveSessionTopbar } from "../utils.ts";
import { ConnectionStatus } from "./ConnectionStatus.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { RoomView } from "./RoomView.tsx";
import { SessionView } from "./SessionView.tsx";
import { ImageLightboxHost } from "./ImageLightbox.tsx";
import { UserscriptFailureNotice } from "./UserscriptGlobals.tsx";
import { ErrorView } from "./ErrorView.tsx";
import { UsageView } from "./UsageView.tsx";
import { ServiceStatusBadge } from "./ServiceStatus.tsx";
import { CatalogView } from "./CatalogView.tsx";
import { parseUrl, usageHref } from "../locator.ts";
import { pushNavigation } from "../navigation.ts";
import { reloadButtonClass, reloadButtonTitle } from "../version-guard.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import { writeSessionStorage } from "../storage.ts";
import { layoutScrollsX, scrolledToEnd, useLayoutScrollsX } from "../layout-mode.ts";
import { nextSidebarSnapLeft, opensOnMain } from "../sidebar-panes.ts";
import {
  sessionViewMountOrder,
  touchSessionViewCache,
  type CachedSessionView,
} from "../session-view-cache.ts";
import { useCanGoBack, useCanGoForward } from "../useNavigationHistory.ts";
import { scrollBehaviorFor } from "../scroll-motion.ts";
import { useVisibleAreaFit } from "../visible-area.ts";

/** topbar のタイトル — アプリ名 "ccmsg" の固定表示をやめ、選択中の
 * SESSION (repo ▸ ws) / ROOM (title) を出す (kawaz r17 mid=1、2026-07-14):
 * スマホでは topbar が常に最前面に見えるため、固定 "ccmsg" だと他リポの
 * セッションを見ながら「ccmsg リポにいる」と勘違いして会話する事故の温床
 * になる。何も選択していない初期状態だけアプリ名を出す。 */
function TopbarTitle() {
  const { store } = useApp();
  const title = useStoreState(store, topbarTitle, shallowEqual);
  if (title.kind === "session") {
    return (
      <h1 class="topbar-title">
        <Avatar seed={title.sid} size={18} />
        <span class="topbar-title-text">{title.label}</span>
      </h1>
    );
  }
  if (title.kind === "room") {
    return (
      <h1 class="topbar-title">
        <span class="topbar-title-text">{title.label}</span>
      </h1>
    );
  }
  return <h1 class="topbar-title">{title.label}</h1>;
}

type TopbarTitleModel =
  | { kind: "plain"; label: string }
  | { kind: "room"; label: string }
  | { kind: "session"; sid: string; label: string };

function topbarTitle(state: AppState): TopbarTitleModel {
  // Names only the sections the daemon can actually fill: with one endpoint
  // configured, a title promising both would advertise a section that is not
  // on the screen.
  if (state.view === "usage") {
    const parts = [
      ...(state.llmUsageAvailable ? ["クオータ"] : []),
      ...(state.llmStatsAvailable ? ["使用量"] : []),
      ...(state.llmUsageAvailable || state.llmStatsAvailable ? [] : ["upstream"]),
    ];
    return { kind: "plain", label: parts.length > 0 ? parts.join(" / ") : "クオータ" };
  }
  if (state.view === "catalog") {
    return { kind: "plain", label: "コンポーネントカタログ" };
  }
  if (state.view === "session" || state.view === "timeline") {
    const sid = state.currentSid;
    if (sid !== null) {
      // repo ▸ ws の 2 段構成 (kawaz r17 mid=29): repo だけだと同一リポの
      // 複数 worktree セッションが区別できない。kawaz r38 mid=9: 生きた peer が
      // 無い bookmarked/agent-only 経路でも ws を復元できるよう resolveSessionTopbar
      // を経由 (それまでは peer の ws が "" になった瞬間 sid short まで落ちて
      // worktree 名が完全に消えていた)。
      const { repo, ws, cwd } = resolveSessionTopbar(state, sid);
      const label =
        repo && ws
          ? `${repo} ▸ ${ws}`
          : repo || ws || lastPathSegment(cwd ?? "") || sid.slice(0, 8);
      return { kind: "session", sid, label };
    }
  } else if (state.currentRoomId !== null) {
    const room = state.rooms.get(state.currentRoomId);
    return { kind: "room", label: room?.title || state.currentRoomId };
  }
  return { kind: "plain", label: "ccmsg" };
}

/** What the app frame itself draws: the header controls, which screen fills
 * the content area, and the footer. Each screen reads its own slice. */
function appFrame(state: AppState) {
  return {
    view: state.view,
    currentSid: state.currentSid,
    currentTab: state.currentTab,
    currentAgent: state.currentAgent,
    missingTarget: state.missingTarget,
    unknownPath: state.unknownPath,
    sidebarOpen: state.sidebarOpen,
    connStatus: state.connStatus,
    usageAvailable: state.llmUsageAvailable || state.llmStatsAvailable || state.llmStatusAvailable,
    versionMismatch: state.versionMismatch,
    documentTitle: documentTitleFor(state),
  };
}

/** Shown in the content area, with the sidebar left mounted beside it — the
 * point is that the user can see they are off-route *and* click their way
 * back, which is exactly what a served-from-the-daemon 404 page could not
 * offer. */
function UnknownPathView({ pathname }: { pathname: string }) {
  return (
    <ErrorView
      fill
      mark="404"
      title="このページはありません"
      detail={pathname}
      hint="左の一覧からセッションやルームを選んでください。"
      action={{ label: "トップに戻る", href: "/" }}
    />
  );
}

/** A URL naming a session or room that is gone. This is a 404 like any other —
 * the address resolved to nothing — so it says so in the same words and the
 * same shape as the rest, rather than reporting itself as a generic navigation
 * failure (kawaz r76 m76). The recovery differs only because the URL was never
 * committed to: there is a previous screen to return to. */
function MissingTargetView({
  target,
  onDismiss,
}: {
  target: MissingTarget;
  onDismiss: () => void;
}) {
  return (
    <ErrorView
      fill
      mark="404"
      title={target.kind === "room" ? "このルームはありません" : "このセッションはありません"}
      detail={target.id}
      hint="終了・削除された可能性があります。左の一覧から選び直してください。"
      action={{ label: "元の画面に戻る", onClick: onDismiss }}
    />
  );
}

// Re-rendering App (a navigation, a header field) leaves a kept-mounted
// session view's props as they were, so the memo skips it; each view renders
// on its own store slices.
const CachedSessionViewComponent = memo(SessionView);

export function App() {
  const { store } = useApp();
  const frame = useStoreState(store, appFrame, shallowEqual);
  const versionMismatch = frame.versionMismatch;
  const canGoBack = useCanGoBack();
  const canGoForward = useCanGoForward();
  const layoutRef = useRef<HTMLDivElement>(null);
  const initialSnapRef = useRef(false);
  // ラベルにだけ使う (押した瞬間の判定は下で読み直す)。
  const layoutScrolls = useLayoutScrollsX(layoutRef);
  // 横スクロールで行き来する幅で、sessions が隠れている (Layout が右端まで
  // スクロールしきっている) か。この間だけ、セッションの画面の左スワイプが
  // 左ペインを隠す (app.css の data-sidebar-away、DR-0069)。
  const [sidebarAway, setSidebarAway] = useState(false);
  // ソフトウェアキーボードが出ている間、画面を見える範囲に収める (#app と、
  // その中に浮いている入力パネル等がキーボードの上に来る)。
  useVisibleAreaFit();
  const visibleSessionSid =
    frame.missingTarget === null &&
    frame.unknownPath === null &&
    (frame.view === "session" || frame.view === "timeline")
      ? frame.currentSid
      : null;
  // The session views kept mounted (most recently shown last; they are mounted
  // in `sessionViewMountOrder`, so showing one never moves it). It remembers
  // the views shown on earlier renders, so it is state, brought up to date
  // during render: setting it here re-runs this render before anything is
  // committed. A view the LRU drops unmounts, and SessionView releases its
  // cached transcript on the way out.
  const [sessionViews, setSessionViews] = useState<readonly CachedSessionView[]>([]);
  if (visibleSessionSid !== null) {
    const touched = touchSessionViewCache(sessionViews, {
      sid: visibleSessionSid,
      tab: frame.currentTab ?? "files",
      agent: frame.currentAgent,
    });
    if (touched !== sessionViews) setSessionViews(touched);
  }
  // サイドバーの在り / 無しはその窓の中だけの状態 (storage.ts の表)。
  useEffect(() => {
    writeSessionStorage(SIDEBAR_OPEN_KEY, String(frame.sidebarOpen));
  }, [frame.sidebarOpen]);
  // 横スクロールで行き来する幅では、開いた直後にどちら側を見せるかを決める
  // (sidebar-panes.ts の opensOnMain)。1 度きり — 以後の位置は指と
  // ハンバーガーのもので、遷移のたびに引き戻すと操作を奪う。
  useEffect(() => {
    const layout = layoutRef.current;
    if (layout === null || initialSnapRef.current) return;
    if (!layoutScrollsX(layout)) return;
    const max = layout.scrollWidth - layout.clientWidth;
    // 本文がまだ幅を持たないうちは測れない。次の描画で測り直す。
    if (max <= 0) return;
    initialSnapRef.current = true;
    layout.scrollLeft = opensOnMain(parseUrl(location.pathname, location.search)) ? max : 0;
  });
  // Tab title tracks the selected session/room (kawaz r99 mid=39): opening
  // several sessions in separate tabs otherwise leaves every tab reading the
  // fixed "ccmsg" title, indistinguishable until clicked.
  useEffect(() => {
    document.title = frame.documentTitle;
  }, [frame.documentTitle]);

  return (
    <div id="app">
      <header id="topbar">
        {/* 幅を問わず常に出すが、意味は Layout が横に並べきれるかで変わる
         * (layout-mode.ts):
         *
         * - **並べきれる幅**: サイドバーを消す / 出す (kawaz r273 m42: 画面
         *   共有で特定のセッションだけ見せたいときに消せることが目的)。
         * - **並べきれない幅**: サイドバーは出しっぱなしで、どちら側を見るかを
         *   切り替える (kawaz r273 m63)。消す方式だと、本文側へスワイプした
         *   状態で押したときサイドバーが画面外で消えるだけになり、何も起きて
         *   いないように見える。 */}
        <button
          id="menu-toggle"
          type="button"
          aria-label="menu"
          // 「押された状態」を持つのは消す / 出すの時だけ。切り替えの時は
          // 押しっぱなしの状態が無い。
          aria-pressed={layoutScrolls ? undefined : frame.sidebarOpen}
          title={
            layoutScrolls
              ? "サイドバーと本文を行き来する"
              : frame.sidebarOpen
                ? "サイドバーを隠す"
                : "サイドバーを出す"
          }
          onClick={() => {
            const layout = layoutRef.current;
            if (layout !== null && layoutScrollsX(layout)) {
              layout.scrollTo({
                left: nextSidebarSnapLeft(
                  layout.scrollLeft,
                  layout.scrollWidth - layout.clientWidth,
                ),
                behavior: scrollBehaviorFor("user"),
              });
              return;
            }
            store.dispatch({ type: "sidebar/set", open: !frame.sidebarOpen });
          }}
        >
          &#9776;
        </button>
        {frame.unknownPath !== null ? <h1 class="topbar-title">ccmsg</h1> : <TopbarTitle />}
        <ConnectionStatus status={frame.connStatus} />
        {/* Host-wide, so it lives in the global header rather than in any
         * session's tabs. Shown only when the daemon has a usage gateway
         * configured — without one the screen could only ever show an error,
         * so the feature does not exist for that operator (same posture as the
         * Terminal tab). */}
        {/* Beside the usage entry rather than inside it: the badge says
         * something is wrong upstream, which is worth seeing on every screen,
         * and the entry beside it is where the detail lives. */}
        <ServiceStatusBadge />
        {frame.usageAvailable ? (
          <button
            id="app-usage"
            type="button"
            aria-label="usage"
            title="クオータ / 使用量"
            aria-current={frame.view === "usage" ? "page" : undefined}
            onClick={() => pushNavigation(usageHref())}
          >
            &#9203;
          </button>
        ) : null}
        <div class="app-history-controls" aria-label="navigation history">
          <button
            id="app-back"
            type="button"
            aria-label="back"
            title="戻る"
            disabled={!canGoBack}
            onClick={() => void window.navigation.back()}
          >
            &#8592;
          </button>
          <button
            id="app-forward"
            type="button"
            aria-label="forward"
            title="進む"
            disabled={!canGoForward}
            onClick={() => void window.navigation.forward()}
          >
            &#8594;
          </button>
        </div>
        {/* SPA 内リロードボタン (kawaz 2026-07-14、RLD-Q1=a): iOS ホーム画面
         * 追加 (standalone display mode = PWA 起動) 時にブラウザのリロードが
         * 画面上に現れないため、topbar に置いてどの起動形態でも常時アクセス可
         * にする。desktop でも同じ位置に置くことで統一 (Sidebar は折り畳み可)。
         * window.location.reload() で bundle + subscribe を完全に再起動する
         * — soft な reconnect でなく hard reload なのは「壊れた state を全捨て
         * したい」用途 (fresh reload 経路の過去ログ復元と組合わさる)。 */}
        <button
          id="app-reload"
          type="button"
          aria-label="reload"
          // 不一致は専用のボックスを増やさず、このボタンの見た目だけで伝える
          // (kawaz r273 m27)。色だけを変えるのでレイアウトは動かない。版の
          // 違いは青、protocol の major の違い (このタブの要求が通らない) は赤。
          class={reloadButtonClass(versionMismatch)}
          title={reloadButtonTitle(versionMismatch)}
          onClick={() => {
            window.location.reload();
          }}
        >
          &#8635;
        </button>
      </header>
      <div
        id="layout"
        ref={layoutRef}
        data-sidebar-away={sidebarAway ? "" : undefined}
        onScroll={(e) => {
          const layout = e.currentTarget;
          setSidebarAway(scrolledToEnd(layout.scrollLeft, layout.scrollWidth - layout.clientWidth));
        }}
      >
        {/* サイドバーは一覧もフォームも自分の中に持ち、幅を変える splitter も
         * 自分の右端に立てる (Sidebar.tsx)。本文と横に並びきるか、本文が
         * 幅いっぱいを占めて横スクロールで行き来するかは app.css が決める。 */}
        <Sidebar />
        {sessionViewMountOrder(sessionViews).map((view) => (
          <CachedSessionViewComponent
            key={view.sid}
            sid={view.sid}
            tab={view.tab}
            agent={view.agent}
            active={visibleSessionSid === view.sid}
          />
        ))}
        {frame.missingTarget !== null ? (
          <MissingTargetView
            target={frame.missingTarget}
            onDismiss={() => store.dispatch({ type: "navigation/missing", target: null })}
          />
        ) : frame.unknownPath !== null ? (
          <UnknownPathView pathname={frame.unknownPath} />
        ) : frame.view === "usage" ? (
          <UsageView />
        ) : frame.view === "catalog" ? (
          <CatalogView />
        ) : frame.view === "room" ? (
          <RoomView />
        ) : null}
      </div>
      <ImageLightboxHost />
      <UserscriptFailureNotice />
    </div>
  );
}
