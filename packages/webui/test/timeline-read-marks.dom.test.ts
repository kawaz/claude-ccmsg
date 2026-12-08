// The read marks of a session's Timeline, mounted (DR-0068 §2, §3, §5, §6):
// the 既読 of an agent's response, and the items folded while read.
// 保証内容:
//   - メイン会話の応答バブルは本文下部の「返信」の左に既読ボタンを 1 つ持つ
//     (未読時「既読にする」、既読時「既読を外す」、aria-pressed で状態表現)。
//     say・許可依頼バブルには二重に出さず、agent の TL 応答にも出さない
//   - 押下時は確認なしで read_mark_set を 1 回送り、daemon の push (ev:"read_mark") が
//     届くまで表示を変えない (非楽観更新)。拒否時は理由をボタン下段に表示する
//   - 既読応答・既読 say (メイン会話および合流 worker)・既読許可依頼は、フィルタなしの TL で
//     畳まれる (data-folded、ラベル「✅既読」)。元のバブル DOM と本文 (翻訳選択時は訳文) は
//     変更せず維持し、展開ボタン (名前「✅既読」、aria-expanded="false") を持つ。
//     未読の say・許可依頼、未読応答、PushNotification、agent の TL 項目は畳まない
//   - いずれのフィルタ表示中でも畳まない
//   - 畳まれたバブル (展開ボタンまたはバブル本体) のクリックで op を送らずに展開する。
//     閲覧中に既読化した応答は縮小アニメーション属性を持ち、既読解除で折り畳みが外れ、
//     再既読化すると展開状態をリセットして畳んだ状態に戻る
//   - 展開中の項目はバブル内の非インタラクティブ領域クリックで縮小アニメーション付きで再折り畳み
//     (既読状態・位置は不変、op 送信なし)、再クリックで再展開する。リンク・ボタン押下、
//     テキスト選択後の click、バブル外側ラッパーのクリック、フィルタ表示中では開閉しない
//   - 既読の付け外し前後で TL の項目数・位置 (data-timeline-uuid)・fold 境界は不変
//   - 畳まれた応答を URL アンカーで直接指定した場合は展開状態で着地する
// ※ 1 行折り畳みの実寸・ラベル配置・開閉アニメーションとスクロール保持は happy-dom で
// 計測できないため e2e/read-fold.e2e.ts で検証する。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import {
  CCMSG_TOOLS,
  type AgentSay,
  type ReplyOf,
  type UnreadPermit,
  type UnreadSay,
} from "@ccmsg/protocol";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { AgentRef, TimelineFilter } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
} from "../../protocol/test/transcript-rows.ts";
import { _resetPlamoStateForTest } from "../src/client/plamo-translate.ts";
import { instanceOf, MemStorage, stubGlobal } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { permitRows } from "./permit-rows.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
  uuidOf,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];
let navigations: string[] = [];

beforeEach(() => {
  navigations = [];
  restores = [
    stubGlobal("localStorage", new MemStorage()),
    stubGlobal("navigation", {
      currentEntry: null,
      navigate(url: string) {
        navigations.push(url);
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  ];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

function TimelineOf({ agent }: { agent: AgentRef | null }) {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent,
    active: true,
    visible: true,
  });
}

const drained = () => act(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** The row of a `say` call `n` (`toolu_s<n>`). */
function sayRow(n: number): string {
  return jsonl(
    assistantContentRow(
      [
        {
          type: "tool_use",
          id: `toolu_s${String(n)}`,
          name: CCMSG_TOOLS.say,
          input: { text: `said ${String(n)}` },
        },
      ],
      { uuid: uuidOf("a", 300 + n), timestamp: `2030-01-01T00:00:0${String(n)}.000Z` },
    ),
  );
}

function unreadSay(n: number): UnreadSay {
  return {
    session_id: SID,
    tool_use_id: `toolu_s${String(n)}`,
    ts: `2030-01-01T00:00:0${String(n)}.000Z`,
  };
}

/** The row of a PushNotification call. */
const PUSH_ROW = jsonl(
  assistantContentRow(
    [{ type: "tool_use", id: "toolu_push", name: "PushNotification", input: { message: "通知" } }],
    { uuid: uuidOf("a", 400), timestamp: "2030-01-01T00:00:08.000Z" },
  ),
);

function unreadPermit(id: string): UnreadPermit {
  return { session_id: SID, tool_use_id: id, ts: "2030-01-01T00:00:00.000Z" };
}

/** Two exchanges, a say, a request for permission, a PushNotification. */
const ROWS = [
  ...exchange(1),
  sayRow(1),
  ...permitRows(1, "toolu_p1", { blocked: "止められた行動の文", intents: ["y"] }),
  PUSH_ROW,
  ...exchange(2),
];

interface Opened {
  root: HTMLElement;
  store: Store;
  /** Every read_mark_set asked, as `<uuid> <read>`, and any other op. */
  ops: string[];
}

async function open(
  options: {
    rows?: readonly string[];
    /** The responses read as the Timeline is looked at (ev:"comments"). */
    read?: readonly string[];
    says?: readonly UnreadSay[];
    agentSays?: readonly AgentSay[];
    permits?: readonly UnreadPermit[];
    filter?: TimelineFilter | null;
    position?: string;
    agent?: AgentRef;
    /** What the daemon answers read_mark_set with; ok (and no push) unless told. */
    answer?: () => Promise<ReplyOf<"read_mark_set">>;
    /** The translation server's URL (ja(plamo), DR-0049). */
    plamoUrl?: string;
  } = {},
): Promise<Opened> {
  const store = timelineStore(options.agent !== undefined ? { agent: options.agent } : {});
  if (options.plamoUrl !== undefined) {
    store.dispatch({ type: "translator/plamo", url: options.plamoUrl });
  }
  const filter = options.filter ?? null;
  if (filter !== null || options.position !== undefined) {
    store.dispatch({
      type: "locator/changed",
      locator: {
        view: "timeline",
        sid: SID,
        ...(options.position !== undefined ? { position: options.position } : {}),
        ...(filter !== null ? { filter } : {}),
      },
      sidebar: EMPTY_SIDEBAR_URL,
    });
  }
  store.dispatch({
    type: "comments/loaded",
    sid: SID,
    comments: [],
    threads: [],
    drafts: [],
    readMarks: (options.read ?? []).map((uuid) => ({
      kind: "read",
      session_id: SID,
      uuid,
      read: true,
    })),
  });
  store.dispatch({ type: "say-unread/loaded", says: [...(options.says ?? [])] });
  store.dispatch({ type: "agent-says/loaded", says: [...(options.agentSays ?? [])] });
  store.dispatch({
    type: "permit-state/loaded",
    unread: [...(options.permits ?? [])],
    granted: [],
    marks: [],
    rules: [],
  });
  const ws = new FakeTranscriptWs(store);
  const ops: string[] = [];
  const handle = {
    ...ws.handle,
    readMarkSet: (_sid: string, uuid: string, read: boolean) => {
      ops.push(`${uuid} ${String(read)}`);
      return options.answer?.() ?? Promise.resolve({ ok: true as const });
    },
    sayRead: (ids: readonly string[]) => {
      ops.push(`say_read ${ids.join(",")}`);
      return Promise.resolve({ ok: true as const, ids: [...ids] });
    },
    commentResolve: (_sid: string, cid: string) => {
      ops.push(`comment_resolve ${cid}`);
      return Promise.reject(new Error("not asked here"));
    },
  };
  const root = await mounted.mount(store, handle, h(TimelineOf, { agent: options.agent ?? null }));
  await ws.lastRead().answer(page([...(options.rows ?? ROWS)]));
  return { root, store, ops };
}

function lines(root: HTMLElement): HTMLElement {
  return instanceOf(root.querySelector(".tl-lines"), HTMLElement, ".tl-lines");
}

function itemOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    lines(root).querySelector(`:scope > [data-timeline-uuid="${uuid}"]`),
    HTMLElement,
    `item ${uuid}`,
  );
}

/** The button that opens a folded item, or null (not folded). */
function foldOf(item: Element): HTMLButtonElement | null {
  const folds = item.querySelectorAll(":scope > .tl-item-fold");
  expect(folds.length).toBeLessThanOrEqual(1);
  const fold = folds[0];
  return fold === undefined ? null : instanceOf(fold, HTMLButtonElement, "the open button");
}

/** The label on a folded item's frame (its wrapper's --tl-item-fold-label,
 * app.css's `content`), or null when it is not folded. */
function foldedLabel(item: HTMLElement): string | null {
  return item.hasAttribute("data-folded")
    ? item.style.getPropertyValue("--tl-item-fold-label")
    : null;
}

/** A click on `target` as a person's (it bubbles to the item). */
const press = (target: Element) =>
  act(() => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });

/** A response's 既読: its name and whether it is pressed. */
function readMarkOf(item: Element): HTMLButtonElement {
  return instanceOf(item.querySelector(".tl-read-mark"), HTMLButtonElement, "既読");
}

/** What the Timeline stands of: each item's position (or none) and fold
 * group, in order. */
function shape(root: HTMLElement): string[] {
  return [...lines(root).children].flatMap((child) =>
    child.classList.contains("tl-item")
      ? [`item ${child.getAttribute("data-timeline-uuid") ?? "-"}`]
      : child.classList.contains("tl-fold-group")
        ? ["fold"]
        : [],
  );
}

async function pushMark(store: Store, uuid: string, read: boolean) {
  await act(() =>
    store.dispatch({
      type: "read-mark/changed",
      mark: { kind: "read", session_id: SID, uuid, read },
    }),
  );
}

const ANSWER_1 = uuidOf("a", 1);
const SAY_1 = uuidOf("a", 301);
const PERMIT_1 = uuidOf("a", 501);
const PUSH = uuidOf("a", 400);

describe("a response's 既読 (DR-0068 §6)", () => {
  test("one button, just left of 返信, on the response; none added to a say's or a request's", async () => {
    const { root } = await open({ says: [unreadSay(1)], permits: [unreadPermit("toolu_p1")] });
    const answer = itemOf(root, ANSWER_1);
    const row = instanceOf(
      answer.querySelector(".tl-bubble-assistant .tl-comment-reply-row"),
      HTMLElement,
      "返信's row",
    );
    const buttons = [...row.querySelectorAll(".tl-comment-reply-end > button")];
    expect(buttons.map((button) => button.className)).toEqual(["tl-read-mark", "tl-comment-reply"]);
    expect(readMarkOf(answer).getAttribute("aria-label")).toBe("既読にする");
    expect(readMarkOf(answer).getAttribute("aria-pressed")).toBe("false");
    // Its words are CSS's: none in the bubble's text.
    expect(readMarkOf(answer).textContent).toBe("");
    for (const uuid of [SAY_1, PERMIT_1]) {
      expect(itemOf(root, uuid).querySelector(".tl-read-mark")).toBeNull();
    }
    // The say's and the request's own 既読 stay one each.
    expect(itemOf(root, SAY_1).querySelectorAll(".say-read-btn").length).toBe(1);
    expect(itemOf(root, PERMIT_1).querySelectorAll("button.permit-read").length).toBe(1);
  });

  test("pressed, it asks the daemon once and changes nothing until the push", async () => {
    const { root, store, ops } = await open();
    const answer = itemOf(root, ANSWER_1);
    await act(() => readMarkOf(answer).click());
    expect(ops).toEqual([`${ANSWER_1} true`]);
    expect(foldOf(answer)).toBeNull();
    expect(readMarkOf(answer).getAttribute("aria-pressed")).toBe("false");
    await pushMark(store, ANSWER_1, true);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    // Read while seen: it shrinks to its line.
    expect(answer.getAttribute("data-fold-motion")).toBe("close");
  });

  test("a refusal says why below the button, and the look stays", async () => {
    const { root } = await open({
      answer: () =>
        Promise.resolve({
          ok: false as const,
          error: { code: "state_not_writable", msg: "the comments were not written" },
        }),
    });
    const answer = itemOf(root, ANSWER_1);
    await act(() => readMarkOf(answer).click());
    await drained();
    expect(answer.querySelector(".tl-comment-reply-end > .tl-comment-failure")?.textContent).toBe(
      "the comments were not written",
    );
    expect(foldOf(answer)).toBeNull();
  });

  test("not on an agent's Timeline, whose items do not fold", async () => {
    const { root } = await open({ agent: { agentId: "a1" }, read: [ANSWER_1] });
    expect(root.querySelector(".tl-read-mark")).toBeNull();
    expect(root.querySelector(".tl-item-fold")).toBeNull();
  });
});

describe("what folds on the Timeline without a filter (DR-0068 §3, §5)", () => {
  test("a response read, a say and a request not unread fold, labelled 「✅既読」, their bubbles drawn as they are", async () => {
    const { root } = await open({ read: [ANSWER_1] });
    for (const [uuid, bubble, text] of [
      [ANSWER_1, ".tl-bubble-assistant .md", "answer 1"],
      [SAY_1, ".say .say-body", "said 1"],
      [PERMIT_1, ".tl-bubble-permit .permit-section .md", "止められた行動の文"],
    ] as const) {
      const item = itemOf(root, uuid);
      expect(foldedLabel(item)).toBe('"✅既読"');
      const fold = foldOf(item);
      expect(fold?.getAttribute("aria-expanded")).toBe("false");
      expect(fold?.getAttribute("aria-label")).toBe("✅既読");
      // Its name is its label's; it has no words of its own to be chosen or copied.
      expect(fold?.textContent).toBe("");
      // The bubble is drawn, its body as written: nothing put in front of it.
      expect(item.querySelector(bubble)?.textContent?.trim()).toBe(text);
    }
    // Read from the start: no motion.
    expect(itemOf(root, ANSWER_1).hasAttribute("data-fold-motion")).toBe(false);
    // A PushNotification has no read: as it is.
    expect(foldOf(itemOf(root, PUSH))).toBeNull();
    expect(itemOf(root, PUSH).querySelector(".say")).not.toBeNull();
    // A response not read: as it is.
    expect(foldOf(itemOf(root, uuidOf("a", 2)))).toBeNull();
  });

  test("an unread say and an unread request are their bubbles", async () => {
    const { root } = await open({ says: [unreadSay(1)], permits: [unreadPermit("toolu_p1")] });
    expect(foldOf(itemOf(root, SAY_1))).toBeNull();
    expect(foldOf(itemOf(root, PERMIT_1))).toBeNull();
    expect(root.querySelector(".tl-item-fold")).toBeNull();
  });

  // DR-0068 §3: a request out of the unread without its 既読 (granted, or its
  // items all done; the daemon's ev:"permit_state") folds as well, shrinking
  // where it was seen.
  test("a request seen going out of the unread shrinks to its line, its bubble kept drawn", async () => {
    const { root, store } = await open({ permits: [unreadPermit("toolu_p1")] });
    const request = itemOf(root, PERMIT_1);
    expect(foldOf(request)).toBeNull();
    await act(() =>
      store.dispatch({
        type: "permit-state/loaded",
        unread: [],
        granted: ["toolu_p1"],
        marks: [],
        rules: [],
      }),
    );
    expect(foldedLabel(request)).toBe('"✅既読"');
    expect(request.getAttribute("data-fold-motion")).toBe("close");
    expect(request.querySelector(".tl-bubble-permit")).not.toBeNull();
  });

  test("a worker's say merged in folds once not unread", async () => {
    const worker: AgentSay = {
      session_id: SID,
      agent_id: "a1",
      tool_use_id: "toolu_w1",
      ts: "2030-01-01T00:00:09.500Z",
      text: "worker が終わった",
    };
    const { root, store } = await open({
      rows: [...exchange(1)],
      agentSays: [worker],
      says: [{ session_id: SID, tool_use_id: "toolu_w1", ts: worker.ts, agent_id: "a1" }],
    });
    const merged = () =>
      instanceOf(
        lines(root).querySelector(':scope > [data-notif="say"]'),
        HTMLElement,
        "the worker's say",
      );
    expect(foldOf(merged())).toBeNull();
    await act(() => store.dispatch({ type: "say-unread/loaded", says: [] }));
    expect(foldedLabel(merged())).toBe('"✅既読"');
    expect(merged().querySelector(".say-body")?.textContent).toBe("worker が終わった");
  });

  test("marking read and taking it off leaves the items, their positions and folds as they are", async () => {
    const { root, store } = await open({ read: [] });
    const before = shape(root);
    await pushMark(store, ANSWER_1, true);
    expect(shape(root)).toEqual(before);
    await pushMark(store, ANSWER_1, false);
    expect(shape(root)).toEqual(before);
  });
});

describe("folded, its bubble is drawn as it is (kawaz 2026-11-28)", () => {
  test("a response on ja(plamo) stays on it when it folds: the same bubble, the translation in it", async () => {
    _resetPlamoStateForTest({ retryDelayMs: 0 });
    restores.push(
      stubGlobal("fetch", () =>
        Promise.resolve(
          Response.json({
            choices: [{ finish_reason: "stop", message: { content: "訳:英語の答え" } }],
          }),
        ),
      ),
    );
    const ENGLISH = uuidOf("a", 8);
    const { root, store } = await open({
      rows: [
        jsonl(
          assistantContentRow([textBlock("This answer is written in English, long enough.")], {
            uuid: ENGLISH,
          }),
        ),
      ],
      plamoUrl: "https://translate.example.test",
    });
    const answer = itemOf(root, ENGLISH);
    const plamo = instanceOf(
      [...answer.querySelectorAll('[aria-label="本文の言語"] button')].find(
        (tab) => tab.textContent === "ja(plamo)",
      ),
      HTMLButtonElement,
      "the ja(plamo) tab",
    );
    await act(() => plamo.click());
    for (let i = 0; i < 4; i++) await drained();
    const bubble = instanceOf(answer.querySelector(".tl-bubble-assistant"), HTMLElement, "bubble");
    expect(bubble.querySelector(".md")?.textContent).toContain("訳:英語の答え");
    await pushMark(store, ENGLISH, true);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    expect(answer.querySelector(".tl-bubble-assistant")).toBe(bubble);
    expect(bubble.querySelector(".md")?.textContent).toContain("訳:英語の答え");
  });
});

describe("opened, and the mark taken off and put on again", () => {
  test("pressed, the folded response opens to its bubble, still read, and nothing is asked", async () => {
    const { root, ops } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    await act(() => foldOf(answer)?.click());
    expect(foldOf(answer)).toBeNull();
    expect(foldedLabel(answer)).toBeNull();
    expect(answer.querySelector(".tl-bubble-assistant .md")?.textContent).toContain("answer 1");
    expect(readMarkOf(answer).getAttribute("aria-pressed")).toBe("true");
    expect(readMarkOf(answer).getAttribute("aria-label")).toBe("既読を外す");
    expect(answer.getAttribute("data-fold-motion")).toBe("open");
    expect(document.activeElement).toBe(answer);
    expect(ops).toEqual([]);
    expect(navigations).toEqual([]);
  });

  test("a press anywhere on the folded bubble opens it as well, not a position chosen", async () => {
    const { root, ops } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    await press(instanceOf(answer.querySelector(".tl-bubble-assistant .md"), Element, "md"));
    expect(foldedLabel(answer)).toBeNull();
    expect(answer.getAttribute("data-fold-motion")).toBe("open");
    expect(answer.classList.contains("tl-position-selected")).toBe(false);
    expect(ops).toEqual([]);
    expect(navigations).toEqual([]);
  });

  test("a say and a request opened are their bubbles, with no 既読 to take off", async () => {
    const { root, ops } = await open();
    for (const uuid of [SAY_1, PERMIT_1]) {
      const item = itemOf(root, uuid);
      await act(() => foldOf(item)?.click());
      expect(foldOf(item)).toBeNull();
    }
    expect(itemOf(root, SAY_1).querySelector(".say-icon")?.textContent).toBe("🔕");
    expect(itemOf(root, SAY_1).querySelector(".say-read-done")?.textContent).toBe("既読");
    expect(itemOf(root, PERMIT_1).querySelector(".tl-bubble-from")?.textContent).toBe("🔓許可依頼");
    expect(root.querySelector(".tl-read-mark[aria-pressed='true']")).toBeNull();
    expect(ops).toEqual([]);
  });

  test("its ✅既読 takes the mark off: back to its bubble; put on again, it starts folded", async () => {
    const { root, store, ops } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    await act(() => foldOf(answer)?.click());
    await act(() => readMarkOf(answer).click());
    expect(ops).toEqual([`${ANSWER_1} false`]);
    await pushMark(store, ANSWER_1, false);
    expect(foldOf(answer)).toBeNull();
    expect(foldedLabel(answer)).toBeNull();
    expect(readMarkOf(answer).getAttribute("aria-pressed")).toBe("false");
    await pushMark(store, ANSWER_1, true);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    expect(foldOf(answer)).not.toBeNull();
  });
});

describe("opened, pressed again on its bubble (kawaz 2026-11-28)", () => {
  test("the response folds back with the motion of shrinking, still read, nothing asked, no position", async () => {
    const { root, store, ops } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    await act(() => foldOf(answer)?.click());
    await press(instanceOf(answer.querySelector(".tl-bubble-assistant .md"), Element, "md"));
    expect(foldedLabel(answer)).toBe('"✅既読"');
    expect(answer.getAttribute("data-fold-motion")).toBe("close");
    // Its bubble stays drawn, its body as it was.
    expect(answer.querySelector(".tl-bubble-assistant .md")?.textContent).toContain("answer 1");
    expect(store.getState().readMarks.get(SID)?.has(ANSWER_1)).toBe(true);
    expect(answer.classList.contains("tl-position-selected")).toBe(false);
    expect(ops).toEqual([]);
    expect(navigations).toEqual([]);
    // Pressed again, it opens again.
    await act(() => foldOf(answer)?.click());
    expect(foldOf(answer)).toBeNull();
    expect(answer.getAttribute("data-fold-motion")).toBe("open");
  });

  test("a say and a request opened fold back by a press of their bubbles", async () => {
    const { root, ops } = await open();
    for (const [uuid, bubble] of [
      [SAY_1, ".say"],
      [PERMIT_1, ".tl-bubble-permit"],
    ] as const) {
      const item = itemOf(root, uuid);
      await act(() => foldOf(item)?.click());
      expect(foldOf(item)).toBeNull();
      await press(instanceOf(item.querySelector(`:scope > ${bubble}`), Element, bubble));
      expect(foldedLabel(item)).toBe('"✅既読"');
      expect(foldOf(item)).not.toBeNull();
    }
    expect(ops).toEqual([]);
  });

  test("a press on a link or a button in it is that control's: it neither opens nor folds", async () => {
    const LINKED = uuidOf("a", 9);
    const { root } = await open({
      rows: [
        jsonl(
          assistantContentRow([textBlock("see [the page](https://example.com/) here")], {
            uuid: LINKED,
          }),
        ),
      ],
      read: [LINKED],
    });
    const answer = itemOf(root, LINKED);
    const link = instanceOf(answer.querySelector(".tl-bubble-assistant a"), HTMLAnchorElement, "a");
    // Not followed in the test's page.
    link.addEventListener("click", (event) => event.preventDefault());
    // Its first line keeps its link: folded, a press of it does not open.
    await press(link);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    await act(() => foldOf(answer)?.click());
    await press(link);
    expect(foldedLabel(answer)).toBeNull();
    const button = instanceOf(
      answer.querySelector(".tl-bubble-assistant .tl-thinking-tabs button"),
      HTMLButtonElement,
      "md | source",
    );
    await press(button);
    expect(foldedLabel(answer)).toBeNull();
  });

  test("a click that ends a choice of its text is the choice's", async () => {
    const { root, ops } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    const md = instanceOf(answer.querySelector(".tl-bubble-assistant .md"), Element, "md");
    document.getSelection()?.selectAllChildren(md);
    await press(md);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    document.getSelection()?.removeAllRanges();
    await press(md);
    expect(foldedLabel(answer)).toBeNull();
    document.getSelection()?.selectAllChildren(md);
    await press(md);
    expect(foldedLabel(answer)).toBeNull();
    document.getSelection()?.removeAllRanges();
    await press(md);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    expect(ops).toEqual([]);
  });

  test("a press beside its bubble, on the item, neither opens nor folds it", async () => {
    const { root } = await open({ read: [ANSWER_1] });
    const answer = itemOf(root, ANSWER_1);
    await press(answer);
    expect(foldedLabel(answer)).toBe('"✅既読"');
    await act(() => foldOf(answer)?.click());
    await press(answer);
    expect(foldedLabel(answer)).toBeNull();
  });

  test("under a filter, where it does not fold, a press of its bubble folds nothing", async () => {
    const { root, store } = await open({ filter: "bookmark", read: [ANSWER_1] });
    await act(() =>
      store.dispatch({
        type: "bookmarks/loaded",
        sessions: [{ session_id: SID, uuids: [ANSWER_1] }],
      }),
    );
    const answer = itemOf(root, ANSWER_1);
    await press(instanceOf(answer.querySelector(".tl-bubble-assistant .md"), Element, "md"));
    expect(root.querySelector(".tl-item-fold")).toBeNull();
    expect(foldedLabel(answer)).toBeNull();
    expect(answer.hasAttribute("data-fold-motion")).toBe(false);
  });
});

describe("the filters do not fold (DR-0062 P36)", () => {
  test("under 🔔 and 🔐 the say and the request are their bubbles; under ⭐ the response is", async () => {
    for (const filter of ["say", "permit"] as const) {
      const { root } = await open({ filter, read: [ANSWER_1] });
      expect(root.querySelector(".tl-item-fold")).toBeNull();
      const uuid = filter === "say" ? SAY_1 : PERMIT_1;
      expect(
        itemOf(root, uuid).querySelector(filter === "say" ? ".say" : ".tl-bubble-permit"),
      ).not.toBeNull();
      await mounted.unmount();
    }
    const { root, store } = await open({ filter: "bookmark", read: [ANSWER_1] });
    await act(() =>
      store.dispatch({
        type: "bookmarks/loaded",
        sessions: [{ session_id: SID, uuids: [ANSWER_1] }],
      }),
    );
    expect(foldOf(itemOf(root, ANSWER_1))).toBeNull();
    expect(itemOf(root, ANSWER_1).querySelector(".tl-bubble-assistant")).not.toBeNull();
  });
});

describe("a position on a folded response", () => {
  test("landing on it opens it", async () => {
    const { root } = await open({ read: [ANSWER_1], position: ANSWER_1 });
    await drained();
    await drained();
    const answer = itemOf(root, ANSWER_1);
    expect(foldOf(answer)).toBeNull();
    expect(answer.querySelector(".tl-bubble-assistant")).not.toBeNull();
    expect(answer.classList.contains("tl-position-selected")).toBe(true);
    expect(answer.hasAttribute("data-fold-motion")).toBe(false);
  });
});
