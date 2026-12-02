// The SESSIONS list's one owner → group tree, mounted (DR-0043 §10): the owner's heading counts its sessions, a repo's heading is
// its name alone, sessions with no repository gather under one group, Bookmarks
// stays flat, an owner fold the reader closes stays closed across a remount,
// while the quick filter narrows every fold left is shown open without the
// stored state changing, and a group does not fold: a group of one session is
// a link to it, a group of several is plain text.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { AgentInfo, PeerInfo, UnreadPermit, UnreadSay } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { SessionList } from "../src/client/components/SessionList.tsx";
import { SESSION_FOLDS_STORAGE_KEY } from "../src/client/session-tree.ts";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { shownText, withDom } from "./dom.ts";
import { instanceOf, peerLocation } from "./helpers.ts";

withDom();

const APP_MAIN = "aaaaaaaa-0000-4000-8000-000000000001";
const APP_FIX = "aaaaaaaa-0000-4000-8000-000000000002";
const LIB = "bbbbbbbb-0000-4000-8000-000000000003";
const TOOL = "cccccccc-0000-4000-8000-000000000004";
const BARE = "dddddddd-0000-4000-8000-000000000005";
const PINNED = "eeeeeeee-0000-4000-8000-000000000006";
const SINCE = "2026-11-21T01:00:00.000Z";

function peer(sid: string, repo: string, ws: string): PeerInfo {
  return {
    sid,
    ...peerLocation(repo, ws),
    cwd: `/w/${sid}`,
    connected_at: SINCE,
    transcript_path: `/p/${sid}.jsonl`,
  };
}

function idle(sid: string): AgentInfo {
  return {
    pid: 1,
    cwd: `/w/${sid}`,
    kind: "interactive",
    startedAt: 1,
    sessionId: sid,
    config_dir: "/c",
    status: "idle",
    turn: { state: "idle", since: SINCE },
  };
}

const PEERS = [
  peer(APP_MAIN, "alice/app", "main"),
  peer(APP_FIX, "alice/app", "fix"),
  peer(LIB, "alice/lib", "main"),
  peer(TOOL, "bob/tool", "main"),
  peer(BARE, "", ""),
];

let roots: HTMLElement[] = [];
afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  localStorage.clear();
});

async function mount(
  unread: { says?: UnreadSay[]; permits?: UnreadPermit[] } = {},
  peers: readonly PeerInfo[] = PEERS,
): Promise<HTMLElement> {
  const store = createStore(initialState());
  store.dispatch({
    type: "permit-state/loaded",
    unread: unread.permits ?? [],
    granted: [],
    marks: [],
    rules: [],
  });
  store.dispatch({ type: "say-unread/loaded", says: unread.says ?? [] });
  store.dispatch({ type: "agents/loaded", agents: peers.map((p) => idle(p.sid)) });
  store.dispatch({
    type: "session-bookmarks/hydrated",
    bookmarks: [
      {
        sid: PINNED,
        cwd: "/bookmarked/x",
        repo: "alice/app",
        ws: "bookmarked",
        title: null,
        file: "",
        updated_at: SINCE,
      },
    ],
  });
  const ws = createWsClient((action) => store.dispatch(action));
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  await act(() =>
    render(
      h(AppContext.Provider, { value: { store, ws } }, h(SessionList, { peers, currentSid: null })),
      root,
    ),
  );
  return root;
}

/** A section's tree as text: each fold's or group's heading indented by its
 * depth (`[x]` when a fold is closed), each row's short sid. */
function outline(section: Element): string[] {
  const lines: string[] = [];
  const walk = (el: Element, depth: number) => {
    for (const child of el.children) {
      if (child.matches("details.session-section")) continue;
      if (child instanceof HTMLDetailsElement && child.classList.contains("session-tree-fold")) {
        const heading =
          child.querySelector(":scope > summary > .session-tree-name")?.textContent ?? "";
        lines.push(`${"  ".repeat(depth)}${child.open ? "" : "[x] "}${heading}`);
        walk(child, depth + 1);
      } else if (child.classList.contains("session-tree-group")) {
        const heading = child.querySelector(":scope > .session-tree-group-heading")?.textContent;
        lines.push(`${"  ".repeat(depth)}${heading ?? ""}`);
        walk(child, depth + 1);
      } else if (child.matches("li.session-row")) {
        lines.push(
          `${"  ".repeat(depth)}${child.querySelector(".session-sid")?.textContent ?? ""}`,
        );
      } else {
        walk(child, depth);
      }
    }
  };
  walk(section, 0);
  return lines;
}

/** The list: the tree's folds sit right in it, below the sections. */
function tree(root: HTMLElement): HTMLElement {
  return instanceOf(root.querySelector("#session-list"), HTMLElement, "the list");
}

/** The tree's rows, in order (not the sections' above it). */
function treeRows(root: HTMLElement): Element[] {
  return [...root.querySelectorAll("#session-list > details.session-tree-fold li.session-row")];
}

function fold(root: HTMLElement, heading: string): HTMLDetailsElement {
  const found = [...root.querySelectorAll("details.session-tree-fold")].find(
    (d) => d.querySelector(":scope > summary > .session-tree-name")?.textContent === heading,
  );
  return instanceOf(found, HTMLDetailsElement, `the ${heading} fold`);
}

/** The group (the level under an owner) whose heading reads `heading`. It is
 * not a fold: no `<details>`, no `<summary>`. */
function group(root: HTMLElement, heading: string): HTMLElement {
  const found = [...root.querySelectorAll(".session-tree-group")].find(
    (g) => g.querySelector(":scope > .session-tree-group-heading")?.textContent === heading,
  );
  return instanceOf(found, HTMLElement, `the ${heading} group`);
}

/** Clicks a fold's heading, as the reader does, until it is `open` (the
 * click on a summary flips its details here as in a browser). */
async function setOpen(details: HTMLDetailsElement, open: boolean): Promise<void> {
  const summary = instanceOf(details.querySelector(":scope > summary"), HTMLElement, "summary");
  if (details.open === open) return;
  await act(() => {
    summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(details.open).toBe(open);
}

async function type(root: HTMLElement, value: string): Promise<void> {
  const input = instanceOf(
    root.querySelector(".session-filter-input"),
    HTMLInputElement,
    "the filter box",
  );
  await act(() => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const short = (sid: string) => sid.slice(0, 8);
const line1 = (el: Element | null) => el?.querySelector(".session-main-link")?.textContent ?? "";

describe("the SESSIONS owner → repo tree", () => {
  test("owners count their sessions, repos show their name alone, sessions with no repository gather in others, last", async () => {
    const root = await mount();
    // One tree: no status section around it, only Bookmarks above.
    expect(
      [...root.querySelectorAll("details.session-section")].map(
        (d) => d.querySelector(":scope > summary")?.textContent,
      ),
    ).toEqual(["Bookmarks (1)"]);
    expect(outline(tree(root))).toEqual([
      "alice (3)",
      "  app",
      `    ${short(APP_MAIN)}`,
      `    ${short(APP_FIX)}`,
      "  lib @main",
      `    ${short(LIB)}`,
      "bob (1)",
      "  tool @main",
      `    ${short(TOOL)}`,
      "others (1)",
      `  ${short(BARE)}`,
    ]);
  });

  // Under its owner's fold a row does not repeat the owner, and under a repo
  // group not the repository either (the heading says it): its first line is
  // the ws alone, without `@` — or, as the one row of its group, nothing (the
  // heading says `name @ws`), so the title takes the first line. Bookmarks
  // rows are flat and keep `owner/name@ws`. The quick filter still matches
  // the owner's word.
  test("a row in a repo group drops the owner and the repo, a Bookmarks row keeps both, the filter still knows them", async () => {
    const root = await mount();
    expect(treeRows(root).map((row) => line1(row))).toEqual(["main", "fix", LIB, TOOL, BARE]);
    expect(treeRows(root).some((row) => row.querySelector(".session-line1-repo"))).toBe(false);
    expect(line1(root.querySelector(".session-bookmarks-section li.session-row"))).toBe(
      "alice/app@bookmarked",
    );
    await type(root, "alice");
    expect(outline(tree(root))).toEqual([
      "alice (3)",
      "  app",
      `    ${short(APP_MAIN)}`,
      `    ${short(APP_FIX)}`,
      "  lib @main",
      `    ${short(LIB)}`,
    ]);
    await type(root, "alice/app");
    expect(outline(tree(root))).toEqual([
      "alice (2)",
      "  app",
      `    ${short(APP_MAIN)}`,
      `    ${short(APP_FIX)}`,
    ]);
  });

  // A prefix group's heading does not say which repository a row is of, so
  // its rows keep `name@ws`.
  test("a row in a prefix group keeps the repo", async () => {
    const root = await mount({}, [
      peer(APP_MAIN, "alice/claude-ccmsg", "main"),
      peer(LIB, "alice/claude-rules", "main"),
    ]);
    expect(outline(tree(root))).toEqual([
      "alice (2)",
      "  claude",
      `    ${short(APP_MAIN)}`,
      `    ${short(LIB)}`,
    ]);
    expect(treeRows(root).map((row) => line1(row))).toEqual([
      "claude-ccmsg@main",
      "claude-rules@main",
    ]);
  });

  // A row of a repo group with no ws has nothing left for its first line, so
  // the title goes up there, as on a row with neither repo nor ws. The
  // heading says where it is, so no path line is added.
  test("a row in a repo group without a ws puts its title on the first line", async () => {
    const root = await mount({}, [peer(TOOL, "bob/tool", "")]);
    const row = instanceOf(treeRows(root)[0], HTMLElement, "the tool row");
    expect(row.querySelector(".session-line1 .session-title")).not.toBeNull();
    expect(row.querySelector(".session-line2")).toBeNull();
    expect(row.querySelector(".session-line4")).toBeNull();
    // With no ws, the group's heading is the name alone.
    expect(outline(tree(root))).toEqual(["bob (1)", "  tool", `    ${short(TOOL)}`]);
    expect(group(root, "tool").querySelector(".session-tree-ws")).toBeNull();
  });

  // A repo group of one session says `name @ws` in its heading, `@ws` as a
  // row's first line shows it, and the row drops its first line: the title
  // comes first. Two or more sessions keep the name alone and the ws rows.
  test("a repo group of one session says `name @ws`, and its row starts at the title", async () => {
    const root = await mount({}, [
      peer(APP_MAIN, "alice/app", "main"),
      peer(APP_FIX, "alice/app", "fix"),
      peer(TOOL, "bob/tool", "main"),
    ]);
    expect(outline(tree(root))).toEqual([
      "alice (2)",
      "  app",
      `    ${short(APP_MAIN)}`,
      `    ${short(APP_FIX)}`,
      "bob (1)",
      "  tool @main",
      `    ${short(TOOL)}`,
    ]);
    const one = group(root, "tool @main");
    expect(
      one.querySelector(":scope > .session-tree-group-heading .session-tree-ws")?.textContent,
    ).toBe("@main");
    const row = instanceOf(one.querySelector("li.session-row"), HTMLElement, "the tool row");
    expect(row.querySelector(".session-line1-ws")).toBeNull();
    expect(row.querySelector(".session-line1-repo")).toBeNull();
    expect(row.querySelector(".session-line1 .session-title")?.textContent).toBe(TOOL);
    expect(row.querySelector(".session-line2")).toBeNull();
    expect(row.querySelector(".session-line4")).toBeNull();

    const two = group(root, "app");
    expect(two.querySelector(":scope > .session-tree-group-heading .session-tree-ws")).toBeNull();
    expect([...two.querySelectorAll("li.session-row")].map((r) => line1(r))).toEqual([
      "main",
      "fix",
    ]);
  });

  // With its repo and ws in the heading, the one row of a repo group has no
  // line of its own for them: the avatar, the 🔔🔐 badges and the title share
  // the row's first line, and the next line is the idle time / model / sid.
  test("the one row of a repo group has its avatar, badges and title on one line", async () => {
    const root = await mount(
      {
        says: [{ session_id: TOOL, tool_use_id: "s1", ts: SINCE }],
        permits: [{ session_id: TOOL, tool_use_id: "p1", ts: SINCE }],
      },
      [peer(TOOL, "bob/tool", "main")],
    );
    const row = instanceOf(
      group(root, "tool @main").querySelector("li.session-row"),
      HTMLElement,
      "the tool row",
    );
    const lines = [...row.children].map((line) => line.className);
    expect(lines).toEqual(["session-line1 session-line1-titled", "session-line3"]);
    const first = instanceOf(row.firstElementChild, HTMLElement, "the first line");
    expect(first.querySelector(".session-avatar-ring")).not.toBeNull();
    expect(
      [...first.querySelectorAll(".session-row-badges .notif-badge")].map((b) => shownText(b)),
    ).toEqual(["🔔1", "🔐1"]);
    expect(first.querySelector(".session-title")?.textContent).toBe(TOOL);
  });

  test("Bookmarks stays flat", async () => {
    const root = await mount();
    const bookmarked = instanceOf(
      root.querySelector(".session-bookmarks-section"),
      HTMLElement,
      "Bookmarks",
    );
    expect(bookmarked.querySelector(".session-tree-fold")).toBeNull();
    expect(bookmarked.querySelectorAll("li.session-row").length).toBe(1);
  });

  test("a closed fold is stored and stays closed after a remount", async () => {
    let root = await mount();
    await setOpen(fold(root, "alice (3)"), false);
    await setOpen(fold(root, "others (1)"), false);
    expect(JSON.parse(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY) ?? "{}")).toEqual({
      "owner:alice": false,
      others: false,
    });

    await act(() => render(null, roots[0] ?? document.body));
    root = await mount();
    expect(fold(root, "alice (3)").open).toBe(false);
    expect(fold(root, "others (1)").open).toBe(false);
    expect(fold(root, "bob (1)").open).toBe(true);

    await setOpen(fold(root, "alice (3)"), true);
    expect(JSON.parse(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY) ?? "{}")).toEqual({
      "owner:alice": true,
      others: false,
    });
  });

  // The keys carry no section; a stored key of another shape (one with a
  // section in it) names no fold and is left alone.
  test("a stored key that names no fold is ignored", async () => {
    const stored = JSON.stringify({ "owner:busy:alice": false, "repo:busy:bob/tool": false });
    localStorage.setItem(SESSION_FOLDS_STORAGE_KEY, stored);
    const root = await mount();
    expect(fold(root, "alice (3)").open).toBe(true);
    expect(fold(root, "bob (1)").open).toBe(true);
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBe(stored);
  });

  test("the quick filter shows what is left open, and the stored state comes back after", async () => {
    const root = await mount();
    await setOpen(fold(root, "alice (3)"), false);
    const stored = localStorage.getItem(SESSION_FOLDS_STORAGE_KEY);

    await type(root, "app");
    expect(outline(tree(root))).toEqual([
      "alice (2)",
      "  app",
      `    ${short(APP_MAIN)}`,
      `    ${short(APP_FIX)}`,
    ]);
    // A toggle while the filter holds the fold open is not stored.
    await setOpen(fold(root, "alice (2)"), false);
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBe(stored);

    await type(root, "");
    expect(fold(root, "alice (3)").open).toBe(false);
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBe(stored);
  });

  test("a fold closed while the filter held it open is open again after, as stored", async () => {
    const root = await mount();
    await type(root, "app");
    await setOpen(fold(root, "alice (2)"), false);
    await type(root, "");
    expect(fold(root, "alice (3)").open).toBe(true);
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBeNull();
  });
});

// The headings of the folds that hold the selected session (its owner and its
// group, or `others`) carry a mark, derived from the selection: it is on
// those only, closed or open, and moves with the selection. The sections
// above the tree get none.
describe("the selected session's headings", () => {
  async function mountSelected(
    currentSid: string,
  ): Promise<{ root: HTMLElement; select: (sid: string | null) => Promise<void> }> {
    const store = createStore(initialState());
    store.dispatch({ type: "agents/loaded", agents: PEERS.map((p) => idle(p.sid)) });
    const ws = createWsClient((action) => store.dispatch(action));
    const root = document.createElement("div");
    document.body.append(root);
    roots.push(root);
    const draw = (sid: string | null) =>
      act(() =>
        render(
          h(
            AppContext.Provider,
            { value: { store, ws } },
            h(SessionList, { peers: PEERS, currentSid: sid }),
          ),
          root,
        ),
      );
    await draw(currentSid);
    return { root, select: draw };
  }

  const marked = (root: HTMLElement): string[] =>
    [...root.querySelectorAll(".session-tree-current")].map(
      (el) =>
        el.querySelector(
          ":scope > summary > .session-tree-name, :scope > .session-tree-group-heading",
        )?.textContent ?? "",
    );

  test("the owner's and the group's headings are marked, and the mark moves with the selection", async () => {
    const { root, select } = await mountSelected(APP_FIX);
    expect(marked(root)).toEqual(["alice (3)", "app"]);
    // Closed, the owner's heading keeps it.
    await setOpen(fold(root, "alice (3)"), false);
    expect(marked(root)).toEqual(["alice (3)", "app"]);

    await select(TOOL);
    expect(marked(root)).toEqual(["bob (1)", "tool @main"]);
    // The selection does not touch what the reader opened or closed.
    expect(fold(root, "alice (3)").open).toBe(false);
    await select(BARE);
    expect(marked(root)).toEqual(["others (1)"]);
    await select(null);
    expect(marked(root)).toEqual([]);
    expect(root.querySelector(".session-section.session-tree-current")).toBeNull();
  });
});

// A closed fold's heading carries the 🔔🔐 unread counts of the sessions it
// folds, summed, as the rows' badges do (the kinds with something unread
// only); an open one shows none, its rows show their own. Under the quick
// filter the sum is of the matching rows only. The heading's badges are not
// links: the heading is the fold's toggle. The sum is always in the heading
// and app.css hides it while the fold is open, so what is read here is what
// app.css leaves shown.
describe("a folded heading's 🔔🔐 sum", () => {
  let sheet: HTMLStyleElement | null = null;
  beforeAll(async () => {
    sheet = document.createElement("style");
    sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(sheet);
  });
  afterAll(() => {
    sheet?.remove();
    sheet = null;
  });

  const say = (id: string, sid: string): UnreadSay => ({
    session_id: sid,
    tool_use_id: id,
    ts: SINCE,
  });
  const permit = (id: string, sid: string): UnreadPermit => ({
    session_id: sid,
    tool_use_id: id,
    ts: SINCE,
  });
  const UNREAD = {
    says: [say("s1", APP_MAIN), say("s2", APP_FIX), say("s3", LIB)],
    permits: [permit("p1", APP_FIX)],
  };

  /** The heading's badges as `<emoji><counter>`, those shown only. */
  function headingBadges(details: HTMLDetailsElement): string[] {
    const sum = details.querySelector(":scope > summary > .session-tree-badges");
    if (sum === null || getComputedStyle(sum).display === "none") return [];
    return [...sum.querySelectorAll(".notif-badge")].map((badge) => shownText(badge));
  }

  test("a closed fold shows the sum of what it folds, an open one none", async () => {
    const root = await mount(UNREAD);
    expect(headingBadges(fold(root, "alice (3)"))).toEqual([]);
    await setOpen(fold(root, "alice (3)"), false);
    expect(headingBadges(fold(root, "alice (3)"))).toEqual(["🔔3", "🔐1"]);
    await setOpen(fold(root, "bob (1)"), false);
    expect(headingBadges(fold(root, "bob (1)"))).toEqual([]);

    const badge = instanceOf(
      fold(root, "alice (3)").querySelector(":scope > summary .notif-badge-say"),
      HTMLElement,
      "the heading's say badge",
    );
    expect(badge.tagName).toBe("SPAN");
    expect(badge.closest("a")).toBeNull();
    expect(badge.getAttribute("aria-label")).toBe("未読の say 3 件");

    await setOpen(fold(root, "alice (3)"), true);
    expect(headingBadges(fold(root, "alice (3)"))).toEqual([]);
  });

  test("a kind with nothing unread is not shown, and a group heading carries no sum", async () => {
    const root = await mount({ says: [say("s3", LIB)] });
    await setOpen(fold(root, "alice (3)"), false);
    expect(headingBadges(fold(root, "alice (3)"))).toEqual(["🔔1"]);
    expect(root.querySelector(".session-tree-group-heading .session-tree-badges")).toBeNull();
  });

  test("under the quick filter, the sum is of the matching rows", async () => {
    const root = await mount(UNREAD);
    await type(root, "main");
    // Held open by the filter: no sum. Closed by a click: the matching rows'.
    expect(headingBadges(fold(root, "alice (2)"))).toEqual([]);
    await setOpen(fold(root, "alice (2)"), false);
    expect(headingBadges(fold(root, "alice (2)"))).toEqual(["🔔2"]);
  });
});

// A group (the level under an owner) does not fold: its heading is no
// `<summary>` and carries no disclosure mark, its sessions are always shown, and
// pressing it does not touch the stored fold states. A group of one session is
// a link to that session, as the session's own row is; a group of several is
// plain text and does not look pressable.
describe("a group's heading", () => {
  let sheet: HTMLStyleElement | null = null;
  beforeAll(async () => {
    sheet = document.createElement("style");
    sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(sheet);
  });
  afterAll(() => {
    sheet?.remove();
    sheet = null;
  });

  const headingOf = (root: HTMLElement, name: string): HTMLElement =>
    instanceOf(
      group(root, name).querySelector(":scope > .session-tree-group-heading"),
      HTMLElement,
      `the ${name} heading`,
    );

  test("is no fold: no summary, no mark, its sessions always shown", async () => {
    const root = await mount();
    expect(root.querySelector("#session-list .session-tree-group summary")).toBeNull();
    expect(root.querySelector("#session-list .session-tree-group details")).toBeNull();
    expect(root.querySelector("#session-list details.session-tree-repo")).toBeNull();
    expect(root.querySelector("#session-list details.session-tree-prefix")).toBeNull();
    for (const name of ["app", "lib @main", "tool @main"]) {
      expect(group(root, name).querySelectorAll("li.session-row").length).toBeGreaterThan(0);
    }
  });

  test("a group of several sessions does nothing when pressed, and does not look pressable", async () => {
    const root = await mount();
    const heading = headingOf(root, "app");
    expect(heading.closest("a, button, [role]")).toBeNull();
    expect(heading.getAttribute("tabindex")).toBeNull();
    expect(getComputedStyle(heading).cursor).not.toBe("pointer");
    await act(() => {
      heading.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(group(root, "app").querySelectorAll("li.session-row").length).toBe(2);
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBeNull();
  });

  test("a group of one session is a link to that session, as its row's link is", async () => {
    const root = await mount();
    const heading = headingOf(root, "tool @main");
    expect(heading.tagName).toBe("A");
    const rowLink = instanceOf(
      group(root, "tool @main").querySelector("li.session-row .session-main-link"),
      HTMLAnchorElement,
      "the row's link",
    );
    expect(heading.getAttribute("href")).toBe(rowLink.getAttribute("href"));
    expect(heading.getAttribute("href")).toContain(TOOL);
    // The row's link is the keyboard's stop; the heading is not a second one.
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(getComputedStyle(heading).cursor).toBe("pointer");
    expect(heading.querySelector(".session-tree-ws")?.textContent).toBe("@main");
    await act(() => {
      heading.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY)).toBeNull();
  });

  test("a group of one session without a ws links too, and an owner's fold still folds", async () => {
    const root = await mount({}, [peer(TOOL, "bob/tool", "")]);
    const heading = headingOf(root, "tool");
    expect(heading.tagName).toBe("A");
    expect(heading.getAttribute("href")).toContain(TOOL);
    await setOpen(fold(root, "bob (1)"), false);
    expect(JSON.parse(localStorage.getItem(SESSION_FOLDS_STORAGE_KEY) ?? "{}")).toEqual({
      "owner:bob": false,
    });
  });
});
