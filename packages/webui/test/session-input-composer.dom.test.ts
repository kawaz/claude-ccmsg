// SessionInputComposer をマウントして、下書きと入力欄の配線を DOM で固定する
// (DR-0035 §5)。判定そのもの (otherTabDraft / storedDraftChange) は
// session-input-store.test.ts。ここでは:
// - 入力が下書きとして保存され、開き直すと入力欄に戻る
// - 別タブが下書きを書き換えた storage event は、このタブで編集していない
//   (空か、書き換え前の下書きのまま) 入力欄にだけ映す
// - このタブで書き換えた入力欄は、別タブの書き込みで巻き戻さない
// - 未確認の送信の注記は、送った文が後から transcript に人の発言として載ると
//   (peers の last_user_input_at が届き、prompt_rows で照合して) 消える。違う文
//   の発言、送る前の時刻の発言では消えない。同じ文を 2 回送ると 1 つずつ消える
// - キー (kawaz 2026-11-30): Tab / Shift+Tab が止まるのは textarea と 3 分割のボタンの選ばれて
//   いる区画だけで、その 2 つの間を回る (他の部品は tabIndex -1、部品にフォーカスが居る時の Tab は
//   textarea へ)。Esc で閉じる。IME の変換中の Esc は閉じない
// 別タブの書き込みは、同じ localStorage に saveDraft で書いてから、その書き込み
// が他のタブに出す storage event (key / oldValue / newValue) を window に送る。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import {
  type ComposerOpenRequest,
  SessionInputComposer,
} from "../src/client/components/SessionInputComposer.tsx";
import {
  draftKey,
  loadDraft,
  resetSessionInputPageState,
  saveDraft,
} from "../src/client/components/session-input-store.ts";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import type {
  BookmarkRow,
  PeerInfo,
  RequestOverride,
  RequestOverrideDelivery,
  RequestOverridePatch,
  RequestOverrideState,
} from "@ccmsg/protocol";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import {
  instanceOf,
  LINK_HTML,
  LINK_MARKDOWN,
  MemStorage,
  pasteHtmlThenPlain,
  peerLocation,
  stubGlobal,
  stubProperty,
} from "./helpers.ts";
import { line as jsonl, userContentRow } from "../../protocol/test/transcript-rows.ts";
import { withDom } from "./dom.ts";
import { Mounted, SID } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  resetSessionInputPageState();
  restores = [stubGlobal("localStorage", new MemStorage())];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

/** 入力欄を開いた SessionInputComposer。 */
async function openComposer(): Promise<HTMLElement> {
  const store = createStore(initialState());
  const ws = createWsClient((action) => store.dispatch(action));
  const root = await mounted.mount(store, ws, h(SessionInputComposer, { sid: SID }));
  const fab = instanceOf(
    root.querySelector(".session-input-fab"),
    HTMLButtonElement,
    "the input FAB",
  );
  await act(() => fab.click());
  return root;
}

function textarea(root: HTMLElement): HTMLTextAreaElement {
  return instanceOf(
    root.querySelector(".session-input-textarea"),
    HTMLTextAreaElement,
    "the input textarea",
  );
}

async function type(root: HTMLElement, value: string): Promise<void> {
  const el = textarea(root);
  await act(() => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 別タブが下書きを `text` に書き換え、このタブに storage event が届く。
 * `oldValue` は書き換える前にそのタブが見ていた本文のキーの値。 */
async function otherTabWrites(text: string, oldValue: string | null): Promise<void> {
  saveDraft(SID, text);
  const newValue = localStorage.getItem(draftKey(SID));
  await act(() => {
    window.dispatchEvent(new StorageEvent("storage", { key: draftKey(SID), oldValue, newValue }));
  });
}

describe("SessionInputComposer header", () => {
  test("the destination has no caption, only its accessible name", async () => {
    const root = await openComposer();
    const target = instanceOf(
      root.querySelector(".session-input-target"),
      HTMLElement,
      "the destination",
    );
    expect(target.getAttribute("role")).toBe("group");
    expect(target.getAttribute("aria-label")).toBe("入力先");
    expect(target.textContent).not.toContain("入力先");
  });
});

describe("SessionInputComposer keys", () => {
  function panel(root: HTMLElement): HTMLElement {
    return instanceOf(root.querySelector(".session-input-panel"), HTMLElement, "the panel");
  }

  function chosenSide(root: HTMLElement): HTMLButtonElement {
    return instanceOf(
      root.querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "the chosen side",
    );
  }

  async function key(init: KeyboardEventInit): Promise<boolean> {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement)) throw new Error("nothing has the focus");
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    await act(() => {
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  test("Tab stops at the textarea and the chosen side alone, going round between them", async () => {
    const root = await openComposer();
    await type(root, "送る文");
    const stops = [...panel(root).querySelectorAll("button, select, textarea, input, a[href]")]
      .filter((el) => el instanceof HTMLElement && el.tabIndex >= 0)
      .map((el) => el.className);
    expect(stops).toEqual(["session-input-textarea", "send-split-side send-split-now"]);
    textarea(root).focus();
    expect(await key({ key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(chosenSide(root));
    expect(await key({ key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(textarea(root));
    expect(await key({ key: "Tab", shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(chosenSide(root));
    expect(await key({ key: "Tab", shiftKey: true })).toBe(true);
    expect(document.activeElement).toBe(textarea(root));
    // A control the pointer focused: Tab goes on to the textarea.
    instanceOf(root.querySelector(".composer-attach-btn"), HTMLButtonElement, "📎").focus();
    expect(await key({ key: "Tab" })).toBe(true);
    expect(document.activeElement).toBe(textarea(root));
  });

  // A tap on any button of the box keeps the textarea's focus, so a phone's
  // keyboard stays out (kawaz 2026-12-01): the press's default is taken on the
  // pointerdown and the mousedown (iOS moves the focus on the latter). A select
  // and the textarea itself are left alone.
  test("a press on a button of the box takes no default while the textarea has the focus", async () => {
    const root = await openComposer();
    await type(root, "送る文");
    textarea(root).focus();
    const pressed = (el: Element, type: "pointerdown" | "mousedown") => {
      const event =
        type === "pointerdown"
          ? new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch" })
          : new MouseEvent(type, { bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const buttons = [...panel(root).querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(2);
    for (const button of buttons) {
      expect([button.className, pressed(button, "pointerdown")]).toEqual([button.className, true]);
      expect([button.className, pressed(button, "mousedown")]).toEqual([button.className, true]);
    }
    expect(pressed(textarea(root), "pointerdown")).toBe(false);
    const select = panel(root).querySelector("select");
    if (select !== null) expect(pressed(select, "pointerdown")).toBe(false);
    // Without the textarea's focus, a press is as it was.
    textarea(root).blur();
    expect(pressed(chosenSide(root), "pointerdown")).toBe(false);
  });

  test("Esc closes it; an Esc while a word is converted does not", async () => {
    const root = await openComposer();
    textarea(root).focus();
    expect(await key({ key: "Escape", isComposing: true })).toBe(false);
    expect(root.querySelector(".session-input-panel")).not.toBeNull();
    expect(await key({ key: "Escape" })).toBe(true);
    expect(root.querySelector(".session-input-panel")).toBeNull();
    expect(root.querySelector(".session-input-fab")).not.toBeNull();
  });
});

describe("SessionInputComposer draft", () => {
  test("what is typed is saved as the draft and comes back when the input is opened again", async () => {
    const root = await openComposer();
    await type(root, "書きかけの文");
    expect(loadDraft(SID)?.text).toBe("書きかけの文");

    await mounted.unmount();
    const again = await openComposer();
    expect(textarea(again).value).toBe("書きかけの文");
  });

  test("another tab's draft shows in an input this tab has not edited", async () => {
    saveDraft(SID, "前からの下書き");
    const before = localStorage.getItem(draftKey(SID));
    const root = await openComposer();
    expect(textarea(root).value).toBe("前からの下書き");

    await otherTabWrites("別タブで書いた文", before);
    expect(textarea(root).value).toBe("別タブで書いた文");
  });

  test("another tab's draft shows in an empty input", async () => {
    const root = await openComposer();
    await otherTabWrites("別タブで書いた文", null);
    expect(textarea(root).value).toBe("別タブで書いた文");
  });

  test("an input this tab has edited is not rolled back by another tab's write", async () => {
    saveDraft(SID, "前からの下書き");
    const before = localStorage.getItem(draftKey(SID));
    const root = await openComposer();
    await type(root, "このタブで直した文");

    // 別タブは「前からの下書き」を見ていて、それを書き換えた。
    await otherTabWrites("別タブで書いた文", before);
    expect(textarea(root).value).toBe("このタブで直した文");
  });
});

// DR-0041 §6.3: the effort of one send. The select's groups are in effect /
// turn (⏱️, carried by the user_prompt) / session (📌 and 🏛️, a
// request_override sent ahead of the user_prompt); choosing sends nothing,
// the send applies it.
describe("SessionInputComposer effort", () => {
  /** What the composer asked the ws, in order. */
  type Call =
    | { op: "request_override"; patch: RequestOverridePatch }
    | { op: "user_prompt"; text: string; override?: RequestOverride };
  /** The composer, opened, over a ws that records what it is asked: its
   * userPrompt answers `outcome`, its requestOverride answers when the test
   * says (`answerOverride`). The session runs on fable / low; `overrides`
   * is what ev:"request_override" says of it. */
  async function openWith(
    outcome: "accepted" | "unconfirmed",
    overrides?: RequestOverrideState,
    delivery: RequestOverrideDelivery = "applied",
  ): Promise<{ root: HTMLElement; calls: Call[]; answerOverride: () => Promise<void> }> {
    const store = createStore(initialState());
    store.dispatch({
      type: "session-status/loaded",
      sid: SID,
      snapshot: {
        todos: [],
        workflows: [],
        background: [],
        context: {
          model: "claude-fable-5-1",
          effort: "low",
          timestamp: "t",
          engine: { model: "claude-fable-5-1", effort: "low" },
        },
      },
    });
    if (overrides !== undefined) {
      store.dispatch({
        type: "request-overrides/loaded",
        sessions: [{ session_id: SID, ...overrides }],
      });
    }
    const calls: Call[] = [];
    const waiting: (() => void)[] = [];
    const ws: WsHandle = {
      ...createWsClient((action) => store.dispatch(action)),
      requestOverride: (_sid, patch) => {
        calls.push({ op: "request_override", patch });
        return new Promise((resolve) => {
          waiting.push(() => resolve({ ok: true, delivery }));
        });
      },
      userPrompt: async (_sid, text, override) => {
        calls.push({ op: "user_prompt", text, ...(override !== undefined ? { override } : {}) });
        return outcome === "accepted"
          ? { ok: true, outcome }
          : { ok: true, outcome, received_at: new Date().toISOString() };
      },
    };
    const root = await mounted.mount(store, ws, h(SessionInputComposer, { sid: SID }));
    const fab = instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
    await act(() => fab.click());
    const answerOverride = async () => {
      await act(async () => {
        for (const answer of waiting.splice(0)) answer();
        await drained();
      });
    };
    return { root, calls, answerOverride };
  }
  /** The effort at rest: the text that opens its select. */
  function text(root: HTMLElement): HTMLButtonElement {
    return instanceOf(
      root.querySelector('button.override-value[aria-label="送信の effort"]'),
      HTMLButtonElement,
      "the effort at rest",
    );
  }
  /** Press the effort's text: its select is drawn in its place. */
  async function select(root: HTMLElement): Promise<HTMLSelectElement> {
    const at = text(root);
    await act(() => at.click());
    return instanceOf(
      root.querySelector('select[aria-label="送信の effort"]'),
      HTMLSelectElement,
      "the effort select",
    );
  }
  /** What the effort shows at rest: the chosen option's label. */
  const collapsed = (root: HTMLElement) => text(root).textContent ?? "";
  async function choose(root: HTMLElement, label: string): Promise<void> {
    const el = await select(root);
    const option = [...el.options].find((o) => o.textContent === label);
    if (option === undefined) throw new Error(`no option ${label}`);
    await act(() => {
      el.value = option.value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  /** Every promise the send chained (the replies, the composer's own
   * continuations) has settled: a task runs only once the microtasks before
   * it have. */
  const drained = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function send(root: HTMLElement): Promise<void> {
    const button = instanceOf(
      root.querySelector(".send-split-now"),
      HTMLButtonElement,
      "送る's side",
    );
    await act(async () => {
      button.click();
      await drained();
    });
  }

  test("the effort alone, in the in-effect, turn and session groups (§6.2's example)", async () => {
    const { root } = await openWith("accepted");
    // At rest the text, no select; pressed, the one select of the effort.
    expect(root.querySelectorAll(".session-input-panel select")).toHaveLength(0);
    expect(collapsed(root)).toBe("low");
    const el = await select(root);
    expect(root.querySelectorAll(".session-input-panel select")).toHaveLength(1);
    // Open, it stays in the send's row, left of the split button (btw, 後で, 送る).
    expect(el.parentElement?.classList.contains("session-input-actions")).toBe(true);
    expect(el.nextElementSibling?.classList.contains("send-split")).toBe(true);
    expect(document.activeElement).toBe(el);
    expect(
      [...el.querySelectorAll("optgroup")].map((group) => [
        group.label,
        [...group.querySelectorAll("option")].map((option) => option.textContent),
      ]),
    ).toEqual([
      ["in effect", ["low"]],
      ["turn", ["⏱️low", "⏱️medium", "⏱️high", "⏱️xhigh", "⏱️max"]],
      ["session", ["🏛️low", "📌medium", "📌high", "📌xhigh", "📌max"]],
    ]);
    // Escape: back to the text, which takes the focus.
    await act(() => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.activeElement).toBe(text(root));
    // Chosen and not sent yet: the text shows what was chosen.
    await choose(root, "📌high");
    expect(root.querySelectorAll(".session-input-panel select")).toHaveLength(0);
    expect(collapsed(root)).toBe("📌high");
  });

  // §6.3: the effort takes no row of its own. At rest it is in the row of the
  // attach button and the send, left of the split button (btw, 後で, 送る).
  test("at rest, the effort is in the send's row, left of the split button", async () => {
    const { root } = await openWith("accepted");
    const effort = text(root);
    const row = instanceOf(effort.parentElement, HTMLElement, "the effort's row");
    expect(row.classList.contains("session-input-actions")).toBe(true);
    expect(effort.nextElementSibling?.classList.contains("send-split")).toBe(true);
    expect(row.querySelector(".composer-attach-btn")).not.toBeNull();
  });

  test("the in-effect option shows the layer in force and its value", async () => {
    const { root } = await openWith("accepted", {
      session: { model: "fable", effort: "xhigh" },
      once: { model: null, effort: "high" },
    });
    expect(collapsed(root)).toBe("⏱️high");
  });

  test("⏱️ goes with the user_prompt, and the select goes back to the in-effect option once accepted", async () => {
    const { root, calls } = await openWith("accepted");
    await type(root, "軽く答えて");
    await choose(root, "⏱️high");
    await send(root);
    expect(calls).toEqual([
      { op: "user_prompt", text: "軽く答えて", override: { effort: "high" } },
    ]);
    const fab = instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
    await act(() => fab.click());
    expect(collapsed(root)).toBe("low");
  });

  test("📌 sends the request_override first, and the user_prompt once it is answered", async () => {
    const { root, calls, answerOverride } = await openWith("accepted");
    await type(root, "x");
    await choose(root, "📌high");
    await send(root);
    expect(calls).toEqual([{ op: "request_override", patch: { effort: "high" } }]);
    await answerOverride();
    expect(calls).toEqual([
      { op: "request_override", patch: { effort: "high" } },
      { op: "user_prompt", text: "x", override: {} },
    ]);
  });

  // §6.5: 🏛️ clears the effort's session and one-shot overrides.
  test("🏛️ sends the effort as null ahead of the user_prompt", async () => {
    const { root, calls, answerOverride } = await openWith("accepted", {
      session: { model: "fable", effort: "max" },
      once: { model: null, effort: null },
    });
    expect(collapsed(root)).toBe("📌max");
    await type(root, "x");
    await choose(root, "🏛️low");
    await send(root);
    await answerOverride();
    expect(calls).toEqual([
      { op: "request_override", patch: { effort: null } },
      { op: "user_prompt", text: "x", override: {} },
    ]);
  });

  // The session override stays apart from the prompt: one no module took is
  // said in the FAB, and the prompt goes all the same.
  test("a request_override no module took is said, and the user_prompt still goes", async () => {
    const { root, calls, answerOverride } = await openWith("unconfirmed", undefined, "no_module");
    expect(root.querySelector(".session-input-override-notice")).toBeNull();
    await type(root, "x");
    await choose(root, "📌high");
    await send(root);
    await answerOverride();
    expect(calls.map((call) => call.op)).toEqual(["request_override", "user_prompt"]);
    expect(root.querySelector(".session-input-override-notice")?.textContent).toContain(
      "受け口 (hooks module) が無い",
    );
    expect(collapsed(root)).toBe("📌high");
  });

  test("kept with the text when the send is not confirmed", async () => {
    const { root, calls } = await openWith("unconfirmed");
    await type(root, "x");
    await choose(root, "⏱️max");
    await send(root);
    expect(calls).toEqual([{ op: "user_prompt", text: "x", override: { effort: "max" } }]);
    expect(collapsed(root)).toBe("⏱️max");
  });
});

// The textarea's top-left grip: dragging it moves the top edge, the bottom
// edge staying (the browser's own resize stays at the bottom-right). happy-dom
// lays nothing out, so the boxes are stubbed: the textarea's bottom at 500 and
// its CSS min-height 112, the panel's top at 300 (room for 300 more).
describe("SessionInputComposer textarea top grip", () => {
  const BOTTOM = 500;
  const MIN = 112;

  async function openWithBoxes() {
    const root = await openComposer();
    const el = textarea(root);
    const panel = instanceOf(root.querySelector(".session-input-panel"), HTMLElement, "the panel");
    const height = () => Math.max(MIN, Number.parseFloat(el.style.height) || MIN);
    restores.push(
      stubProperty(el, "getBoundingClientRect", {
        value: () => new DOMRect(0, BOTTOM - height(), 300, height()),
      }),
      stubProperty(panel, "getBoundingClientRect", {
        value: () => new DOMRect(0, 300, 360, 400),
      }),
    );
    const grip = instanceOf(
      root.querySelector(".session-input-textarea-ring > .session-input-resize-top"),
      HTMLElement,
      "the top grip",
    );
    return { root, el, panel, grip };
  }

  async function drag(target: HTMLElement, from: number, ...to: number[]): Promise<void> {
    await act(() => {
      target.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, clientY: from }),
      );
    });
    for (const y of to) {
      await act(() => {
        target.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientY: y }),
        );
      });
    }
    await act(() => {
      target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
    });
  }

  test("the grip sits on the textarea's corner, apart from the layout", async () => {
    const { root, grip } = await openWithBoxes();
    // Inside the textarea's ring, after the textarea: no row of its own.
    expect(grip.previousElementSibling).toBe(textarea(root));
    expect(grip.getAttribute("role")).toBe("separator");
  });

  test("dragging it up makes the textarea taller by as much, down shorter", async () => {
    const { el, panel, grip } = await openWithBoxes();
    // Grabbed 5px below the top edge, the top edge follows 5px above the
    // pointer.
    await drag(grip, BOTTOM - MIN + 5, BOTTOM - MIN - 45);
    expect(el.style.height).toBe(`${MIN + 50}px`);
    await drag(grip, BOTTOM - MIN - 50 + 5, BOTTOM - MIN - 20 + 5);
    expect(el.style.height).toBe(`${MIN + 20}px`);
    // Past the bottom edge: 0, which the min-height raises.
    await drag(grip, BOTTOM - MIN - 20, BOTTOM + 100);
    expect(el.style.height).toBe("0px");
    // The panel's own drag did not start: it stays where the CSS puts it.
    expect(panel.style.top).toBe("");
  });

  test("it grows no further than the panel's top can go and stay in view", async () => {
    const { el, grip } = await openWithBoxes();
    await drag(grip, BOTTOM - MIN, -1000);
    expect(el.style.height).toBe(`${MIN + 300}px`);
  });

  test("a panel moved by hand (placed by its top) moves up as the textarea grows", async () => {
    const { root, el, panel, grip } = await openWithBoxes();
    const header = instanceOf(
      root.querySelector(".session-input-panel-header"),
      HTMLElement,
      "the panel header",
    );
    await drag(header, 310, 290);
    // The click a browser fires after the pointerup, which the drag swallows
    // (left waiting, it would swallow the next test's click).
    await act(() => header.click());
    expect(panel.style.top).toBe("280px");
    await drag(grip, BOTTOM - MIN, BOTTOM - MIN - 50);
    expect(el.style.height).toBe(`${MIN + 50}px`);
    expect(panel.style.top).toBe("230px");
  });
});

// DR-0040 §7: まとめて許可 on a permit bubble opens this composer through
// SessionView's request (OpenComposerContext). Each new seq opens it as the FAB
// does, focus included; a re-render with the same seq does not.
describe("SessionInputComposer opened from outside", () => {
  test("a new open request opens the panel with the textarea focused, once per request", async () => {
    const store = createStore(initialState());
    const ws = createWsClient((action) => store.dispatch(action));
    let ask = (): void => {};
    function Host() {
      const [requests, setRequests] = useState(0);
      ask = () => setRequests((n) => n + 1);
      return h(SessionInputComposer, { sid: SID, openRequest: { seq: requests } });
    }
    const root = await mounted.mount(store, ws, h(Host, null));
    expect(root.querySelector(".session-input-fab")).not.toBeNull();
    expect(root.querySelector(".session-input-textarea")).toBeNull();

    await act(() => ask());
    expect(document.activeElement).toBe(textarea(root));
    expect(root.querySelector(".session-input-fab")).toBeNull();

    // Closed by the person, it stays closed until the next request.
    const close = instanceOf(
      root.querySelector(".composer-panel-close"),
      HTMLButtonElement,
      "the close button",
    );
    await act(() => close.click());
    expect(root.querySelector(".session-input-textarea")).toBeNull();
    await act(() => store.dispatch({ type: "agents/loaded", agents: [] }));
    expect(root.querySelector(".session-input-textarea")).toBeNull();
    await act(() => ask());
    expect(document.activeElement).toBe(textarea(root));
  });

  /** The composer under a host whose `ask(fill)` makes one open request with
   * `fill` (what SessionView does for OpenComposerContext). */
  async function mountAskedWithFill(): Promise<{
    root: HTMLElement;
    ask: (fill: string) => Promise<void>;
  }> {
    const store = createStore(initialState());
    const ws = createWsClient((action) => store.dispatch(action));
    let request = (_fill: string): void => {};
    function Host() {
      const [state, setState] = useState<ComposerOpenRequest>({ seq: 0 });
      request = (fill) => setState((prev) => ({ seq: prev.seq + 1, fill }));
      return h(SessionInputComposer, { sid: SID, openRequest: state });
    }
    const root = await mounted.mount(store, ws, h(Host, null));
    return { root, ask: (fill) => act(() => request(fill)) };
  }

  test("an open request puts its text into an empty textarea and saves it as the draft", async () => {
    const { root, ask } = await mountAskedWithFill();
    await ask("以下の操作を許可します。");
    expect(document.activeElement).toBe(textarea(root));
    expect(textarea(root).value).toBe("以下の操作を許可します。");
    expect(loadDraft(SID)?.text).toBe("以下の操作を許可します。");
  });

  test("an open request leaves a textarea with something in it as it is", async () => {
    saveDraft(SID, "書きかけの文");
    const { root, ask } = await mountAskedWithFill();
    await ask("以下の操作を許可します。");
    expect(document.activeElement).toBe(textarea(root));
    expect(textarea(root).value).toBe("書きかけの文");
    expect(loadDraft(SID)?.text).toBe("書きかけの文");
  });
});

describe("SessionInputComposer paste of Finder items", () => {
  // Finder の cmd+c はファイルもディレクトリも kind:"file" の item で置き、
  // 名前を text/plain に添える。ディレクトリは upload できないので添付に
  // せず名前をテキストで caret 位置に入れ、ファイルは従来どおり添付にする
  // (DR-0015 §2.5)。
  /** 送られた upload を数えるだけで、終わらせない XHR。 */
  let uploads: string[] = [];
  class PendingXhr {
    upload = {};
    open(): void {}
    send(form: FormData): void {
      const file = form.get("file");
      uploads.push(file instanceof File ? file.name : "");
    }
  }
  beforeEach(() => {
    uploads = [];
    restores.push(stubGlobal("XMLHttpRequest", PendingXhr));
  });

  function fileItem(file: File, directory: boolean) {
    return {
      kind: "file",
      type: file.type,
      getAsFile: () => file,
      webkitGetAsEntry: () => ({ isDirectory: directory, name: file.name }),
    };
  }
  function textItem() {
    return {
      kind: "string",
      type: "text/plain",
      getAsFile: () => null,
      webkitGetAsEntry: () => null,
    };
  }

  // `html`: the clipboard's text/html beside the items (none when left out).
  async function paste(root: HTMLElement, items: unknown[], html = ""): Promise<Event> {
    const el = textarea(root);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const getData = (type: string): string => (type === "text/html" ? html : "");
    restores.push(stubProperty(event, "clipboardData", { value: { items, getData } }));
    await act(() => {
      el.dispatchEvent(event);
    });
    return event;
  }

  function attachmentLabels(root: HTMLElement): string[] {
    return Array.from(
      root.querySelectorAll(".composer-attachment-label"),
      (n) => n.textContent ?? "",
    );
  }

  test("a directory goes in as its name at the caret, with no attachment", async () => {
    const root = await openComposer();
    await type(root, "see  here");
    textarea(root).setSelectionRange(4, 4);
    const event = await paste(root, [
      fileItem(new File([], "project", { type: "" }), true),
      textItem(),
    ]);
    expect(event.defaultPrevented).toBe(true);
    expect(textarea(root).value).toBe("see project here");
    expect(textarea(root).selectionStart).toBe(11);
    expect(attachmentLabels(root)).toEqual([]);
    expect(uploads).toEqual([]);
  });

  test("a file is attached as before, and a directory beside it goes in as text", async () => {
    const root = await openComposer();
    await paste(root, [
      fileItem(new File([], "project", { type: "" }), true),
      fileItem(new File([new Uint8Array([1])], "note.txt", { type: "text/plain" }), false),
      textItem(),
    ]);
    expect(textarea(root).value).toBe("project[FILE1]");
    expect(uploads).toEqual(["note.txt"]);
    expect(attachmentLabels(root).length).toBe(1);
    expect(attachmentLabels(root)[0]).toContain("note.txt");
    // The upload under way holds 送る back, said in its name and title (its
    // text stays 送る).
    const send = instanceOf(root.querySelector(".send-split-now"), HTMLButtonElement, "送る");
    expect(send.getAttribute("aria-disabled")).toBe("true");
    expect(send.textContent).toBe("送る");
    expect(send.getAttribute("aria-label")).toBe("送る (アップロード中...)");
    expect(send.title).toBe("アップロード中...");
  });

  // ファイルのある貼り付けは添付が引き受け、横の text/html は markdown に直さない
  // (DR-0065)。
  test("a file pasted with HTML beside it is attached, and the HTML not put in", async () => {
    const root = await openComposer();
    const event = await paste(
      root,
      [fileItem(new File([new Uint8Array([1])], "shot.png", { type: "image/png" }), false)],
      LINK_HTML,
    );
    expect(event.defaultPrevented).toBe(true);
    // 空の欄 (行頭) に入れるので [FILE1] と改行 (kawaz 2026-12-03)
    expect(textarea(root).value).toBe("[FILE1]\n");
    expect(uploads).toEqual(["shot.png"]);
  });

  test("text alone is left to the browser's own paste", async () => {
    const root = await openComposer();
    const event = await paste(root, [textItem()]);
    expect(event.defaultPrevented).toBe(false);
    expect(uploads).toEqual([]);
  });
});

describe("SessionInputComposer paste of HTML", () => {
  // ファイルの無い HTML の貼り付けは markdown に直して caret に入れ、下書きにも残る
  // (DR-0065、入れ方と直し方は paste-html-as-markdown.dom.test.ts)。
  test("goes in as markdown at the caret and is kept as the draft", async () => {
    const root = await openComposer();
    await type(root, "読んで: ");
    const pasted = await pasteHtmlThenPlain(textarea(root));
    await act(() => Promise.resolve());
    expect(pasted).toEqual({
      htmlTaken: true,
      value: `読んで: ${LINK_MARKDOWN}`,
      plainTaken: false,
    });
    expect(loadDraft(SID)?.text).toBe(`読んで: ${LINK_MARKDOWN}`);
  });
});

describe("SessionInputComposer hidden", () => {
  // Terminal タブの間は出さないが instance は残す (SessionView が hidden を渡す)。
  let setHidden: (hidden: boolean) => void = () => {};
  function Host() {
    const [hidden, set] = useState(false);
    setHidden = set;
    return h(SessionInputComposer, { sid: SID, hidden });
  }
  async function mountHost(): Promise<HTMLElement> {
    const store = createStore(initialState());
    const ws = createWsClient((action) => store.dispatch(action));
    return mounted.mount(store, ws, h(Host, {}));
  }
  function fabOf(root: HTMLElement): HTMLButtonElement {
    return instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the input FAB");
  }
  function panelOf(root: HTMLElement): HTMLElement {
    return instanceOf(root.querySelector(".session-input-panel"), HTMLElement, "the input panel");
  }

  test("the FAB is hidden and comes back as the same element", async () => {
    const root = await mountHost();
    const fab = fabOf(root);
    expect(fab.hidden).toBe(false);
    await act(() => setHidden(true));
    expect(fabOf(root)).toBe(fab);
    expect(fab.hidden).toBe(true);
    await act(() => setHidden(false));
    expect(fabOf(root)).toBe(fab);
    expect(fab.hidden).toBe(false);
  });

  test("an open panel is hidden with its draft kept, and is still open when shown again", async () => {
    const root = await mountHost();
    await act(() => fabOf(root).click());
    await type(root, "書きかけの文");
    const panel = panelOf(root);
    const area = textarea(root);

    await act(() => setHidden(true));
    expect(panelOf(root)).toBe(panel);
    expect(panel.hidden).toBe(true);

    await act(() => setHidden(false));
    expect(panelOf(root)).toBe(panel);
    expect(panel.hidden).toBe(false);
    expect(textarea(root)).toBe(area);
    expect(area.value).toBe("書きかけの文");
  });

  test("a click outside while hidden does not close the open panel", async () => {
    const root = await mountHost();
    await act(() => fabOf(root).click());
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
    await act(() => setHidden(true));
    await act(() => document.body.click());
    await act(() => setHidden(false));
    expect(panelOf(root).hidden).toBe(false);
  });
});

describe("SessionInputComposer unconfirmed sends that land later", () => {
  /** The composer, opened and connected, over a ws whose user_prompt is never
   * confirmed and whose prompt_rows answers `rows()` (what the transcript
   * holds then), recording each `since` it was asked with. The daemon's clock
   * is `daemonBehindMs` behind this page's. */
  async function openUnconfirmed(rows: () => readonly BookmarkRow[], daemonBehindMs = 0) {
    const store = createStore(initialState());
    store.dispatch({ type: "conn/status", status: "connected" });
    const asked: (string | undefined)[] = [];
    const ws: WsHandle = {
      ...createWsClient((action) => store.dispatch(action)),
      userPrompt: async () => ({
        ok: true,
        outcome: "unconfirmed",
        received_at: new Date(Date.now() - daemonBehindMs).toISOString(),
      }),
      promptRows: async (sid, since) => {
        asked.push(since);
        return { ok: true, sid, rows: [...rows()] };
      },
    };
    const root = await mounted.mount(store, ws, h(SessionInputComposer, { sid: SID }));
    await act(() =>
      instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB").click(),
    );
    /** The session's last input moved to `at` (ev:"peers"). */
    const lastInputAt = async (at: string) => {
      const peer: PeerInfo = {
        sid: SID,
        ...peerLocation("owner/repo", "ws"),
        cwd: "/w",
        last_user_input_at: at,
      };
      await act(async () => {
        store.dispatch({ type: "peers/loaded", peers: [peer] });
        await settled();
      });
    };
    return { root, asked, lastInputAt };
  }
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  async function sendText(root: HTMLElement, value: string): Promise<void> {
    await type(root, value);
    const button = instanceOf(
      root.querySelector(".send-split-now"),
      HTMLButtonElement,
      "送る's side",
    );
    await act(async () => {
      button.click();
      await settled();
    });
  }
  const notices = (root: HTMLElement) =>
    [...root.querySelectorAll(".session-input-notice-excerpt")].map((el) => el.textContent);
  /** The row of a prompt `text` written `ms` from now. */
  let n = 0;
  function promptRow(text: string, ms: number): BookmarkRow {
    n += 1;
    const uuid = `d0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const timestamp = new Date(Date.now() + ms).toISOString();
    return { uuid, lines: [jsonl(userContentRow(text, { uuid, timestamp }))] };
  }

  test("the notice goes once the sent text lands in the transcript after the deadline", async () => {
    let rows: BookmarkRow[] = [];
    const { root, asked, lastInputAt } = await openUnconfirmed(() => rows);
    await sendText(root, "重い処理の後で見て");
    expect(notices(root)).toEqual(["「重い処理の後で見て」"]);
    // Nothing landed yet: no prompt of the person after the send, nothing asked.
    expect(asked).toEqual([]);

    const row = promptRow("重い処理の後で見て", 60_000);
    rows = [row];
    await lastInputAt(new Date(Date.now() + 60_000).toISOString());
    expect(asked).toHaveLength(1);
    expect(notices(root)).toEqual([]);
    expect(textarea(root).value).toBe("");
  });

  test("a prompt of another text leaves the notice", async () => {
    let rows: BookmarkRow[] = [];
    const { root, asked, lastInputAt } = await openUnconfirmed(() => rows);
    await sendText(root, "これを送った");
    rows = [promptRow("端末で打った別の文", 1_000)];
    await lastInputAt(new Date(Date.now() + 1_000).toISOString());
    expect(asked).toHaveLength(1);
    expect(notices(root)).toEqual(["「これを送った」"]);
    expect(textarea(root).value).toBe("これを送った");
    // The text is the unconfirmed send's: 送る warns that it may go twice, in
    // its name and title (its text stays 送る).
    const send = instanceOf(root.querySelector(".send-split-now"), HTMLButtonElement, "送る");
    expect(send.textContent).toBe("送る");
    expect(send.getAttribute("aria-label")).toBe("送る (もう一度送信)");
    expect(send.title).toBe("もう一度送信");
  });

  test("a prompt written before the send leaves the notice, and is not asked for", async () => {
    const rows = [promptRow("前にも送った", -60_000)];
    const { root, asked, lastInputAt } = await openUnconfirmed(() => rows);
    await sendText(root, "前にも送った");
    await lastInputAt(new Date(Date.now() - 60_000).toISOString());
    expect(asked).toEqual([]);
    expect(notices(root)).toEqual(["「前にも送った」"]);
  });

  // The page's clock (an iPad's, say) runs a minute ahead of the daemon's
  // machine, which writes the transcript: the prompt that landed right away
  // reads as written before the page's send, and is found by the daemon's
  // time of the send.
  test("a page whose clock runs ahead still sees the prompt that landed right away", async () => {
    let rows: BookmarkRow[] = [];
    const { root, asked, lastInputAt } = await openUnconfirmed(() => rows, 60_000);
    await sendText(root, "すぐ載った");
    rows = [promptRow("すぐ載った", -59_000)];
    await lastInputAt(new Date(Date.now() - 59_000).toISOString());
    expect(asked).toHaveLength(1);
    expect(notices(root)).toEqual([]);
  });

  test("the same text sent twice goes one notice per prompt that lands", async () => {
    let rows: BookmarkRow[] = [];
    const { root, lastInputAt } = await openUnconfirmed(() => rows);
    await sendText(root, "もう一度");
    await sendText(root, "もう一度");
    expect(notices(root)).toEqual(["「もう一度」", "「もう一度」"]);

    rows = [promptRow("もう一度", 1_000)];
    await lastInputAt(new Date(Date.now() + 1_000).toISOString());
    expect(notices(root)).toEqual(["「もう一度」"]);

    rows = [...rows, promptRow("もう一度", 2_000)];
    await lastInputAt(new Date(Date.now() + 2_000).toISOString());
    expect(notices(root)).toEqual([]);
  });
});
