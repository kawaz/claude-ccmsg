// The tabs of the session's input (DR-0035 §1, DR-0039 §6, DR-0062 §3),
// mounted: main | comment | agent at the panel's head, what each writes to,
// and the closed FAB's 💬.
// 保証内容:
//   - 見出しは main | comment | agent のタブ (名前「入力の種類」) で、リポ名も宛先の select も無い
//   - agent のタブは、Timeline が subagent の TL を出していて module が subagent について何か
//     言っている時だけある。ある時は既定で選ばれ、main を押すとその agent の TL の間は main の
//     まま、TL の agent が変わると既定に戻る
//   - main は `user_prompt`、agent は `user_message` (effort も btw・後で も無く、注記を出す)。
//     `appended` で文を消して閉じ、届かなければ理由を出して文を残す
//   - 書きかけはタブごとに別: main は localStorage、agent は agent ごとにメモリ (localStorage に
//     書かない)、comment は対象ごとにメモリ
//   - comment のタブは、セッションの画面の外 (コメントの置き場が無い) では押せない。画面の中では、
//     書いている対象がある・引用できる選択範囲がある・選択中の項目がコメントできる、のどれかで
//     押せる。押すと引用 (あれば) か選択中の項目を対象に取る
//   - 引用できる選択範囲がある間、閉じた FAB の名前は「選んだ箇所にコメントする」で、押すと
//     comment のタブで開く。選択が落ち着く前に解けても (タップ)、最後に見た選択を使う
//   - 書いている最中の引用と同じ選択は、もう一度は差し出さない
//   - 外から開く依頼 (入れる文・直す下書き) は main のタブで開く。「返信」等の依頼は comment の
//     タブで開く
//   - パネルを閉じると comment のタブは対象を手放す。書きかけは対象ごとに残り、同じ対象を
//     取り直すと続きから書ける
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type {
  CommentAddResponse,
  RequestOverride,
  SessionSubagent,
  UserComment,
  UserMessageResponse,
} from "@ccmsg/protocol";
import { AGENT_INPUT_NOTE } from "../src/client/components/agent-input.ts";
import {
  type ComposerOpenRequest,
  SessionInputComposer,
} from "../src/client/components/SessionInputComposer.tsx";
import { useSessionCommentsState } from "../src/client/components/session-comments.ts";
import {
  loadDraft,
  resetSessionInputPageState,
} from "../src/client/components/session-input-store.ts";
import {
  agentDraftKey,
  hasTabDraft,
  loadTabDraft,
  resetTabDrafts,
} from "../src/client/components/tab-drafts.ts";
import {
  SessionCommentsContext,
  type CommentTarget,
  type CommentWriting,
  type SessionComments,
} from "../src/client/components/timeline/comment-context.ts";
import { REPLY_ROW_ON } from "../src/client/components/timeline/comment-quotes.tsx";
import { quotableAttributes, QUOTABLE_CLASS } from "../src/client/quotable.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { defined, instanceOf, MemStorage, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { holdSelectionSettle, type SelectionSettle } from "./selection-settle.ts";
import { Mounted, SID } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];
let settle: SelectionSettle;
let storage: MemStorage;
let page: HTMLElement | null = null;

beforeEach(() => {
  resetSessionInputPageState();
  resetTabDrafts();
  storage = new MemStorage();
  settle = holdSelectionSettle();
  restores = [stubGlobal("localStorage", storage), settle.restore];
});

afterEach(async () => {
  await mounted.unmount();
  document.getSelection()?.removeAllRanges();
  page?.remove();
  page = null;
  for (const restore of restores.reverse()) restore();
});

const EXPLORE: SessionSubagent = { id: "a1", type: "Explore", description: "調査" };
const PLAN: SessionSubagent = { id: "b2", type: "Plan", description: "設計" };

type Call =
  | { op: "user_prompt"; text: string; override?: RequestOverride }
  | { op: "user_message"; agentId: string; text: string };

interface Props {
  timelineAgentId?: string | null;
  openRequest?: ComposerOpenRequest;
}

interface Harness {
  root: HTMLElement;
  store: Store;
  calls: Call[];
  /** The comments the box asked the daemon to keep. */
  adds: Array<Parameters<WsHandle["commentAdd"]>[1]>;
  /** What the session's screen holds of its comments (inside one only). */
  host: () => SessionComments;
  rerender: (props: Props) => Promise<void>;
}

/** The session's screen as far as the input goes: what it holds of the
 * session's comments, and the input. */
function Screen({ seen, ...props }: Props & { seen: { host: SessionComments | null } }) {
  const host = useSessionCommentsState(undefined, undefined, true);
  seen.host = host;
  return h(
    SessionCommentsContext.Provider,
    { value: host },
    h(SessionInputComposer, { sid: SID, ...props }),
  );
}

/** The input, closed, for a session whose module says `subagents` are
 * running (undefined: it says nothing of them). `screen`: inside a session's
 * screen (false: the input alone, with nothing holding its comments).
 * `userMessage` answers `reply`. */
async function mount(
  options: {
    subagents?: readonly SessionSubagent[] | undefined;
    screen?: boolean;
    reply?: UserMessageResponse;
  } & Props = {},
): Promise<Harness> {
  const { subagents, screen = true, reply = { ok: true, outcome: "appended" }, ...props } = options;
  const store = createStore(initialState());
  store.dispatch({
    type: "session-status/loaded",
    sid: SID,
    snapshot: {
      todos: [],
      workflows: [],
      background: [],
      ...(subagents !== undefined ? { subagents } : {}),
    },
  });
  const calls: Call[] = [];
  const adds: Harness["adds"] = [];
  const ws: WsHandle = {
    ...createWsClient((action) => store.dispatch(action)),
    userPrompt: async (_sid, text, override) => {
      calls.push({ op: "user_prompt", text, ...(override !== undefined ? { override } : {}) });
      return { ok: true, outcome: "accepted" };
    },
    userMessage: async (_sid, agentId, text) => {
      calls.push({ op: "user_message", agentId, text });
      return reply;
    },
    commentAdd: async (sid, input) => {
      adds.push(input);
      const kept: UserComment = {
        kind: "comment",
        author: "user",
        cid: "c0001",
        session_id: sid,
        anchor: input.anchor,
        body: input.body,
        written: { at: "2030-01-01T00:00:00.000Z" },
        updated_at: "2030-01-01T00:00:00.000Z",
        btw: false,
        status: "draft",
      };
      const answer: CommentAddResponse = { ok: true, comment: kept };
      return answer;
    },
  };
  const seen: { host: SessionComments | null } = { host: null };
  const vnode = (now: Props) =>
    screen ? h(Screen, { seen, ...now }) : h(SessionInputComposer, { sid: SID, ...now });
  const root = await mounted.mount(store, ws, vnode(props));
  return {
    root,
    store,
    calls,
    adds,
    host: () => defined(seen.host, "the screen's comments"),
    rerender: (now) => mounted.rerender(store, ws, vnode(now)),
  };
}

function fab(root: HTMLElement): HTMLButtonElement {
  return instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
}

async function openPanel(root: HTMLElement): Promise<void> {
  const button = fab(root);
  await act(() => button.click());
}

function panel(root: HTMLElement): HTMLElement | null {
  const found = root.querySelector('[role="dialog"][aria-label="セッションへの入力"]');
  return found instanceof HTMLElement ? found : null;
}

function tablist(root: HTMLElement): HTMLElement {
  return instanceOf(
    root.querySelector('[role="tablist"][aria-label="入力の種類"]'),
    HTMLElement,
    "the tabs",
  );
}

/** The tabs' names, in order (comment's 💬 is a mark, not its name). */
function tabNames(root: HTMLElement): string[] {
  return [...tablist(root).querySelectorAll('[role="tab"]')].map((el) =>
    (el.textContent ?? "").replace("💬", "").trim(),
  );
}

function tab(root: HTMLElement, name: "main" | "comment" | "agent"): HTMLElement {
  const found = [...tablist(root).querySelectorAll('[role="tab"]')].find(
    (el) => (el.textContent ?? "").replace("💬", "").trim() === name,
  );
  return instanceOf(found, HTMLElement, `the ${name} tab`);
}

const selected = (root: HTMLElement, name: "main" | "comment" | "agent"): boolean =>
  tab(root, name).getAttribute("aria-selected") === "true";

const pressable = (root: HTMLElement, name: "main" | "comment" | "agent"): boolean =>
  tab(root, name) instanceof HTMLButtonElement &&
  tab(root, name).getAttribute("aria-disabled") !== "true";

async function press(root: HTMLElement, name: "main" | "comment" | "agent"): Promise<void> {
  const button = instanceOf(tab(root, name), HTMLButtonElement, `the ${name} tab to press`);
  await act(() => button.click());
}

function textarea(root: HTMLElement): HTMLTextAreaElement {
  return instanceOf(
    root.querySelector(".session-input-panel textarea"),
    HTMLTextAreaElement,
    "the textarea",
  );
}

async function type(root: HTMLElement, value: string): Promise<void> {
  const el = textarea(root);
  await act(() => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Every promise the send chained has settled: a task runs only once the
 * microtasks before it have. */
const drained = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Presses the split button's chosen side. */
async function send(root: HTMLElement): Promise<void> {
  const button = instanceOf(
    root.querySelector('.send-split > [aria-current="true"]'),
    HTMLButtonElement,
    "the chosen side",
  );
  await act(async () => {
    button.click();
    await drained();
  });
}

async function close(root: HTMLElement): Promise<void> {
  const button = instanceOf(
    root.querySelector('button[aria-label="入力欄を閉じる"]'),
    HTMLButtonElement,
    "✕",
  );
  await act(() => button.click());
}

const ANSWER = "起動手順を終えました。次は状態ファイルを書き直すことです。";
const ANSWER_START = "起動手順を終えました。次は状態ファイルを書き直すことで…";
const ANSWER_UUID = "u-answer";
const ANSWER_TARGET: CommentTarget = {
  key: `u:${ANSWER_UUID}`,
  anchor: { kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER_START },
};

/** A bubble on the page as the Timeline draws one that can be commented on:
 * its text marked as one a quote is chosen in, and its 返信 row. */
function drawBubble(): void {
  const bubble = document.createElement("div");
  const text = document.createElement("span");
  text.className = QUOTABLE_CLASS;
  for (const [name, value] of Object.entries(
    quotableAttributes({ kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER_START }),
  )) {
    text.setAttribute(name, value);
  }
  const paragraph = document.createElement("p");
  paragraph.textContent = ANSWER;
  text.append(paragraph);
  const row = document.createElement("div");
  row.setAttribute(REPLY_ROW_ON, ANSWER_TARGET.key);
  bubble.append(text, row);
  document.body.append(bubble);
  page = bubble;
}

/** Chooses `words` in the bubble's text; the page hears of it, and (unless
 * `settled` is false) the selection stays long enough to be read. */
async function choose(words: string, settled = true): Promise<void> {
  const text = page?.querySelector("p")?.firstChild;
  if (!(text instanceof Text)) throw new Error("expected the bubble's text");
  const at = text.data.indexOf(words);
  if (at < 0) throw new Error(`no ${words} in the bubble`);
  const range = document.createRange();
  range.setStart(text, at);
  range.setEnd(text, at + words.length);
  await act(() => {
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    if (settled) settle.settle();
  });
}

/** Lets go of the selection; the page hears of it, and (unless `settled` is
 * false) it stays so long enough to be read. */
async function unchoose(settled = true): Promise<void> {
  await act(() => {
    document.getSelection()?.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    if (settled) settle.settle();
  });
}

describe("the panel's head", () => {
  test("main | comment as tabs, main chosen, with no repository name and no select", async () => {
    const { root } = await mount({ subagents: [EXPLORE, PLAN] });
    await openPanel(root);
    expect(tabNames(root)).toEqual(["main", "comment"]);
    expect(selected(root, "main")).toBe(true);
    const header = instanceOf(tablist(root).parentElement, HTMLElement, "the head");
    expect(header.querySelector("select")).toBeNull();
    // The head holds the tabs and ✕, and nothing that names the session.
    expect((header.textContent ?? "").replace("💬", "")).toBe("maincomment✕");
    expect(root.textContent).not.toContain(AGENT_INPUT_NOTE);
  });

  // 何を保証するか (DR-0039 §6): agent のタブは subagent の TL を出している間だけあり、module が
  // subagent について何も言わないセッションには出ない。
  test("agent is there only while the Timeline shows a subagent's and the module says of subagents", async () => {
    const onMain = await mount({ subagents: [EXPLORE], timelineAgentId: null });
    await openPanel(onMain.root);
    expect(tabNames(onMain.root)).toEqual(["main", "comment"]);
    await mounted.unmount();

    const silent = await mount({ subagents: undefined, timelineAgentId: "a1" });
    await openPanel(silent.root);
    expect(tabNames(silent.root)).toEqual(["main", "comment"]);
    expect(selected(silent.root, "main")).toBe(true);
    await mounted.unmount();

    // The Timeline's subagent need not be among the running ones.
    const gone = await mount({ subagents: [], timelineAgentId: "gone" });
    await openPanel(gone.root);
    expect(tabNames(gone.root)).toEqual(["main", "comment", "agent"]);
  });

  test("on a subagent's Timeline agent is the tab chosen: its note, no effort, 送る alone", async () => {
    const { root } = await mount({ subagents: [EXPLORE, PLAN], timelineAgentId: "b2" });
    await openPanel(root);
    expect(selected(root, "agent")).toBe(true);
    expect(selected(root, "main")).toBe(false);
    expect(root.textContent).toContain(AGENT_INPUT_NOTE);
    // A send to a subagent carries no effort, and is neither a btw nor queued.
    expect(root.querySelector('[aria-label="送信の effort"]')).toBeNull();
    expect(
      [...root.querySelectorAll(".send-split > button")].map((side) => side.textContent),
    ).toEqual(["送る"]);
    // Which subagent it goes to is not shown.
    expect(panel(root)?.textContent).not.toContain("b2");
  });

  test("main chosen over a subagent holds until the Timeline shows another agent", async () => {
    const { root, rerender } = await mount({ subagents: [EXPLORE, PLAN], timelineAgentId: "a1" });
    await openPanel(root);
    await press(root, "main");
    expect(selected(root, "main")).toBe(true);
    expect(root.textContent).not.toContain(AGENT_INPUT_NOTE);
    await rerender({ timelineAgentId: "b2" });
    expect(selected(root, "agent")).toBe(true);
    await rerender({ timelineAgentId: null });
    expect(tabNames(root)).toEqual(["main", "comment"]);
    expect(selected(root, "main")).toBe(true);
  });

  // 何を保証するか (DR-0040 §7、DR-0062 §15): 外から頼まれて開く時 (入れる文) は、subagent の
  // TL の間でも main のタブで開く。
  test("an ask from outside to open with a text opens on main, on a subagent's Timeline too", async () => {
    const { root, rerender } = await mount({ subagents: [EXPLORE], timelineAgentId: "a1" });
    expect(panel(root)).toBeNull();
    await rerender({ timelineAgentId: "a1", openRequest: { seq: 1, fill: "許可する" } });
    expect(panel(root)).not.toBeNull();
    expect(selected(root, "main")).toBe(true);
    expect(textarea(root).value).toBe("許可する");
    expect(loadDraft(SID)?.text).toBe("許可する");
  });
});

describe("what each tab sends", () => {
  test("main goes as user_prompt", async () => {
    const { root, calls } = await mount({ subagents: [EXPLORE] });
    await openPanel(root);
    await type(root, "本体へ");
    await send(root);
    expect(calls).toEqual([{ op: "user_prompt", text: "本体へ", override: {} }]);
  });

  test("agent goes as user_message to the Timeline's subagent; appended clears the text and closes", async () => {
    const { root, calls } = await mount({ subagents: [EXPLORE, PLAN], timelineAgentId: "b2" });
    await openPanel(root);
    await type(root, "設計へ");
    await send(root);
    expect(calls).toEqual([{ op: "user_message", agentId: "b2", text: "設計へ" }]);
    expect(panel(root)).toBeNull();
    expect(hasTabDraft(SID, agentDraftKey("b2"))).toBe(false);
    await openPanel(root);
    expect(textarea(root).value).toBe("");
  });

  test("a subagent no longer running: the reason is shown and the text stays", async () => {
    const { root, calls } = await mount({
      subagents: [EXPLORE],
      timelineAgentId: "gone",
      reply: { ok: true, outcome: "not_delivered", reason: "not_running" },
    });
    await openPanel(root);
    await type(root, "終わった子へ");
    await send(root);
    expect(calls).toEqual([{ op: "user_message", agentId: "gone", text: "終わった子へ" }]);
    expect(root.textContent).toContain("もう走っていない");
    expect(textarea(root).value).toBe("終わった子へ");
    expect(loadTabDraft(SID, agentDraftKey("gone"))?.text).toBe("終わった子へ");
  });
});

describe("what each tab keeps of what is written", () => {
  /** Every value localStorage holds, joined. */
  const stored = (): string =>
    Array.from({ length: storage.length }, (_, i) => storage.getItem(storage.key(i) ?? "")).join(
      "\n",
    );

  test("main's and agent's texts are apart: a tab chosen again shows its own", async () => {
    const { root } = await mount({ subagents: [EXPLORE], timelineAgentId: "a1" });
    await openPanel(root);
    await type(root, "agent の文");
    await press(root, "main");
    expect(textarea(root).value).toBe("");
    await type(root, "main の文");
    await press(root, "agent");
    expect(textarea(root).value).toBe("agent の文");
    await press(root, "main");
    expect(textarea(root).value).toBe("main の文");
  });

  // 何を保証するか (DR-0035 §1): localStorage に置くのは main の書きかけだけ。agent の書きかけは
  // メモリに置く (agent ごとのキーが localStorage に溜まり続けないように)。
  test("main's is in localStorage; agent's is in memory by the subagent, not in localStorage", async () => {
    const { root, rerender } = await mount({ subagents: [EXPLORE, PLAN], timelineAgentId: "a1" });
    await openPanel(root);
    await type(root, "explorer への書きかけ");
    expect(loadTabDraft(SID, agentDraftKey("a1"))?.text).toBe("explorer への書きかけ");
    expect(stored()).not.toContain("explorer への書きかけ");
    expect(loadDraft(SID)).toBeNull();
    // Another subagent's Timeline: its own text, and the first one's kept.
    await rerender({ timelineAgentId: "b2" });
    expect(selected(root, "agent")).toBe(true);
    expect(textarea(root).value).toBe("");
    await type(root, "planner への書きかけ");
    await rerender({ timelineAgentId: "a1" });
    expect(textarea(root).value).toBe("explorer への書きかけ");
    expect(loadTabDraft(SID, agentDraftKey("b2"))?.text).toBe("planner への書きかけ");
    expect(stored()).not.toContain("planner への書きかけ");
    await press(root, "main");
    await type(root, "main の書きかけ");
    expect(loadDraft(SID)?.text).toBe("main の書きかけ");
    expect(stored()).toContain("main の書きかけ");
  });

  test("the agent tab's text outlives the panel's close", async () => {
    const { root } = await mount({ subagents: [EXPLORE], timelineAgentId: "a1" });
    await openPanel(root);
    await type(root, "あとで送る");
    await close(root);
    expect(panel(root)).toBeNull();
    await openPanel(root);
    expect(selected(root, "agent")).toBe(true);
    expect(textarea(root).value).toBe("あとで送る");
  });
});

describe("the comment tab", () => {
  // 何を保証するか: コメントの置き場 (セッションの画面) が無い所では、引用できる選択範囲が
  // あっても comment のタブは押せず、FAB も 💬 にならない。
  test("outside a session's screen it cannot be pressed, whatever is chosen", async () => {
    drawBubble();
    const { root } = await mount({ screen: false });
    await choose("状態ファイル");
    expect(fab(root).getAttribute("aria-label")).toBe("このセッションに入力を送る");
    await openPanel(root);
    expect(pressable(root, "comment")).toBe(false);
    expect(tab(root, "comment").getAttribute("aria-disabled")).toBe("true");
  });

  test("with nothing to comment on it cannot be pressed", async () => {
    const { root, host } = await mount();
    await openPanel(root);
    expect(pressable(root, "comment")).toBe(false);
    expect(host().writing).toBeNull();
  });

  // 何を保証するか (DR-0062 §3): Timeline で選んだ項目がコメントできるなら comment のタブを
  // 押せ、押すとその項目 (メッセージ全体) へのコメントを書く。main に戻ると対象を手放す。
  test("the Timeline item selected makes it pressable: pressed, it writes on the whole message", async () => {
    const { root, host } = await mount();
    await openPanel(root);
    let takeBack = (): void => {};
    await act(() => {
      takeBack = host().offerSelectedItem(ANSWER_TARGET);
    });
    expect(pressable(root, "comment")).toBe(true);
    expect(selected(root, "main")).toBe(true);
    await press(root, "comment");
    expect(selected(root, "comment")).toBe(true);
    expect(host().writing).toEqual(ANSWER_TARGET);
    expect(textarea(root).getAttribute("aria-label")).toBe("コメントの本文");
    expect(panel(root)?.textContent).toContain(ANSWER_START);
    // The item no longer selected: what is written on stays written on.
    await act(() => takeBack());
    expect(selected(root, "comment")).toBe(true);
    await press(root, "main");
    expect(host().writing).toBeNull();
    expect(selected(root, "main")).toBe(true);
    expect(pressable(root, "comment")).toBe(false);
  });

  test("a quote chosen with the panel open: the tab says so, and pressed it takes the quote", async () => {
    drawBubble();
    const { root, host } = await mount();
    await openPanel(root);
    expect(pressable(root, "comment")).toBe(false);
    await choose("状態ファイル", false);
    // Not read until the selection has settled.
    expect(pressable(root, "comment")).toBe(false);
    await act(() => settle.settle());
    expect(pressable(root, "comment")).toBe(true);
    expect(tab(root, "comment").getAttribute("title")).toBe("選んだ箇所にコメントする");
    expect(tab(root, "comment").querySelector("[data-on]")?.textContent).toBe("💬");
    await press(root, "comment");
    const writing = defined(host().writing, "what is written on");
    expect(writing.key).toMatch(new RegExp(`^u:${ANSWER_UUID}#\\d+$`));
    expect("anchor" in writing ? writing.anchor : null).toEqual({
      kind: "selection",
      uuid: ANSWER_UUID,
      msg_start_with: ANSWER_START,
      text: "状態ファイル",
      before: "起動手順を終えました。次は",
      after: "を書き直すことです。",
      start: ANSWER.indexOf("状態ファイル"),
      end: ANSWER.indexOf("状態ファイル") + "状態ファイル".length,
    });
    // The head says the quote.
    expect(panel(root)?.querySelector("q.tl-comment-chosen")?.textContent).toBe("状態ファイル");
  });

  test("a quote is taken before the item selected", async () => {
    drawBubble();
    const { root, host } = await mount();
    await openPanel(root);
    await act(() => {
      host().offerSelectedItem(ANSWER_TARGET);
    });
    await choose("起動手順");
    await press(root, "comment");
    const writing = defined(host().writing, "what is written on");
    expect("anchor" in writing ? writing.anchor.kind : null).toBe("selection");
  });

  // 何を保証するか (DR-0062 §3): 書いている最中の引用と同じ選択が残っていても、もう一度は
  // 差し出さない (押すと同じ引用のコメントを最初から書き直すことになる)。別の範囲を選べば
  // 差し出し、押すとそちらに切り替わる。
  test("the choice being written on is not offered again; another choice is, and pressed takes its place", async () => {
    drawBubble();
    const { root, host } = await mount();
    await openPanel(root);
    await choose("状態ファイル");
    await press(root, "comment");
    const first = defined(host().writing, "what is written on");
    expect(tab(root, "comment").getAttribute("title")).toBe("コメントを書いている");
    expect(tab(root, "comment").querySelector("[data-on]")).toBeNull();
    // Pressed again with the same choice: nothing changes.
    await type(root, "書きかけ");
    await press(root, "comment");
    expect(host().writing).toBe(first);
    expect(textarea(root).value).toBe("書きかけ");

    await choose("起動手順");
    expect(tab(root, "comment").getAttribute("title")).toBe("選んだ箇所にコメントする");
    await press(root, "comment");
    const second = defined(host().writing, "what is written on");
    expect(second.key).not.toBe(first.key);
    expect(
      "anchor" in second && second.anchor.kind === "selection" ? second.anchor.text : null,
    ).toBe("起動手順");
    // Its own text, and the first quote's kept for it.
    expect(textarea(root).value).toBe("");
    expect(loadTabDraft(SID, first.key)?.text).toBe("書きかけ");
  });

  test("its text is kept in memory by what it is on, apart from main's and not in localStorage", async () => {
    const { root, host } = await mount();
    await openPanel(root);
    await type(root, "main の文");
    await act(() => {
      host().offerSelectedItem(ANSWER_TARGET);
    });
    await press(root, "comment");
    expect(textarea(root).value).toBe("");
    await type(root, "コメントの書きかけ");
    expect(loadTabDraft(SID, ANSWER_TARGET.key)?.text).toBe("コメントの書きかけ");
    expect(loadDraft(SID)?.text).toBe("main の文");
    const stored = Array.from({ length: storage.length }, (_, i) =>
      storage.getItem(storage.key(i) ?? ""),
    ).join("\n");
    expect(stored).not.toContain("コメントの書きかけ");
    await press(root, "main");
    expect(textarea(root).value).toBe("main の文");
    await press(root, "comment");
    expect(textarea(root).value).toBe("コメントの書きかけ");
  });

  // 何を保証するか (DR-0062 §3): パネルを閉じると comment のタブは対象を手放す (書いている
  // 相手の印が消える)。書きかけは対象ごとに残り、同じ対象を取り直すと続きから書ける。
  test("closing the panel lets go of what it writes on; what was written is kept for it", async () => {
    const { root, host } = await mount();
    await act(() => {
      host().offerSelectedItem(ANSWER_TARGET);
    });
    await openPanel(root);
    await press(root, "comment");
    await type(root, "途中まで");
    await close(root);
    expect(panel(root)).toBeNull();
    expect(host().writing).toBeNull();
    expect(hasTabDraft(SID, ANSWER_TARGET.key)).toBe(true);
    // Opened again by the FAB it is on main; the comment tab goes on from
    // what was written.
    await openPanel(root);
    expect(selected(root, "main")).toBe(true);
    await press(root, "comment");
    expect(textarea(root).value).toBe("途中まで");
  });

  // 何を保証するか (DR-0062 §3): 吹き出しの「返信」や未送信コメントの「編集」の依頼で、
  // パネルが comment のタブで開く (閉じていても、開いていても)。
  test("an ask to write on something (a 返信) opens the panel on the comment tab", async () => {
    const { root, host } = await mount();
    expect(panel(root)).toBeNull();
    await act(() => host().writeOn?.(ANSWER_TARGET));
    expect(panel(root)).not.toBeNull();
    expect(selected(root, "comment")).toBe(true);
    expect(host().writing).toEqual(ANSWER_TARGET);
    expect(document.activeElement).toBe(textarea(root));
    // Another one asked for while it is open takes its place.
    const other: CommentWriting = { key: "c:c7k2p", anchor: { kind: "comment", cid: "c7k2p" } };
    await act(() => host().writeOn?.(other));
    expect(panel(root)).not.toBeNull();
    expect(host().writing).toEqual(other);
    expect(panel(root)?.textContent).toContain("c7k2p への返信");
  });

  test("後で keeps the comment on what it is written on, and the panel closes", async () => {
    const { root, host, adds } = await mount();
    await act(() => host().writeOn?.(ANSWER_TARGET));
    await type(root, "全体に");
    const later = instanceOf(
      [...root.querySelectorAll(".send-split > button")].find((b) => b.textContent === "後で"),
      HTMLButtonElement,
      "後で",
    );
    await act(() => later.click());
    await send(root);
    expect(adds).toEqual([
      { anchor: ANSWER_TARGET.anchor, body: "全体に", btw: false, attachments: [], sendNow: false },
    ]);
    expect(panel(root)).toBeNull();
    expect(host().writing).toBeNull();
    // Kept as a comment: no longer a draft of its target.
    expect(hasTabDraft(SID, ANSWER_TARGET.key)).toBe(false);
  });

  test("it stays the tab chosen when the Timeline goes to a subagent's", async () => {
    const { root, host, rerender } = await mount({ subagents: [EXPLORE] });
    await act(() => host().writeOn?.(ANSWER_TARGET));
    await rerender({ timelineAgentId: "a1" });
    expect(tabNames(root)).toEqual(["main", "comment", "agent"]);
    expect(selected(root, "comment")).toBe(true);
    expect(host().writing).toEqual(ANSWER_TARGET);
  });
});

describe("the closed FAB", () => {
  test("+ to send an input; opened, it is on main, or on agent on a subagent's Timeline", async () => {
    const onMain = await mount({ subagents: [EXPLORE] });
    expect(fab(onMain.root).getAttribute("aria-label")).toBe("このセッションに入力を送る");
    expect(fab(onMain.root).querySelector('[data-shown="0"]')).not.toBeNull();
    await openPanel(onMain.root);
    expect(selected(onMain.root, "main")).toBe(true);
    await mounted.unmount();
    const onAgent = await mount({ subagents: [EXPLORE], timelineAgentId: "a1" });
    await openPanel(onAgent.root);
    expect(selected(onAgent.root, "agent")).toBe(true);
  });

  // 何を保証するか (DR-0062 §3): 引用できる選択範囲がある間、閉じた FAB の字は 💬 になり、
  // 押すと comment のタブで開いてその引用にコメントを書く。選択が無くなれば + に戻る。
  test("a quote chosen turns it into 💬: pressed, it opens on the comment tab with the quote", async () => {
    drawBubble();
    const { root, host } = await mount();
    await choose("状態ファイル");
    expect(fab(root).getAttribute("aria-label")).toBe("選んだ箇所にコメントする");
    expect(fab(root).querySelector('[data-shown="1"]')).not.toBeNull();
    await unchoose();
    expect(fab(root).getAttribute("aria-label")).toBe("このセッションに入力を送る");

    await choose("状態ファイル");
    await openPanel(root);
    expect(selected(root, "comment")).toBe(true);
    const writing = defined(host().writing, "what is written on");
    expect("anchor" in writing ? writing.anchor : null).toMatchObject({
      kind: "selection",
      uuid: ANSWER_UUID,
      text: "状態ファイル",
    });
    expect(document.activeElement).toBe(textarea(root));
  });

  // 何を保証するか (DR-0062 §3): スマホのタップは click の前に選択を解く。選択が解けたことが
  // まだ落ち着いていない間の click は、最後に見た選択の引用を取る。
  test("a tap that lets go of the selection before its click still takes the quote last seen", async () => {
    drawBubble();
    const { root, host } = await mount();
    await choose("状態ファイル");
    await unchoose(false);
    expect(document.getSelection()?.isCollapsed).not.toBe(false);
    expect(fab(root).getAttribute("aria-label")).toBe("選んだ箇所にコメントする");
    await openPanel(root);
    expect(selected(root, "comment")).toBe(true);
    const writing = defined(host().writing, "what is written on");
    expect(
      "anchor" in writing && writing.anchor.kind === "selection" ? writing.anchor.text : null,
    ).toBe("状態ファイル");
  });

  test("while it shows +, it opens on main whatever the Timeline item selected", async () => {
    const { root, host } = await mount();
    await act(() => {
      host().offerSelectedItem(ANSWER_TARGET);
    });
    expect(fab(root).getAttribute("aria-label")).toBe("このセッションに入力を送る");
    await openPanel(root);
    expect(selected(root, "main")).toBe(true);
    expect(host().writing).toBeNull();
    expect(pressable(root, "comment")).toBe(true);
  });
});
