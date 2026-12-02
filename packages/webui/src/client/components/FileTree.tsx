// Lazy-loading directory tree for SessionView (DR-0008). Directories fetch
// their listing (fs_list) the first time they're expanded and the result is
// cached in state.sessionTrees[sid].dirs, so re-collapsing/re-expanding never
// re-fetches. DR-0024 adds the files the transcript says the session touched;
// the ones outside the containment root use the client convention
// `path.startsWith("/")`: existing tree keys are root-relative and never start
// with `/`, so external favorites/selections cannot collide. This
// file owns the fs_list round trip; the reducer only stores what it's told
// (DR-0005 §1: effects in components, not the reducer).
import type { FsEntry, PeerInfo, TouchedFile, WorkspaceFolder } from "@ccmsg/protocol";
import { useEffect, useRef, useState } from "preact/hooks";
import { fileIconKind, FileTypeIcon } from "./FileIcon.tsx";
import { FileSearchPanel } from "./FileSearchPanel.tsx";
import { FilterField } from "./FilterField.tsx";
import { fileSavedFiltersId } from "../saved-filters.ts";
import type { Store } from "../useStore.ts";
import type { SessionTreeState } from "../store.ts";
import { useApp } from "../context.ts";
import { useStoreState } from "../useStore.ts";
import { fileHref, type FilesSection } from "../locator.ts";
import { pushNavigation } from "../navigation.ts";
import type { WsHandle } from "../ws.ts";
import {
  errorMessage,
  expandPathsForSelection,
  externalFilePaths,
  favoriteKindsStorageKey,
  type FavoriteKind,
  favoritesStorageKey,
  isWorkspaceFilePath,
  parseFavoriteKinds,
  parseFavorites,
  resolveSessionTopbar,
  toggleFavorite,
} from "../utils.ts";
import {
  favoriteFullPaths,
  type FilesGroup,
  type FilesLayout,
  fullPathOf,
  groupByFolder,
  touchedFileGroups,
} from "../files-sections.ts";
import { viewerPathForAbsolute } from "../filepath-ref.ts";
import { readStorage, writeStorage } from "../storage.ts";

function joinPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Favorites persistence I/O (localStorage read/write) — kept here as the
 * component-side counterpart to the pure logic in utils.ts (parseFavorites/
 * toggleFavorite/sortFavorites), same split FilesPanes.tsx uses for its pane
 * ratio (loadPaneRatio/savePaneRatio there vs clampPaneRatio in utils.ts):
 * localStorage access is an effect, not something a pure function should do,
 * per DR-0005 §1. */
function loadFavorites(root: string): string[] {
  return parseFavorites(readStorage(favoritesStorageKey(root)));
}

function loadFavoriteKinds(root: string): Map<string, FavoriteKind> {
  return parseFavoriteKinds(readStorage(favoriteKindsStorageKey(root)));
}

function saveFavoriteKinds(root: string, kinds: ReadonlyMap<string, FavoriteKind>): void {
  writeStorage(favoriteKindsStorageKey(root), JSON.stringify(Object.fromEntries(kinds)));
}

function saveFavorites(root: string, favorites: string[]): void {
  writeStorage(favoritesStorageKey(root), JSON.stringify(favorites));
}

/** localStorage key for the search box's `.gitignore` toggle (kawaz r55m127).
 * Global rather than per-session/per-project: it expresses a habit ("I search
 * vendored code" / "I don't"), not a property of any one repo, and a
 * per-project key would silently reset it every time the user opens a session
 * on a project they haven't searched before. */
const GITIGNORE_PREF_KEY = "ccmsg.fileSearch.respectGitignore";

/** Defaults to true on anything but an explicit "0" — see FsFindRequest's
 * `respect_gitignore` for why filtering is the default, and parseFavorites for
 * the same "garbage persisted data resolves to the default, never throws"
 * posture. */
function loadRespectGitignore(): boolean {
  return readStorage(GITIGNORE_PREF_KEY) !== "0";
}

function saveRespectGitignore(value: boolean): void {
  writeStorage(GITIGNORE_PREF_KEY, value ? "1" : "0");
}

/** Star toggle button shared by DirNode/FileNode rows and the favorites
 * section (same rows, so a favorited path shows as ★ in both places at
 * once — they share the same `favorites` Set from FileTree). Rendered as a
 * sibling of the row's own button/link (not nested inside it — a `<button>`
 * inside a `<button>`, or inside an `<a>`, is invalid HTML and would also
 * complicate click-target separation) so its own onClick never needs to
 * fight the row's toggle/navigate handler; stopPropagation is still added
 * defensively per the task's explicit ask. `null` `onToggle` (rather than
 * omitting the button) is intentionally never used — FileTree simply doesn't
 * render the tree at all when favorites are disabled (see its `favorites ===
 * null` check), so every row that mounts always has a real handler. */
export function FavoriteToggle({
  path,
  favorited,
  onToggle,
}: {
  path: string;
  favorited: boolean;
  onToggle: (path: string) => void;
}) {
  return (
    <button
      type="button"
      class="tree-fav-toggle"
      // 32px-ish hit target on touch (padding, not visual size — the glyph
      // itself stays small per the task's "視覚は小さく" ask) via CSS.
      onClick={(e) => {
        e.stopPropagation();
        onToggle(path);
      }}
      aria-label={favorited ? `${path} をお気に入りから外す` : `${path} をお気に入りに追加`}
      title={favorited ? "お気に入りから外す" : "お気に入りに追加"}
    >
      {favorited ? "⭐" : "☆"}
    </button>
  );
}

/** Threaded down every tree row so it can render its own FavoriteToggle;
 * `null` end-to-end (from FileTree) means favorites are disabled for this
 * session (see FileTree's doc comment on why) and no row renders the
 * button at all. Rows pass their tree key; a favorite is identified by the
 * full path the key names, so every spelling of one file shares one ★. */
export interface FavContext {
  isFavorite: (path: string) => boolean;
  onToggle: (path: string) => void;
}

/** Threaded down every DirNode so it can render its own "+ 新規" affordance
 * and, when this DirNode is the target of an active create, the inline input
 * row. Only one directory hosts a live input at a time; `activePath` is that
 * directory's key (matches DirNode.path exactly — root-relative for contained,
 * absolute for workspace/favorited dirs).
 *
 * The kind passed through determines which authorization surface fs_create
 * uses on the daemon side — mirrors loadDir's own workspace/contained branch
 * (isWorkspaceFilePath). External favorites are files not directories, so no
 * DirNode ever receives kind="external"; the union stays two-valued here. */
interface CreateContext {
  activePath: string | null;
  errorMsg: string | null;
  submitting: boolean;
  onStart: (dirPath: string, kind: "contained" | "workspace") => void;
  onCancel: () => void;
  onSubmit: (name: string) => void;
}

/** Threaded down to every FileNode so it can render its own delete button
 * (visible only when the row is selected — the affordance is meant to be
 * discoverable but not always-on, mirroring the "select then act" pattern
 * kawaz asked for at r46 m25). External files (transcript-observed absolute
 * paths outside the containment surfaces fs_delete supports) get a null
 * context and no button. Confirmation lives in the callback (window.confirm
 * with the target path), never in the daemon — the daemon has no
 * confirmation channel. */
interface DeleteContext {
  onDelete: (filePath: string) => void;
}

/** fs_list round trip for one directory, shared by DirNode's click-to-expand
 * and FileTree's own root/auto-expand effects — both just need "dispatch the
 * loaded entries or error", differing only in when they call it. Kept out of
 * the reducer per DR-0005 §1 (effects live in components); FileTree is the
 * owner of the fs_list round trip.
 *
 * DR-0026: when `path` is an absolute path under one of the session's
 * workspace_folders, use fs_list_workspace instead of fs_list — the daemon's
 * relative-only fs_list wire contract would reject the absolute path outright.
 * Callers that don't have workspace_folders yet (initial root load before
 * session_status arrives) pass `[]` and get the pre-DR-0026 fs_list behavior. */
function loadDir(
  store: Store,
  ws: WsHandle,
  sid: string,
  path: string,
  workspaceFolders: readonly WorkspaceFolder[] = [],
): Promise<void> {
  const call = isWorkspaceFilePath(path, workspaceFolders)
    ? ws.fsListWorkspace(sid, path)
    : ws.fsList(sid, path);
  return (
    call
      .then((res) => {
        if (res.ok) store.dispatch({ type: "fs/dir-loaded", sid, path, entries: res.entries });
        else store.dispatch({ type: "fs/dir-loaded", sid, path, error: res.error.msg });
      })
      // A rejection here (e.g. the socket dropped/hasn't opened yet, see
      // ws.ts send()) must still resolve the "loading…" placeholder above
      // into something the user can act on, same as an ok:false reply.
      .catch((err) => {
        store.dispatch({ type: "fs/dir-loaded", sid, path, error: errorMessage(err) });
      })
  );
}

/** The entry opens as a directory: a real one, or a symlink the daemon
 * resolved to one (`FsEntry.target`). */
function isDirEntry(entry: FsEntry): boolean {
  return entry.type === "dir" || (entry.type === "symlink" && entry.target === "dir");
}

// Directories first, then everything else, alphabetical within each group —
// the ordering every conventional file-manager / editor tree uses.
function sortEntries(entries: readonly FsEntry[]): FsEntry[] {
  return [...entries].sort((a, b) => {
    const rank = (e: FsEntry) => (isDirEntry(e) ? 0 : 1);
    const r = rank(a) - rank(b);
    return r !== 0 ? r : a.name.localeCompare(b.name);
  });
}

function DirNode({
  sid,
  path,
  name,
  depth,
  tree,
  selectedPath,
  section,
  workspaceFolders,
  fav,
  create,
  del,
  symlink = false,
}: {
  sid: string;
  path: string;
  name: string;
  depth: number;
  tree: SessionTreeState;
  /** The row is a symlink to a directory: it folds like any directory (its
   * key is the link's own path, which fs_list follows) but is drawn with the
   * symlink glyph. */
  symlink?: boolean;
  /** The selection as this row's section sees it: null unless the file was
   * picked in this section (see `selectionIn` in FileTree). */
  selectedPath: string | null;
  /** The section the row is drawn in, carried into its file links. */
  section: FilesSection | null;
  workspaceFolders: readonly WorkspaceFolder[];
  fav: FavContext | null;
  create: CreateContext | null;
  del: DeleteContext | null;
}) {
  const { store, ws } = useApp();
  const expanded = tree.expanded.has(path);
  const entries = tree.dirs.get(path);
  const error = tree.dirErrors.get(path);
  const creatingHere = create !== null && create.activePath === path;

  function toggle() {
    store.dispatch({ type: "fs/dir-toggled", sid, path });
    // Every opening re-fetches, so a file created since the last visit shows up;
    // the previous listing stays on screen until the reply replaces it.
    if (!expanded) void loadDir(store, ws, sid, path, workspaceFolders);
  }

  function onNewFile(e: MouseEvent) {
    e.stopPropagation();
    if (!create) return;
    // Auto-expand + eager-load so the newly-created file lands in an already
    // visible listing (mirrors DirNode.toggle's own lazy-load path).
    if (!expanded) store.dispatch({ type: "fs/dir-toggled", sid, path });
    if (!expanded || entries === undefined) void loadDir(store, ws, sid, path, workspaceFolders);
    create.onStart(path, isWorkspaceFilePath(path, workspaceFolders) ? "workspace" : "contained");
  }

  return (
    <li>
      <div class="tree-row-line">
        <FolderRow name={name} depth={depth} open={expanded} onToggle={toggle} symlink={symlink} />
        {create ? (
          <button
            type="button"
            class="tree-new-file-toggle"
            onClick={onNewFile}
            aria-label={`${path} に新規ファイルを作成`}
            title="このディレクトリに新規ファイル"
          >
            +
          </button>
        ) : null}
        {fav ? (
          <FavoriteToggle path={path} favorited={fav.isFavorite(path)} onToggle={fav.onToggle} />
        ) : null}
      </div>
      {expanded ? (
        <ul class="tree-children">
          {creatingHere && create ? (
            <NewFileInputRow
              depth={depth + 1}
              errorMsg={create.errorMsg}
              submitting={create.submitting}
              onCancel={create.onCancel}
              onSubmit={create.onSubmit}
            />
          ) : null}
          {error ? (
            <li class="tree-error" style={{ paddingLeft: `${depth + 1}rem` }}>
              {error}
            </li>
          ) : entries === undefined ? (
            <li class="tree-loading" style={{ paddingLeft: `${depth + 1}rem` }}>
              loading…
            </li>
          ) : (
            <Nodes
              sid={sid}
              parentPath={path}
              entries={entries}
              depth={depth + 1}
              tree={tree}
              selectedPath={selectedPath}
              section={section}
              workspaceFolders={workspaceFolders}
              fav={fav}
              create={create}
              del={del}
            />
          )}
        </ul>
      ) : null}
    </li>
  );
}

/** The row a folder is drawn as: caret, folder icon and name, indented by
 * `depth`. Shared by DirNode and the group headings of お気に入り /
 * 触ったファイル, so a heading lines up with the ワークスペース row for the same
 * folder and the rows under it with that folder's children. A symlink to a
 * directory keeps the caret but takes the symlink glyph and `.tree-symlink`,
 * the same marks a symlinked file row carries. */
function FolderRow({
  name,
  depth,
  open,
  onToggle,
  heading = false,
  symlink = false,
}: {
  name: string;
  depth: number;
  open: boolean;
  onToggle: () => void;
  heading?: boolean;
  symlink?: boolean;
}) {
  return (
    <button
      type="button"
      class={
        "tree-row tree-dir" +
        (heading ? " tree-group-heading" : "") +
        (symlink ? " tree-symlink" : "")
      }
      style={{ paddingLeft: `${depth}rem` }}
      aria-expanded={open}
      onClick={onToggle}
    >
      <span class="tree-caret">{open ? "▾" : "▸"}</span>
      <FileTypeIcon kind={symlink ? "symlink" : open ? "dir-open" : "dir-closed"} />
      {name}
    </button>
  );
}

/** Inline file-name editor rendered as the first child of the directory being
 * created into. Enter submits, Esc cancels, blur without submit cancels.
 * Kept local (uncontrolled input value) since the FileTree-level context only
 * owns the "which dir is active" bit, not per-keystroke draft state — the
 * name is only observed at submit time. */
function NewFileInputRow({
  depth,
  errorMsg,
  submitting,
  onCancel,
  onSubmit,
}: {
  depth: number;
  errorMsg: string | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (name: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      const value = inputRef.current?.value.trim() ?? "";
      if (value === "") return;
      onSubmit(value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  }
  return (
    <li class="tree-new-file-row" style={{ paddingLeft: `${depth}rem` }}>
      <input
        ref={inputRef}
        type="text"
        class="tree-new-file-input"
        placeholder="ファイル名"
        disabled={submitting}
        onKeyDown={onKeyDown}
        // A pointerdown outside the input in the same tree exits the mode;
        // rely on blur since input focus doesn't survive the outer click.
        onBlur={() => {
          // Defer: if user clicked a "submit"-adjacent element there wouldn't
          // be any here (Enter is the submit path), so blur == cancel.
          if (!submitting) onCancel();
        }}
      />
      {errorMsg ? <span class="tree-new-file-error">{errorMsg}</span> : null}
    </li>
  );
}

function FileNode({
  sid,
  path,
  name,
  depth,
  selected,
  section,
  symlink,
  fav,
  del,
}: {
  sid: string;
  path: string;
  name: string;
  depth: number;
  selected: boolean;
  section: FilesSection | null;
  symlink: boolean;
  fav: FavContext | null;
  del: DeleteContext | null;
}) {
  // `symlink` rows reach here only when fs_list resolved the link to a file
  // (`FsEntry.target`); a link to a directory is a DirNode and one the
  // daemon would not open is drawn as a muted row that is not a link (see
  // Nodes). A symlink row gets no delete button: fs_delete refuses a name
  // that is itself a symlink.
  return (
    <li>
      <div class="tree-row-line">
        <a
          class={
            "tree-row tree-file" +
            (selected ? " tree-selected" : "") +
            (symlink ? " tree-symlink" : "")
          }
          style={{ paddingLeft: `${depth}rem` }}
          href={fileHref(sid, path, { section })}
        >
          {/* Empty same-width spacer so file names line up with dir names,
           * which have a real ▸/▾ caret occupying this space (kawaz ask:
           * "caret 幅と整合させる"). */}
          <span class="tree-caret" aria-hidden="true" />
          <FileTypeIcon kind={fileIconKind(name, symlink ? "symlink" : "file")} />
          {name}
        </a>
        {del && selected && !symlink ? (
          <button
            type="button"
            class="tree-delete-toggle"
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              del.onDelete(path);
            }}
            aria-label={`${path} を削除`}
            title="このファイルを削除"
          >
            ×
          </button>
        ) : null}
        {fav ? (
          <FavoriteToggle path={path} favorited={fav.isFavorite(path)} onToggle={fav.onToggle} />
        ) : null}
      </div>
    </li>
  );
}

function Nodes({
  sid,
  parentPath,
  entries,
  depth,
  tree,
  selectedPath,
  section,
  workspaceFolders,
  fav,
  create,
  del,
}: {
  sid: string;
  parentPath: string;
  entries: readonly FsEntry[];
  depth: number;
  tree: SessionTreeState;
  selectedPath: string | null;
  section: FilesSection | null;
  workspaceFolders: readonly WorkspaceFolder[];
  fav: FavContext | null;
  create: CreateContext | null;
  del: DeleteContext | null;
}) {
  const ordered = sortEntries(entries);
  return (
    <>
      {ordered.map((entry) => {
        const path = joinPath(parentPath, entry.name);
        if (isDirEntry(entry)) {
          return (
            <DirNode
              key={path}
              sid={sid}
              path={path}
              name={entry.name}
              depth={depth}
              tree={tree}
              selectedPath={selectedPath}
              section={section}
              workspaceFolders={workspaceFolders}
              fav={fav}
              create={create}
              del={del}
              symlink={entry.type === "symlink"}
            />
          );
        }
        if (entry.type === "other") {
          return (
            <li key={path}>
              <span class="tree-row tree-other" style={{ paddingLeft: `${depth}rem` }}>
                {entry.name}
              </span>
            </li>
          );
        }
        if (entry.type === "symlink" && entry.target !== "file") {
          // A link the daemon would not open — it dangles, loops, or names a
          // socket/FIFO/device. Drawn
          // like an "other" entry (muted, not a link) with the symlink glyph,
          // so it reads as present but not openable.
          return (
            <li key={path}>
              <span class="tree-row tree-other tree-symlink" style={{ paddingLeft: `${depth}rem` }}>
                <span class="tree-caret" aria-hidden="true" />
                <FileTypeIcon kind="symlink" />
                {entry.name}
              </span>
            </li>
          );
        }
        return (
          <FileNode
            key={path}
            sid={sid}
            path={path}
            name={entry.name}
            depth={depth}
            selected={selectedPath === path}
            section={section}
            symlink={entry.type === "symlink"}
            fav={fav}
            del={del}
          />
        );
      })}
    </>
  );
}

/** Best-effort dir-vs-file classification for a favorited path, used only by
 * the favorites section (rows *inside* the normal tree already know their
 * own type from the fs_list entry that produced them). Favorites persist as
 * plain path strings (see utils.ts's favoritesStorageKey doc comment), not
 * `{path, type}` pairs, so the type has to be re-derived from whatever the
 * tree already knows:
 * 1. Look it up by name in its parent's cached listing — the common case,
 *    since favoriting a row happens while that row's parent is expanded
 *    (i.e. cached) at that moment. The entry says both what it opens as (a
 *    symlink to a directory is a directory, the same rule Nodes draws by) and
 *    whether it is a symlink.
 * 2. Else, if `path` itself has cached dir-listing state (tree.dirs/
 *    dirErrors/expanded all key on directory paths), it's a directory.
 * 3. Otherwise unknown (including every `/`-prefixed external favorite, which
 *    deliberately has no fs_list directory entry) — default to "file". A
 *    wrongly-guessed file just shows FileViewer's normal fs_read-error state
 *    instead of opening, no crash either way. */
function favoriteEntryKind(
  path: string,
  tree: SessionTreeState,
): { kind: "dir" | "file"; symlink: boolean } {
  const slash = path.lastIndexOf("/");
  const parentPath = slash < 0 ? "" : path.slice(0, slash);
  const baseName = slash < 0 ? path : path.slice(slash + 1);
  const entry = tree.dirs.get(parentPath)?.find((e) => e.name === baseName);
  if (entry) return { kind: isDirEntry(entry) ? "dir" : "file", symlink: entry.type === "symlink" };
  if (tree.dirs.has(path) || tree.dirErrors.has(path) || tree.expanded.has(path)) {
    return { kind: "dir", symlink: false };
  }
  return { kind: "file", symlink: false };
}

/** One folder's group in the お気に入り / 触ったファイル sections. Rows render
 * through the same DirNode / FileNode the tree uses, addressed by their tree
 * key and labelled by their path inside the folder — the folder's own prefix
 * is what made the rows unreadable when every row carried it. With `heading`
 * the group sits under a FolderRow at the depth of a ワークスペース folder,
 * which folds it (starting open in お気に入り, closed in 触ったファイル), and its
 * rows sit one level in; without one
 * (お気に入り's cwd group) the rows start at the left edge. Rows outside every
 * deletion surface get no delete button: `del` says whether a row's section
 * may delete at all, and an absolute key outside the workspace folders is a
 * DR-0024 file outside the containment root. */
function PathGroup({
  group,
  heading,
  sid,
  tree,
  selectedPath,
  section,
  workspaceFolders,
  fav,
  create,
  del,
}: {
  group: FilesGroup;
  heading: boolean;
  sid: string;
  tree: SessionTreeState;
  selectedPath: string | null;
  section: FilesSection;
  workspaceFolders: readonly WorkspaceFolder[];
  fav: FavContext | null;
  create: CreateContext | null;
  del: DeleteContext | null;
}) {
  // 触ったファイルの見出しは閉じた状態で、お気に入りの見出しは開いた状態で
  // 始まる (kawaz 2026-11-26)。
  const [open, setOpen] = useState(section !== "touched");
  const depth = heading ? 1 : 0;
  const rows = (
    <ul class="tree-root tree-favorites">
      {group.rows.map(({ key, label }) => {
        const { kind, symlink } = favoriteEntryKind(key, tree);
        const isExternal = key.startsWith("/") && !isWorkspaceFilePath(key, workspaceFolders);
        const rowDel = isExternal ? null : del;
        return kind === "dir" ? (
          <DirNode
            key={key}
            sid={sid}
            path={key}
            name={label}
            depth={depth}
            tree={tree}
            selectedPath={selectedPath}
            section={section}
            workspaceFolders={workspaceFolders}
            fav={fav}
            create={create}
            del={rowDel}
            symlink={symlink}
          />
        ) : (
          <FileNode
            key={key}
            sid={sid}
            path={key}
            name={label}
            depth={depth}
            selected={selectedPath === key}
            section={section}
            symlink={symlink}
            fav={fav}
            del={rowDel}
          />
        );
      })}
    </ul>
  );
  if (!heading) return rows;
  return (
    <>
      <div class="tree-row-line">
        <FolderRow
          name={group.name}
          depth={0}
          open={open}
          onToggle={() => setOpen((v) => !v)}
          heading
        />
      </div>
      {open ? rows : null}
    </>
  );
}

export function FileTree({
  sid,
  tree,
  peer,
  touchedFiles,
  layout,
}: {
  sid: string;
  tree: SessionTreeState;
  /** DR-0024 files the transcript says the session touched, from the live
   * session_status fold — root-relative inside the containment root, absolute
   * outside it — each tagged with the kind of record that named it. */
  touchedFiles: readonly TouchedFile[];
  /** The ワークスペース section's folders (the cwd always among them) and the
   * DR-0026 workspace folders paths route through (`filesLayout`). */
  layout: FilesLayout;
  /** Peer record for `sid`, as seen in state.peers — carries the cwd the
   * favorites are kept per. Undefined for a sid that hasn't shown up in a
   * peers/loaded response yet (same fallback posture as SessionView's
   * hasTranscript lookup). */
  peer: PeerInfo | undefined;
}) {
  const { store, ws } = useApp();
  const connStatus = useStoreState(store, (s) => s.connStatus);
  // The Files list of kept words this session's box has: its repository's
  // (the peer row's), else its cwd's, as the top bar resolves it (DR-0043 §9).
  const savedFiltersId = useStoreState(store, (s) =>
    fileSavedFiltersId(peer?.repository, resolveSessionTopbar(s, sid).cwd),
  );
  const workspaceFolders = layout.routed;
  // Browsing origin is the session's own cwd (kawaz r55 m97), expressed in the
  // containment-root-relative space every fs path key uses — see treeRootPath.
  // Until the peer row arrives the layout names the containment root ("")
  // instead; it self-corrects to the cwd root once `peer` arrives.
  const rootPath = layout.folders.find((folder) => folder.isCwd)?.key ?? "";

  // Favorites (U-fav): keyed on peer.cwd (kawaz), so every session/tab working
  // in the same directory shares one favorites list, and sibling worktrees of
  // one repo keep their own. `peer`
  // undefined means the daemon hasn't told us this sid's cwd yet at all — the
  // key would be undefined too, so favorites stay off (`favRoot === null`)
  // rather than briefly keying on nothing and losing/overwriting the real
  // list once `peer` arrives. State lives here (useState + localStorage), not
  // the reducer, per DR-0005 §1. The stored list is read once, as the initial
  // state, and written by the toggle that changes it — nothing is written
  // just because the component rendered, so a mount cannot overwrite the
  // stored list with an empty one. An instance serves one root: FilesPanes
  // keys FileTree by it, so a root change is a fresh mount that reads the new
  // root's list rather than carrying the old one over.
  //
  // A favorite is its normalized full path: one file is one favorite however
  // its row was reached, and a change to the workspace file regroups the list
  // instead of orphaning it. Entries saved relative (containment-root-relative
  // tree keys) are read as the full path they name, and the list a toggle
  // writes back holds full paths only.
  const favRoot = peer ? peer.cwd : null;
  const [favorites, setFavorites] = useState(() => (favRoot ? loadFavorites(favRoot) : []));
  const favoriteFulls = favoriteFullPaths(favorites, layout.containmentRoot);
  const favoriteSet = new Set(favoriteFulls);

  // What each favorite was when it was favorited (dir / file), by full path.
  // The tree row being starred knows its type; a folded tree cannot say later.
  // A favorite saved without one is read from the tree while the tree shows it
  // as a directory; otherwise it counts as a file.
  const [kinds, setKinds] = useState<Map<string, FavoriteKind>>(() =>
    favRoot ? loadFavoriteKinds(favRoot) : new Map<string, FavoriteKind>(),
  );
  const kindOf = (full: string): FavoriteKind | undefined => {
    const known = kinds.get(full);
    if (known) return known;
    const key = viewerPathForAbsolute(full, layout.containmentRoot);
    return favoriteEntryKind(key, tree).kind === "dir" ? "dir" : undefined;
  };

  const onToggleFavorite = (path: string) => {
    const full = fullPathOf(path, layout.containmentRoot);
    if (!favRoot || full === null) return;
    const next = toggleFavorite(favoriteFulls, full);
    setFavorites(next);
    saveFavorites(favRoot, next);
    const nextKinds = new Map(kinds);
    if (next.includes(full)) nextKinds.set(full, favoriteEntryKind(path, tree).kind);
    else nextKinds.delete(full);
    setKinds(nextKinds);
    saveFavoriteKinds(favRoot, nextKinds);
  };
  const fav: FavContext | null = favRoot
    ? {
        isFavorite: (path) => {
          const full = fullPathOf(path, layout.containmentRoot);
          return full !== null && favoriteSet.has(full);
        },
        onToggle: onToggleFavorite,
      }
    : null;
  const isDirKey = (key: string) => {
    const full = fullPathOf(key, layout.containmentRoot);
    return (full !== null && kindOf(full) === "dir") || favoriteEntryKind(key, tree).kind === "dir";
  };
  const favoriteGroups = groupByFolder(favoriteFulls, layout, isDirKey);
  const touchedGroups = touchedFileGroups(touchedFiles, layout, isDirKey);

  // New-file creation state (kawaz r46 mid=24): kept here so at most one
  // DirNode hosts the inline input at a time — sharing a single `activePath`
  // slot across all rows means a user starting a create somewhere else
  // implicitly exits any prior one. Pure component state (no reducer) since
  // it's ephemeral UI that dies with the session tab (same posture as
  // FilesPanes' memoEditorOpen). Kind is captured at onStart time so submit
  // doesn't have to re-derive it from the path (workspace vs contained).
  // Name search (kawaz r55 m67). The box lives in this header and its
  // emptiness is what decides between the tree body and the results panel, so
  // the query string is owned here; the request/result cycle belongs to
  // FileSearchPanel. Ephemeral like the create/memo modes — a query does not
  // survive a session switch (reset below alongside the create state).
  const [searchQuery, setSearchQuery] = useState("");
  const searching = searchQuery.trim() !== "";
  // Unlike the query, this one *does* survive a session switch (it is loaded
  // from storage once at mount and never reset in the [sid] effect below):
  // it is a standing preference about how the user reads results, not part of
  // any single search.
  const [respectGitignore, setRespectGitignore] = useState(loadRespectGitignore);

  const [createActive, setCreateActive] = useState<{
    path: string;
    kind: "contained" | "workspace";
  } | null>(null);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  // Reset the mode on sid switch (session tabs are independent) — same idea
  // as FilesPanes' setMemoEditorOpen(false) on [sid, selectedPath] change.
  useEffect(() => {
    setCreateActive(null);
    setCreateErr(null);
    setCreateSubmitting(false);
    setSearchQuery("");
  }, [sid]);
  const createCtx: CreateContext = {
    activePath: createActive?.path ?? null,
    errorMsg: createErr,
    submitting: createSubmitting,
    onStart: (dirPath, kind) => {
      setCreateActive({ path: dirPath, kind });
      setCreateErr(null);
    },
    onCancel: () => {
      if (createSubmitting) return;
      setCreateActive(null);
      setCreateErr(null);
    },
    onSubmit: (name) => {
      if (!createActive || createSubmitting) return;
      // Reject anything that would escape the selected directory: no slashes,
      // no ".." — the server enforces containment too, but a client-side
      // check gives a faster / clearer error.
      if (name.includes("/") || name === "." || name === "..") {
        setCreateErr("ファイル名にスラッシュや . / .. は使えません");
        return;
      }
      const dirPath = createActive.path;
      const kind = createActive.kind;
      const target =
        kind === "workspace"
          ? dirPath.endsWith("/")
            ? `${dirPath}${name}`
            : `${dirPath}/${name}`
          : dirPath === ""
            ? name
            : `${dirPath}/${name}`;
      setCreateSubmitting(true);
      setCreateErr(null);
      ws.fsCreate(sid, target, kind, "")
        .then(async (res) => {
          if (!res.ok) {
            setCreateErr(res.error.msg);
            setCreateSubmitting(false);
            return;
          }
          // Refresh the containing listing so the new leaf appears; use the
          // dirPath we captured (server echoes a normalized realpath which
          // may differ if an in-tree symlink resolved elsewhere — but the
          // tree keys off the lexical path the user browsed by).
          await loadDir(store, ws, sid, dirPath, workspaceFolders);
          setCreateActive(null);
          setCreateSubmitting(false);
          // Open the new file in the viewer pane — mirrors FilesPanes'
          // onMemoCreated navigation. Use the client-side target for the URL
          // (same lexical space as fs_list results).
          pushNavigation(fileHref(sid, target));
        })
        .catch((err) => {
          setCreateErr(errorMessage(err));
          setCreateSubmitting(false);
        });
    },
  };

  // File delete (kawaz r46 m25): confirm() gate on the client, fs_delete on
  // the daemon. Success → refresh the containing dir listing so the row
  // disappears; the currently-shown FileViewer keeps its stale content (an
  // fs_read follow-up would fail with not_found, which the viewer handles as
  // any read error). External paths (path.startsWith("/") and NOT under a
  // workspace folder) get no delete button (deleteCtx passed as null for that
  // section) since fs_delete's kind union doesn't cover them.
  const deleteCtx: DeleteContext = {
    onDelete: (filePath: string) => {
      // eslint-disable-next-line no-alert -- kawaz r46 m25 explicitly asked for confirm() gate; a modal would be nicer UI but is not in scope for this task.
      const ok = window.confirm(`このファイルを削除しますか?\n\n${filePath}`);
      if (!ok) return;
      const kind: "contained" | "workspace" = isWorkspaceFilePath(filePath, workspaceFolders)
        ? "workspace"
        : "contained";
      const slash = filePath.lastIndexOf("/");
      const parentPath = slash < 0 ? "" : filePath.slice(0, slash);
      ws.fsDelete(sid, filePath, kind)
        .then(async (res) => {
          if (!res.ok) {
            // eslint-disable-next-line no-alert -- surface daemon reject reasons to the user; a status toast would be better but out of scope here.
            window.alert(`削除に失敗しました: ${res.error.msg}`);
            return;
          }
          await loadDir(store, ws, sid, parentPath, workspaceFolders);
        })
        .catch((err) => {
          window.alert(`削除に失敗しました: ${errorMessage(err)}`);
        });
    },
  };

  // Reveal the selected file (kawaz r76 m85): open every ancestor directory of
  // `selectedPath` and fetch the listings the newly-opened nodes need, so a
  // file opened from outside the tree (timeline link, markdown link, direct
  // URL) doesn't land on a viewer whose tree still shows a collapsed root.
  // The listings are independent fs_list calls keyed by path — nothing forces
  // us to walk the chain one level at a time, so they all go out at once and
  // the rows appear as replies arrive.
  //
  // Runs once per (sid, rootPath, selection) rather than on every tree change:
  // re-running would fight the user, re-opening an ancestor they deliberately
  // collapsed while the file stayed selected. Neither guard clause below marks
  // the key as handled, so a selection that arrives before the socket opens or
  // before session_status publishes the workspace folders is expanded once the
  // missing piece shows up.
  //
  // A file picked in お気に入り or 触ったファイル (`selectedSection`) is not
  // revealed: it was chosen from that list, and opening the tree around it
  // would move the pane away from the row just clicked. Both reveal keys are
  // dropped then, so picking the same file in the tree afterwards reveals it.
  const selectedPath = tree.selectedPath;
  const selectedSection = tree.selectedSection;
  /** The selection as one section's rows see it: only the section the file
   * was picked in highlights it, so one path lit in two places never leaves
   * the reader guessing which row they are on. */
  const selectionIn = (section: FilesSection | null) =>
    selectedSection === section ? selectedPath : null;
  const autoExpandedFor = useRef<string | null>(null);
  useEffect(() => {
    if (selectedPath === null) return;
    if (selectedSection !== null) {
      autoExpandedFor.current = null;
      return;
    }
    if (connStatus !== "connected") return;
    // An absolute path is either a workspace file (ancestors to open) or a
    // DR-0024 external one (a flat row); which of the two is unknowable until
    // the folder list arrives.
    if (selectedPath.startsWith("/") && workspaceFolders.length === 0) return;
    const key = `${sid}\0${rootPath}\0${selectedPath}`;
    if (autoExpandedFor.current === key) return;
    autoExpandedFor.current = key;
    const paths = expandPathsForSelection(selectedPath, rootPath, workspaceFolders);
    if (paths.length === 0) return;
    store.dispatch({ type: "fs/dirs-expanded", sid, paths });
    for (const path of paths) {
      void loadDir(store, ws, sid, path, workspaceFolders);
    }
  }, [sid, rootPath, selectedPath, selectedSection, workspaceFolders, connStatus, tree, store, ws]);

  // Scroll the revealed row into the tree pane. Waits for every ancestor
  // listing above to resolve rather than scrolling as soon as the row mounts:
  // the listings arrive in any order, and each one that lands above the row
  // pushes it further down, so an early scroll leaves it off-screen again. The
  // row itself can't own this — it only sees its own mount, not its siblings'
  // arrival. `block: "nearest"` throughout, so selecting a row that is already
  // on screen (the click-inside-the-tree case) doesn't move the pane at all.
  const treeRef = useRef<HTMLDivElement>(null);
  const revealedFor = useRef<string | null>(null);
  useEffect(() => {
    if (selectedPath === null) return;
    if (selectedSection !== null) {
      revealedFor.current = null;
      return;
    }
    // An active query replaces the tree body outright (see the render below),
    // so there is no row to reveal yet — and clicking a search result is one
    // of the ways a file gets selected. Leaving the key unmarked here is what
    // makes the reveal happen when the query is cleared and the tree is back.
    if (searching) return;
    const key = `${sid} ${selectedPath}`;
    if (revealedFor.current === key) return;
    const paths = expandPathsForSelection(selectedPath, rootPath, workspaceFolders);
    if (!paths.every((path) => tree.dirs.has(path) || tree.dirErrors.has(path))) return;
    // Absent until the deepest listing renders — and permanently absent for a
    // path that no listing contains (a stale link, say), which is why this
    // leaves the key unmarked and simply retries on the next tree change.
    const row = treeRef.current?.querySelector(".tree-selected");
    if (!row) return;
    revealedFor.current = key;
    row.scrollIntoView({ block: "nearest" });
  }, [sid, rootPath, selectedPath, selectedSection, workspaceFolders, tree, searching]);

  // A revealed row can be pushed back out of sight by the *pane* shrinking
  // rather than by anything moving inside it: on a cold load the daemon-info
  // footer arrives after the listings do and takes 18px off the bottom of the
  // tree pane, which was enough to hide a row the scroll above had just parked
  // against that edge (measured: pane 650px -> 632px at ~2.1s, row unmoved).
  // Resizing observes exactly that, and nothing else — re-running the reveal
  // on every tree change instead would re-scroll while a user is browsing
  // elsewhere with a file still selected. Scrolls only when the row has
  // actually gone out of view, so an ordinary splitter drag with the row on
  // screen stays a no-op.
  useEffect(() => {
    const container = treeRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => {
      const row = container.querySelector(".tree-selected");
      if (!row) return;
      const rowBox = row.getBoundingClientRect();
      const box = container.getBoundingClientRect();
      // A pixel of slack: scrollIntoView parks the row against the edge with
      // a sub-pixel overhang of its own (~0.4px measured), and treating that
      // as "hidden" would make every later resize re-scroll for nothing.
      if (rowBox.top >= box.top - 1 && rowBox.bottom <= box.bottom + 1) return;
      row.scrollIntoView({ block: "nearest" });
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  return (
    <div class="file-tree" ref={treeRef}>
      {/* Name search (kawaz r55 m67). Sits at the top of the pane so it reads
       * as belonging to the whole pane rather than to any one section —
       * it searches every browsable root at once (containment root, each
       * workspace folder, plus the external-file list), which is exactly the
       * set of sections rendered below it. */}
      <div class="tree-search">
        {/* The words kept for this box are the project's (saved-filters.ts),
         * though the query itself is per session. */}
        <FilterField
          value={searchQuery}
          onChange={setSearchQuery}
          savedId={savedFiltersId}
          inputClass="tree-search-input"
          placeholder="Search files by name"
          label="ファイル名検索 (空白区切りで AND、-語 で除外)"
          verb="で検索する"
        />
        {/* .gitignore トグル (kawaz r55m127)。検索中だけ出す — 空のボックスの
         * 下に検索の設定だけが残っていても操作対象が無い。チェックボックス
         * なのは 2 状態の設定そのものだから (ボタンだと現在どちらなのかを
         * ラベル文言で表現し分ける必要が出る)。 */}
        {searching ? (
          <label class="tree-search-option">
            <input
              type="checkbox"
              checked={respectGitignore}
              onChange={(e) => {
                const next = e.currentTarget.checked;
                setRespectGitignore(next);
                saveRespectGitignore(next);
              }}
            />
            .gitignore を除外
          </label>
        ) : null}
      </div>
      {/* An active query replaces the tree body outright rather than filtering
       * it: the tree only holds directories the user already expanded
       * (DR-0008 lazy load), so filtering it in place could never show a match
       * in an unopened directory — which is the whole point of searching. The
       * header (root label / + メモ / the box itself) stays put so the pane
       * doesn't lose its identity while searching. */}
      {searching ? (
        <FileSearchPanel
          sid={sid}
          query={searchQuery}
          respectGitignore={respectGitignore}
          treeRoot={rootPath}
          workspaceFolders={workspaceFolders}
          externalFiles={externalFilePaths(touchedFiles)}
          fav={fav}
        />
      ) : (
        <>
          {/* Favorites section (U-fav): only shown once ≥1 path is favorited —
           * an empty section would just be two separator lines with nothing
           * between them. Favorites are grouped by the workspace folder holding
           * them and labelled by their path inside it (see PathGroup); each row
           * renders through the same DirNode/FileNode the tree uses, keyed by
           * its tree key, so expand state / lazy-load / selection-highlight /
           * the ★ toggle all come for free. A favorited directory therefore
           * shares expand/collapse state with the *same* directory in the
           * ワークスペース section (both key off the identical tree key) —
           * collapsing it in one place collapses it in the other too. This is
           * an accepted behavior: two independent expand states for one path
           * would need a second `SessionTreeState` namespace for no benefit. */}
          {favoriteGroups.length > 0 ? (
            <>
              <p class="tree-section-label">お気に入り</p>
              {favoriteGroups.map((group) => (
                <PathGroup
                  key={group.isCwd ? "" : group.name}
                  group={group}
                  heading={!group.isCwd}
                  sid={sid}
                  tree={tree}
                  selectedPath={selectionIn("favorites")}
                  section="favorites"
                  workspaceFolders={workspaceFolders}
                  fav={fav}
                  create={createCtx}
                  del={deleteCtx}
                />
              ))}
            </>
          ) : null}
          {/* Workspace section (DR-0026): the folders of the session's cwd
           * `.code-workspace` file(s), with the cwd always among them — under
           * its own name when a folder is the cwd, else as PROJECT_ROOT first
           * (`filesLayout`). The cwd's folder lists through the containment
           * root like the session's files always have; every other folder is
           * keyed by its absolute realpath, which loadDir routes to
           * fs_list_workspace. */}
          <p class="tree-section-label">ワークスペース</p>
          <ul class="tree-root tree-workspace">
            {layout.folders.map((folder) => (
              <DirNode
                key={folder.key}
                sid={sid}
                path={folder.key}
                name={folder.name}
                depth={0}
                tree={tree}
                selectedPath={selectionIn(null)}
                section={null}
                workspaceFolders={workspaceFolders}
                fav={fav}
                create={createCtx}
                del={deleteCtx}
              />
            ))}
          </ul>
          {touchedGroups.length > 0 ? (
            <>
              <p class="tree-section-label">触ったファイル</p>
              {/* Grouped like お気に入り by the folder holding each file —
               * the cwd's group first, then the other workspace folders,
               * then `others` — but every group, the cwd's included, sits
               * under its folder row the way the ワークスペース section
               * draws it. A folder with no file gets no group. */}
              {touchedGroups.map((group) => (
                <PathGroup
                  key={group.isCwd ? "" : group.name}
                  group={group}
                  heading
                  sid={sid}
                  tree={tree}
                  selectedPath={selectionIn("touched")}
                  section="touched"
                  workspaceFolders={workspaceFolders}
                  fav={fav}
                  create={null}
                  // A list of what the session touched, not a place to manage
                  // files; the ones outside the root are also outside
                  // fs_delete's authorization surfaces (contained | workspace).
                  del={null}
                />
              ))}
            </>
          ) : null}
        </>
      )}
    </div>
  );
}
