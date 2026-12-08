// SessionView Files-tab body: FileTree + resizable Splitter + FileViewer.
// Split out of SessionView.tsx so the pane-split state (ratio) lives with
// the panes rather than the tab shell — SessionView itself stays a
// stateless dispatch between Files/Timeline. The two panes sit side by side
// at every width (matching the sidebar's side-by-side layout on narrow screens),
// so the ratio is the tree's share of the container's width. The splitter is
// drag-only; the tree is hidden and shown by the ☰ at the left of the
// session's header (SessionPaneToggle), and hidden by the button under it
// (PaneHideButton) or, at a phone's width with the sessions out of sight, by a
// swipe to the left that scrolls the panes to the viewer (DR-0069).
import { useEffect, useRef, useState } from "preact/hooks";
import type { PeerInfo, TouchedFile, WorkspaceFolder } from "@ccmsg/protocol";
import type { SessionTreeState } from "../store.ts";
import { useApp } from "../context.ts";
import { useStoreState } from "../useStore.ts";
import { fileHref } from "../locator.ts";
import { replaceNavigation } from "../navigation.ts";
import { canonicalViewerPath, paneRatioFromPointer, parsePaneRatio } from "../utils.ts";
import { filesLayout } from "../files-sections.ts";
import { FileTree } from "./FileTree.tsx";
import { FileViewer } from "./FileViewer.tsx";
import { PaneSplitter } from "./PaneSplitter.tsx";
import { PaneHideButton, usePaneHideOnScrollEnd } from "./PaneTreeToggle.tsx";
import { FileCommentFormFloat } from "./FileComments.tsx";
import { readLayoutStorage, writeLayoutStorage } from "../storage.ts";

// Persisted alongside Sidebar's ccmsg.peerSortKey (see Sidebar.tsx).
const PANE_RATIO_STORAGE = "ccmsg.sessionPaneRatio";

function loadPaneRatio(): number {
  return parsePaneRatio(readLayoutStorage(PANE_RATIO_STORAGE));
}

function savePaneRatio(ratio: number): void {
  writeLayoutStorage(PANE_RATIO_STORAGE, String(ratio));
}

export function FilesPanes({
  sid,
  tree,
  peer,
  touchedFiles,
  workspaceFolders,
}: {
  sid: string;
  tree: SessionTreeState;
  peer: PeerInfo | undefined;
  /** DR-0024 files the transcript says the session touched (session_status
   * touched_files), each carrying the origin the tree filters them by. */
  touchedFiles: readonly TouchedFile[];
  /** DR-0026 `.code-workspace` folders published on session_status; drives
   * both the FileTree "ワークスペース" section and FileViewer's fs_read_workspace
   * routing (an absolute path inside any allowlisted folder uses workspace ops
   * rather than fs_read_external) — except the folder at the cwd, whose files
   * both panes address through the containment root (`filesLayout`). */
  workspaceFolders: readonly WorkspaceFolder[];
}) {
  const { store } = useApp();
  const [ratio, setRatio] = useState<number>(loadPaneRatio);
  // 消す / 出すのはセッションのヘッダの ☰ (SessionPaneToggle)。消すのは hidden
  // だけで FileTree は残す (開いたディレクトリとスクロール位置を保つ)。
  const treeOpen = useStoreState(store, (s) => s.paneTreesOpen.files);
  const containerRef = useRef<HTMLDivElement>(null);

  // FilesPanes owns which spelling the two panes address, so an in-project
  // absolute selection is rebased to the root-relative form here rather than in
  // each pane (see `canonicalViewerPath` for why it would otherwise 403).
  const layout = filesLayout(peer, workspaceFolders);
  const selectedPath = tree.selectedPath;
  // A `~/` selection (a home-relative link) expands with the daemon's home,
  // which arrives with the handshake's ping reply.
  const home = useStoreState(store, (s) => s.daemonInfo?.home);
  const canonicalPath =
    selectedPath === null
      ? null
      : canonicalViewerPath(selectedPath, layout.containmentRoot, layout.routed, home);
  // Replace rather than push: the absolute spelling is the same destination,
  // so it should not cost a back-button step. Only while the URL names this
  // session's Files: the panes stay mounted behind the session's other tabs
  // and other sessions, keeping the file chosen last, and a spelling that can
  // only be put right later (the daemon's home, the session's folders
  // arriving) must not take the URL from the screen being shown. Only on a
  // new arrival (DR-0075): an entry reached by 戻る / 進む or a reload keeps
  // the spelling it was stacked with (the panes read the canonical one below
  // either way).
  const shown = useStoreState(
    store,
    (s) => s.view === "session" && s.currentSid === sid && s.currentTab === "files",
  );
  const entryArrivedAnew = useStoreState(store, (s) => s.entryArrivedAnew);
  const selectedLineRange = tree.selectedLineRange;
  const selectedFrom = tree.selectedFrom;
  const selectedSection = tree.selectedSection;
  const selectedEdit = tree.selectedEdit;
  useEffect(() => {
    if (!shown || !entryArrivedAnew || canonicalPath === null || canonicalPath === selectedPath) {
      return;
    }
    replaceNavigation(
      fileHref(sid, canonicalPath, {
        lineRange: selectedLineRange,
        from: selectedFrom,
        section: selectedSection,
        edit: selectedEdit,
        // Not in the store: the place inside the file is the URL's own.
        fragment: location.hash.slice(1),
      }),
    );
  }, [
    shown,
    entryArrivedAnew,
    sid,
    selectedPath,
    canonicalPath,
    selectedLineRange,
    selectedFrom,
    selectedSection,
    selectedEdit,
  ]);
  // Panes read the canonical spelling immediately, so the doomed external read
  // never fires while the URL replacement is still in flight.
  const paneTree = canonicalPath === selectedPath ? tree : { ...tree, selectedPath: canonicalPath };

  // Drag plumbing lives in the shared PaneSplitter — this callback only owns
  // the layout interpretation: the tree pane is at the container's left edge,
  // so the ratio is measured from there.
  const onSplitterDrag = (e: PointerEvent) => {
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const next = paneRatioFromPointer(e.clientX, rect.left, rect.width);
    setRatio(next);
    // 書くのは人がスプリッターを動かした時だけ (storage.ts の「レイアウト寸法」:
    // 動かしていない窓は何も書かず、最後にどこかの窓で使った値か既定を引き続ける)。
    savePaneRatio(next);
  };

  // Style: tree pane gets a flex-basis derived from the ratio, viewer gets
  // the remainder from a zero basis. The tree may shrink so the viewer keeps
  // its floor (app.css --pane-body-min); the zero basis keeps a viewer with
  // wide content from taking the tree's room otherwise. The ratio goes in as a
  // CSS variable on the panes and app.css's .session-pane-tree takes it. At a
  // phone's width the viewer keeps the panes' whole width beside the tree and
  // app.css bounds the tree's width there too (DR-0025 §6).
  const panesStyle = { "--pane-tree-basis": `${(ratio * 100).toFixed(4)}%` };
  const onScrollEnd = usePaneHideOnScrollEnd("files");

  return (
    <div class="session-panes" ref={containerRef} style={panesStyle} onScrollEnd={onScrollEnd}>
      <div class="session-pane session-pane-tree" hidden={!treeOpen}>
        {/* Keyed by the favorites root (the session's cwd, "" until the peer
         * is known): FileTree reads that root's favorites once at mount. */}
        <FileTree
          key={peer ? peer.cwd : ""}
          sid={sid}
          tree={paneTree}
          peer={peer}
          touchedFiles={touchedFiles}
          layout={layout}
        />
        <PaneHideButton pane="files" />
      </div>
      {treeOpen ? (
        <PaneSplitter class="session-splitter" ariaOrientation="vertical" onDrag={onSplitterDrag} />
      ) : null}
      <div class="session-pane session-pane-viewer">
        <FileViewer sid={sid} tree={paneTree} peer={peer} workspaceFolders={layout.routed} />
      </div>
      <FileCommentFormFloat sid={sid} />
    </div>
  );
}
