// A comment on a quote inside a Timeline bubble (DR-0062 §2, §3, §12, P31),
// mounted.
// 保証内容:
//   - コメント可能なバブルの表示テキスト (応答の md・送信済みコメント本文) を選択すると 💬 ボタンだけが
//     選択の両方の端に 1 つずつ (2 つ) 出 (btw のボタンは出さない)、どちらのクリックでも同じ引用付き
//     フォームが開く。💬 は今の選択で決まり、選択の両方の端が同じバブルの中にある間は
//     出す。ただしマウスのボタンや指を押している間 (pointerdown から pointerup / pointercancel まで) は
//     出さず、離すと出す (💬 そのものの上で押した時は隠さず、クリックでフォームが開く)。キーボードの
//     選択は選んでいる途中も出す。💬 から開いたフォームが開いている間はその選択に出さず、閉じたら残っている選択にすぐ出す。
//     保存時は応答内なら selection アンカー、コメント内なら comment アンカーの comment_add を送る
//   - 送信済みコメント本文は markdown 描画 (DR-0010 §6) であり、選択文字列・前後コンテキストは
//     描画後テキストから取得し (記法記号を含めない)、範囲コメントも描画後テキスト上で再探索してハイライトする
//   - source 表示・jsonl 表示・対象外項目 (ユーザ発話)・agent の TL では選択ボタンを出さない
//   - 範囲コメント付きバブルは再探索した範囲の末尾に 💬 マーカーを表示する (本文テキストを変更しない層に置き、
//     クリックでそのコメント 1 件を選択して 💬 フィルタへ遷移)
//   - 再探索に失敗したコメントは 💬 フィルタで「元の場所が見つからない」を表示する
//   - 範囲コメントの範囲は CSS Highlight (`ccmsg-comment`) に登録される
//   - 範囲選択からフォームを開いた場合、フォームへフォーカスが移ってブラウザ選択が消えても開いている間は
//     `ccmsg-comment` でハイライトを維持する (💬 は付けず、✕ 閉じや別対象切替で解除)
import { afterEach, describe, expect, test } from "bun:test";
import { resetCommentFormDrafts } from "../src/client/components/timeline/comment-form-drafts.ts";
import { h } from "preact";
import { act } from "preact/test-utils";
import {
  commentsPromptText,
  type CommentRecord,
  type QueueSendItem,
  type UserComment,
} from "@ccmsg/protocol";
import type { AgentRef } from "../src/client/locator.ts";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { instanceOf, MemStorage, stubGlobal } from "./helpers.ts";
import { stubHighlights } from "./fake-highlights.ts";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, page, SID, timelineStore, uuidOf } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  resetCommentFormDrafts();
  document.getSelection()?.removeAllRanges();
});

const ANSWER = "起動手順を終えました。次は状態ファイルを書き直すことです。";
const ANSWER_UUID = uuidOf("a", 1);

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

function comment(patch: Partial<UserComment> & Pick<UserComment, "cid">): UserComment {
  return {
    kind: "comment",
    author: "user",
    session_id: SID,
    anchor: { kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER },
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z", after_uuid: ANSWER_UUID },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
    ...patch,
  };
}

const rows = (answer = ANSWER): string[] => [
  jsonl(userContentRow("question 1", { uuid: uuidOf("u", 1) })),
  jsonl(assistantContentRow([textBlock(answer)], { uuid: ANSWER_UUID })),
];

interface Opened {
  root: HTMLElement;
  store: Store;
  adds: Array<Parameters<FakeTranscriptWs["handle"]["commentAdd"]>[1]>;
}

async function open(
  lines: readonly string[],
  records: readonly CommentRecord[] = [],
  options: { filter?: "comment"; agent?: AgentRef } = {},
): Promise<Opened> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  const store = timelineStore(options.agent === undefined ? {} : { agent: options.agent });
  if (options.filter !== undefined) {
    store.dispatch({
      type: "locator/changed",
      locator: { view: "timeline", sid: SID, filter: options.filter },
      sidebar: EMPTY_SIDEBAR_URL,
    });
  }
  store.dispatch({
    type: "comments/loaded",
    readMarks: [],
    sid: SID,
    comments: [...records],
    threads: [],
    drafts: [],
  });
  const ws = new FakeTranscriptWs(store);
  const adds: Opened["adds"] = [];
  const handle = {
    ...ws.handle,
    commentAdd: (sid: string, input: Opened["adds"][number]) => {
      adds.push(input);
      return Promise.resolve({
        ok: true as const,
        comment: comment({ cid: "c9999", session_id: sid, body: input.body }),
      });
    },
    // 送るは保存の後に溜めた分ごと送る (§11): 送れたと答え、フォームが閉じる。
    queueSend: (_sid: string, items: readonly QueueSendItem[]) =>
      Promise.resolve({
        ok: true as const,
        results: items.map((item) =>
          item.kind === "comment"
            ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
            : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
        ),
      }),
  };
  const root = await mounted.mount(store, handle, h(TimelineOf, { agent: options.agent ?? null }));
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page([...lines]));
  return { root, store, adds };
}

/** Chooses `words` in the text below `scope`, as a person's drag does, and
 * lets the page hear of it. */
async function choose(scope: Element, words: string): Promise<void> {
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = node.nodeValue?.indexOf(words) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    await act(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    return;
  }
  throw new Error(`no ${words} below the scope`);
}

function choiceButton(root: HTMLElement): HTMLButtonElement | null {
  const found = root.ownerDocument.querySelector(".tl-comment-choice");
  return found instanceof HTMLButtonElement ? found : null;
}

/** The 💬 by the choice, the one at its start then the one at its end. */
function choiceButtons(root: HTMLElement): HTMLButtonElement[] {
  return [...root.ownerDocument.querySelectorAll(".tl-comment-choice")].filter(
    (found) => found instanceof HTMLButtonElement,
  );
}

function bubbleOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    root.querySelector(`[data-timeline-uuid="${uuid}"] .tl-bubble`),
    HTMLElement,
    `the bubble of ${uuid}`,
  );
}

async function save(root: HTMLElement, text: string): Promise<void> {
  const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
  const input = instanceOf(float.querySelector(".tl-comment-input"), HTMLTextAreaElement, "input");
  await act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const run = instanceOf(
    float.querySelector('.send-split > [aria-current="true"]'),
    HTMLButtonElement,
    "the chosen side",
  );
  await act(async () => {
    run.click();
    await Promise.resolve();
  });
}

describe("choosing text in a bubble (DR-0062 §3)", () => {
  test("in a response's markdown: 💬, the form with the text chosen, and a comment on the quote", async () => {
    const { root, adds } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await choose(text, "状態ファイル");
    const button = choiceButton(root);
    expect(button).not.toBeNull();
    await act(() => button?.click());
    const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
    expect(float.querySelector(".tl-comment-chosen")?.textContent).toBe("状態ファイル");
    await save(root, "どこの?");
    expect(adds).toEqual([
      {
        anchor: {
          kind: "selection",
          uuid: ANSWER_UUID,
          msg_start_with: ANSWER,
          text: "状態ファイル",
          before: "起動手順を終えました。次は",
          after: "を書き直すことです。",
          start: 13,
          end: 19,
        },
        body: "どこの?",
        attachments: [],
        btw: false,
        sendNow: false,
      },
    ]);
  });

  // 何を保証するか (DR-0062 §3): 選択から出るのは 💬 だけで (選択の両方の端に 1 つずつ、2 つ)、
  // btw のボタンは出さない (btw は開いたフォームの 3 分割のボタンから選べる)。
  test("a choice brings out a 💬 at each of its ends, no btw", async () => {
    const { root } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await choose(text, "状態ファイル");
    const buttons = choiceButtons(root);
    expect(buttons).toHaveLength(2);
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "選んだ箇所にコメントする",
      "選んだ箇所にコメントする",
    ]);
    expect(
      root.ownerDocument.querySelector('[aria-label="選んだ箇所について btw で聞く"]'),
    ).toBeNull();
  });

  // 何を保証するか (DR-0062 §3): 両方の端の 💬 のどちらを押しても、同じ引用のコメントのフォームを
  // 開き、同じアンカーのコメントになる。
  test("either 💬 opens the same form: a comment on the same quote", async () => {
    const { root, adds } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    for (const which of [0, 1]) {
      await choose(text, "状態ファイル");
      const button = choiceButtons(root)[which];
      expect(button).toBeDefined();
      await act(() => button?.click());
      const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
      expect(float.querySelector(".tl-comment-chosen")?.textContent).toBe("状態ファイル");
      await save(root, `どこの? ${String(which)}`);
    }
    const quote = {
      kind: "selection" as const,
      uuid: ANSWER_UUID,
      msg_start_with: ANSWER,
      text: "状態ファイル",
      before: "起動手順を終えました。次は",
      after: "を書き直すことです。",
      start: 13,
      end: 19,
    };
    expect(adds.map((add) => add.anchor)).toEqual([quote, quote]);
  });

  // 何を保証するか (DR-0062 §3): 💬 を押してフォームを開いたら、選択が残っていても 💬 を 2 つとも
  // 出さない (選択が同じまま読み直されても)。フォームを閉じたら (✕・保存)、選び直さなくても残って
  // いる選択に 2 つともすぐ出す。
  test("the 💬 go while the form they opened is open, and come back at the choice once it closes", async () => {
    const { root } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await choose(text, "状態ファイル");
    await act(() => choiceButtons(root)[0]?.click());
    expect(root.querySelector(".tl-comment-float")).not.toBeNull();
    expect(choiceButtons(root)).toHaveLength(0);
    // The same choice read again (the page hears of a change of the selection).
    await act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(choiceButtons(root)).toHaveLength(0);
    const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
    await act(() =>
      instanceOf(float.querySelector(".composer-panel-close"), HTMLButtonElement, "✕").click(),
    );
    expect(root.querySelector(".tl-comment-float")).toBeNull();
    expect(choiceButtons(root)).toHaveLength(2);

    await act(() => choiceButtons(root)[1]?.click());
    expect(choiceButtons(root)).toHaveLength(0);
    await save(root, "どこの?");
    expect(root.querySelector(".tl-comment-float")).toBeNull();
    expect(choiceButtons(root)).toHaveLength(2);
  });

  // 何を保証するか (DR-0062 §3): フォームが開いている間でも、別の範囲を選び直せばその選択に
  // 💬 を 2 つ出す。
  test("another choice made while the form is open brings its 💬 out", async () => {
    const { root } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await choose(text, "状態ファイル");
    await act(() => choiceButtons(root)[0]?.click());
    expect(choiceButtons(root)).toHaveLength(0);
    await choose(text, "起動手順");
    expect(root.querySelector(".tl-comment-float")).not.toBeNull();
    expect(choiceButtons(root)).toHaveLength(2);
  });

  // 何を保証するか (DR-0062 §3): マウスのボタンや指を押している間 (pointerdown から pointerup /
  // pointercancel まで) は、選択が吹き出しの中にあっても 💬 を出さない (ドラッグで選んでいる途中の
  // 邪魔になるため)。離すと、その時の選択に 2 つ出す。押す前から出ていた 💬 も、押すと消える。
  for (const release of ["pointerup", "pointercancel"] as const) {
    test(`none while a pointer is pressed on the page, out once it is released (${release})`, async () => {
      const { root } = await open(rows());
      const text = instanceOf(
        bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
        HTMLElement,
        "the response's text",
      );
      await act(() => {
        text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      await choose(text, "状態ファイル");
      expect(choiceButtons(root)).toHaveLength(0);
      await choose(text, "状態ファイルを書き直す");
      expect(choiceButtons(root)).toHaveLength(0);
      await act(() => {
        text.dispatchEvent(new PointerEvent(release, { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons(root)).toHaveLength(2);

      await act(() => {
        text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons(root)).toHaveLength(0);
      await act(() => {
        text.dispatchEvent(new PointerEvent(release, { bubbles: true, cancelable: true }));
      });
      expect(choiceButtons(root)).toHaveLength(2);
    });
  }

  // 何を保証するか (DR-0062 §3): キーボードの選択 (Shift + 矢印等) はポインタを押していないので、
  // 選んでいる途中も選択の変化で出し、選択が変われば付いて出たまま。選択が無くなれば消える。
  test("a choice made by keys: the 💬 are out while it is being made, and go with it", async () => {
    const { root } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await act(() => {
      text.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }),
      );
    });
    await choose(text, "状態ファイル");
    expect(choiceButtons(root)).toHaveLength(2);
    await choose(text, "状態ファイルを書き直す");
    expect(choiceButtons(root)).toHaveLength(2);

    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(choiceButtons(root)).toHaveLength(0);
  });

  // 何を保証するか (DR-0062 §3): 💬 そのものの上で押した時は隠さない (隠すとクリックにならない)。
  // 押している間に選択が解かれても (モバイルのタップ) 消えず、離してクリックすると選んだ時の引用で
  // フォームが開く。
  test("pressed on a 💬 itself: it stays, and the click opens the form on the choice", async () => {
    const { root } = await open(rows());
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    await choose(text, "状態ファイル");
    const button = choiceButtons(root)[1];
    if (button === undefined) throw new Error("no 💬");
    await act(() => {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
    });
    expect(choiceButtons(root)).toHaveLength(2);
    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(choiceButtons(root)).toHaveLength(2);
    await act(() => {
      button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
    });
    expect(choiceButtons(root)).toHaveLength(2);
    await act(() => button.click());
    const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
    expect(float.querySelector(".tl-comment-chosen")?.textContent).toBe("状態ファイル");
  });

  // 何を保証するか (DR-0062 §3): 選択の両方の端がどちらも同じ吹き出しの中にある時だけ出す。
  // 吹き出しとその外 (人の発言) にまたがる選択には出さない。
  test("no 💬 for a choice from a bubble out of it", async () => {
    const { root } = await open(rows());
    const prompt = instanceOf(
      root.querySelector(`[data-timeline-uuid="${uuidOf("u", 1)}"]`),
      HTMLElement,
      "u1",
    );
    const text = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-text]"),
      HTMLElement,
      "the response's text",
    );
    const textNodeWith = (scope: Element, words: string): { node: Text; at: number } => {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.nodeValue?.indexOf(words) ?? -1;
        if (at >= 0 && node instanceof Text) return { node, at };
      }
      throw new Error(`no ${words} below the scope`);
    };
    const from = textNodeWith(prompt, "question");
    const to = textNodeWith(text, "状態ファイル");
    const range = document.createRange();
    range.setStart(from.node, from.at);
    range.setEnd(to.node, to.at + "状態ファイル".length);
    await act(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(document.getSelection()?.isCollapsed).toBe(false);
    expect(choiceButtons(root)).toHaveLength(0);
  });

  test("in a comment sent: a comment on that cid, with the text chosen", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目のコメントの本文" }]);
    const { root, adds } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "一つ目のコメントの本文", status: "delivered" })],
    );
    const body = instanceOf(
      root.querySelector(".tl-bubble-comment .tl-comment-body"),
      HTMLElement,
      "the comment's text",
    );
    await choose(body, "コメント");
    await act(() => choiceButton(root)?.click());
    await save(root, "続き");
    expect(adds.map((add) => add.anchor)).toEqual([
      {
        kind: "comment",
        cid: "c0001",
        text: "コメント",
        before: "一つ目の",
        after: "の本文",
        start: 4,
        end: 8,
      },
    ]);
  });

  test("in a comment sent drawn as markdown: the text chosen and around it as drawn", async () => {
    const body = "## 手順\n\n- **状態**ファイルを読む\n- 書き直す";
    const prompt = commentsPromptText([{ comment: "c0001", body }]);
    const { root, adds } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body, status: "delivered" })],
    );
    const text = instanceOf(
      root.querySelector(".tl-bubble-comment .tl-comment-body li"),
      HTMLElement,
      "the comment's first item",
    );
    await choose(text, "ファイル");
    await act(() => choiceButton(root)?.click());
    await save(root, "続き");
    expect(adds.map((add) => add.anchor)).toEqual([
      {
        kind: "comment",
        cid: "c0001",
        text: "ファイル",
        before: "手順 状態",
        after: "を読む 書き直す",
        start: 5,
        end: 9,
      },
    ]);
  });

  test("no 💬 for a comment's source view", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "**状態**ファイルを読む" }]);
    const { root } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "**状態**ファイルを読む", status: "delivered" })],
    );
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const sourceTab = [...bubble.querySelectorAll("[role=tab]")].find(
      (tab) => tab.textContent === "source",
    );
    await act(() => (sourceTab instanceof HTMLElement ? sourceTab.click() : undefined));
    await choose(
      instanceOf(bubble.querySelector(".tl-bubble-source"), HTMLElement, "source"),
      "ファイル",
    );
    expect(choiceButton(root)).toBeNull();
  });

  test("no 💬 for the source view, the jsonl, a person's prompt or an agent's Timeline", async () => {
    const { root } = await open(rows());
    // A person's prompt is not commented on.
    await choose(
      instanceOf(root.querySelector(`[data-timeline-uuid="${uuidOf("u", 1)}"]`), HTMLElement, "u1"),
      "question",
    );
    expect(choiceButton(root)).toBeNull();
    // The response's head-less source view.
    const bubble = bubbleOf(root, ANSWER_UUID);
    const item = instanceOf(bubble.closest(".tl-item"), HTMLElement, "the response's item");
    const sourceTab = [...item.querySelectorAll("[role=tab]")].find(
      (tab) => tab.textContent === "source",
    );
    expect(sourceTab).toBeDefined();
    await act(() => (sourceTab instanceof HTMLElement ? sourceTab.click() : undefined));
    await choose(
      instanceOf(bubble.querySelector(".tl-bubble-source"), HTMLElement, "source"),
      "状態ファイル",
    );
    expect(choiceButton(root)).toBeNull();
  });

  test("no 💬 in an agent's Timeline", async () => {
    const agent: AgentRef = { agentId: "a0123456789abcdef" };
    const sidechain = { isSidechain: true, agentId: "a0123456789abcdef" };
    const { root } = await open(
      [
        jsonl(userContentRow("調べて", { ...sidechain, uuid: uuidOf("u", 1), parentUuid: null })),
        jsonl(assistantContentRow([textBlock(ANSWER)], { ...sidechain, uuid: ANSWER_UUID })),
      ],
      [],
      { agent },
    );
    expect(root.querySelector(".tl-comment-reply")).toBeNull();
    const text = [...root.querySelectorAll(".tl-bubble-assistant")].at(-1);
    expect(text).toBeDefined();
    if (text === undefined) return;
    await choose(text, "状態ファイル");
    expect(choiceButton(root)).toBeNull();
  });
});

describe("a quote's comment on its bubble (DR-0062 §12, P31)", () => {
  const quoted = (patch: Partial<Extract<UserComment["anchor"], { kind: "selection" }>> = {}) =>
    comment({
      cid: "c0002",
      anchor: {
        kind: "selection",
        uuid: ANSWER_UUID,
        msg_start_with: ANSWER,
        text: "状態ファイル",
        before: "起動手順を終えました。次は",
        after: "を書き直すことです。",
        start: 13,
        end: 19,
        ...patch,
      },
    });

  test("a 💬 after the quote, in a layer that adds no text; pressing it selects that comment", async () => {
    const { root } = await open(rows(), [quoted()]);
    const bubble = bubbleOf(root, ANSWER_UUID);
    const mark = instanceOf(
      bubble.querySelector(".tl-comment-quote-marks .tl-comment-quote-mark"),
      HTMLAnchorElement,
      "the quote's 💬",
    );
    expect(mark.textContent).toBe("");
    expect(mark.getAttribute("aria-label")).toContain("c0002");
    expect(bubble.querySelector("[data-comment-text]")?.textContent?.trim()).toBe(ANSWER);
    expect(mark.getAttribute("href")).toContain("filter=comment");
  });

  test("pressing a quote's 💬 selects that one comment in the 💬 filter", async () => {
    const other = comment({
      cid: "c0003",
      body: "もう一つ",
      anchor: {
        kind: "selection",
        uuid: ANSWER_UUID,
        msg_start_with: ANSWER,
        text: "書き直す",
        before: "",
        after: "",
      },
    });
    const { root, store } = await open(rows(), [quoted(), other]);
    const mark = [...bubbleOf(root, ANSWER_UUID).querySelectorAll(".tl-comment-quote-mark")].find(
      (el) => el.getAttribute("aria-label")?.includes("c0002") === true,
    );
    expect(mark).toBeDefined();
    await act(() => {
      mark?.dispatchEvent(new MouseEvent("click", { bubbles: false, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, filter: "comment" },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    const selected = [
      ...root.querySelectorAll(".tl-bubble-comment[data-unsent][data-comment-selected]"),
    ].map((bubble) => bubble.querySelector(".tl-comment-body")?.textContent);
    expect(selected).toEqual(["ここは?\n"]);
  });

  test("a quote no longer drawn is said lost in the 💬 filter", async () => {
    // What the bubble draws no longer holds it (a translation, a drawing
    // changed): here a quote the response never drew.
    const { root } = await open(
      rows(),
      [quoted({ text: "どこにも無い文字", before: "", after: "" })],
      {
        filter: "comment",
      },
    );
    const bubble = bubbleOf(root, ANSWER_UUID);
    expect(bubble.querySelector(".tl-comment-quote-mark")).toBeNull();
    // Drawn again as the region reports.
    await act(async () => {
      await Promise.resolve();
    });
    const unsent = instanceOf(
      root.querySelector(".tl-bubble-comment[data-unsent]"),
      HTMLElement,
      "the unsent comment",
    );
    expect(unsent.querySelector(".tl-comment-lost")?.textContent).toBe("元の場所が見つからない");
    expect(unsent.querySelector(".tl-comment-selection")?.textContent).toBe("どこにも無い文字");
  });
});

/** Lets the highlight's registration (once per turn of the event loop) run. */
async function painted(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("the quotes painted (DR-0062 §12, §3, P31)", () => {
  test("a quote's comment is painted under ccmsg-comment", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    await open(rows(), [
      comment({
        cid: "c0002",
        anchor: {
          kind: "selection",
          uuid: ANSWER_UUID,
          msg_start_with: ANSWER,
          text: "状態ファイル",
          before: "起動手順を終えました。次は",
          after: "を書き直すことです。",
          start: 13,
          end: 19,
        },
      }),
    ]);
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
  });

  test("a quote in a comment drawn as markdown is found again and painted, with its 💬", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const body = "## 手順\n\n- **状態**ファイルを読む\n- 書き直す";
    const prompt = commentsPromptText([{ comment: "c0001", body }]);
    const { root } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [
        comment({ cid: "c0001", body, status: "delivered" }),
        comment({
          cid: "c0002",
          anchor: {
            kind: "comment",
            cid: "c0001",
            text: "ファイル",
            before: "手順 状態",
            after: "を読む 書き直す",
            start: 5,
            end: 9,
          },
        }),
      ],
    );
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["ファイル"]);
    const bubble = instanceOf(
      root.querySelector(`.tl-bubble-comment:not([data-unsent])`),
      HTMLElement,
      "the comment sent",
    );
    expect(bubble.closest(".tl-item")?.querySelector(".tl-comment-quote-mark")).not.toBeNull();
  });

  test("the choice the form is open on stays painted after the choice is gone, until ✕", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    await choose(
      instanceOf(bubble.querySelector("[data-comment-text]"), HTMLElement, "the text"),
      "状態ファイル",
    );
    await act(() => choiceButton(root)?.click());
    // The form takes the focus, and the choice goes.
    await act(() => {
      document.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
    });
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
    // It is no comment yet: no 💬 after it.
    expect(bubble.querySelector(".tl-comment-quote-mark")).toBeNull();
    const float = instanceOf(root.querySelector(".tl-comment-float"), HTMLElement, "the form");
    await act(() =>
      instanceOf(float.querySelector(".composer-panel-close"), HTMLButtonElement, "✕").click(),
    );
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
  });

  test("a form on another target takes it off; a form on the whole bubble paints nothing", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    await choose(
      instanceOf(bubble.querySelector("[data-comment-text]"), HTMLElement, "the text"),
      "状態ファイル",
    );
    await act(() => choiceButton(root)?.click());
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
    const reply = instanceOf(
      bubble.querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "the bubble's 返信",
    );
    await act(() => reply.click());
    await painted();
    expect(root.querySelector(".tl-comment-float .tl-comment-chosen")).toBeNull();
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
  });
});
