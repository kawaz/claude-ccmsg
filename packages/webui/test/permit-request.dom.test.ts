// 許可依頼バブル (PermitRequestBubble) の Timeline マウントテスト。
// 保証内容:
// - transcript の permit 呼び出しのうち結果が PERMIT_REQUESTED_TEXT のもののみバブル化する
//   (拒否・未完了呼び出しや subagent TL の呼び出しは表示しない)
// - ブロックされた行動・添付 (パス見出しの折り畳み)・許可対象 (intent / コマンド) を表示し、
//   添付がない場合は添付セクションを省略する
// - 添付は展開時に daemon から読み込み (permit_attachment_read)、内容またはエラー理由を表示する
//   (取得成功後は再展開しても再取得しない)
// - 「まとめて許可」は許可文をクリップボードへコピーし、成功時に「コピーしました」を表示して既読化する
//   (コピー失敗時はエラーを表示し既読にしない)
// - 未読 (ev:"permit_state" の unread) は閉じた錠 🔐 + --danger の帯/枠、既読 (許可済み含む) は
//   開いた錠 🔓 + 通常色に戻り、既読化してもバブル自体は消さない
// - 許可文には展開・読込成否を問わず全添付パスを含める
// - 外枠は他バブルと共通部品 (.tl-bubble / -body / -footer / -time) を使う
// - 結果行が後から live 到着した時点でバブル化する
// - 本文最終行は右端に「まとめて許可」、その左に「既読」(コピーも入力欄展開もせず既読化、既読時は無効)。
//   エラー理由はボタン左側に表示する
// - 各コマンド (複数行含む) 下部の「! で実行」は押下後 ev:"bash_command_ended" まで「実行中…」、
//   完了後は「実行済み」を維持する (却下時は戻して注記表示。再描画を跨いでも状態を保持)
// - 「! で実行」の右と各 intent 下部に「やらない」(permit_dismiss) があり、設定済み項目は無効化される。
//   実行中・実行済みコマンド (自タブまたは daemon の marks.run) には出さず、実行済みコマンドは
//   初期表示から「実行済み」にする
// daemon モックとして store へ ev:"permit_state" 同等の action を流し、permit_read で既読更新、
// permit_attachment_read でパスごとの固定応答を返す。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import {
  type JsonObject,
  type PermitGrantedItem,
  type PermitItemKind,
  type PermitAttachment,
  type PermitCall,
  type ReplyOf,
  type UnreadPermit,
} from "@ccmsg/protocol";
import { OpenComposerContext } from "../src/client/components/SessionInputComposer.tsx";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import type { AgentRef } from "../src/client/locator.ts";
import {
  permitBangKey,
  permitGrantText,
  permitItemKey,
} from "../src/client/permit-request-view.ts";
import { useStoreState } from "../src/client/useStore.ts";
import type { Store } from "../src/client/useStore.ts";
import type { WsHandle } from "../src/client/ws.ts";
import { defined, instanceOf, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { permitRows } from "./permit-rows.ts";
import {
  FakeTranscriptWs,
  Mounted,
  openFoldedItems,
  page,
  SID,
  timelineStore,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  restores = [stubGlobal("navigation", { navigate() {} })];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

function TimelineOf({ agent }: { agent?: AgentRef }) {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent: agent ?? null,
    active: true,
    visible: true,
  });
}

const ID = "toolu_p1";

/** Every intent and command of ASKED picked (✅), as pickAll leaves them. */
const ALL_PICKED = { intents: [0], commands: [0, 1] };
/** What permit_grant is sent once every item of ASKED is picked. */
const ALL_GRANTED: readonly PermitGrantedItem[] = [
  { kind: "intents", index: 0 },
  { kind: "commands", index: 0 },
  { kind: "commands", index: 1 },
];

const ASKED: PermitCall = {
  blocked: "`aws s3api put-bucket-policy` が止められた",
  attachments: ["/w/policy.json", "/w/gone.sh", "/w/offline.txt"],
  intents: ["`/w/a.ts` の編集"],
  commands: [
    {
      command: "aws s3api put-bucket-policy --bucket b --policy file://policy.json",
      description: "公開読み取りの policy を当てる",
    },
    { command: "ls" },
  ],
  project_permissions: [],
};

/** The call's input as the model wrote it: `ASKED` with `fields` over it. */
function inputOf(fields: Partial<PermitCall> = {}): JsonObject {
  const call = { ...ASKED, ...fields };
  return {
    blocked: call.blocked,
    attachments: [...call.attachments],
    intents: [...call.intents],
    commands: call.commands.map((c): JsonObject => ({ ...c })),
  };
}

/** What the fake daemon answers for each attachment: its content, why it
 * cannot be read, or (for /w/offline.txt) a refusal. */
const OPENED: Readonly<Record<string, PermitAttachment>> = {
  "/w/policy.json": {
    path: "/w/policy.json",
    read: true,
    content: '{"Statement":[]}\n',
    bytes: 17,
    truncated: false,
  },
  "/w/gone.sh": { path: "/w/gone.sh", read: false, reason: "missing" },
};

function unread(id: string): UnreadPermit {
  return { session_id: SID, tool_use_id: id, ts: "2026-10-25T00:00:01.000Z" };
}

async function openWith(
  rows: readonly string[],
  options: {
    /** The requests not acted on (ev:"permit_state"); `ID` unless told. */
    unread?: readonly UnreadPermit[];
    /** The requests granted (ev:"permit_state"); none unless told. */
    granted?: readonly string[];
    agent?: AgentRef;
    /** What the daemon answers a user_prompt (「! で実行」) with. */
    userPrompt?: WsHandle["userPrompt"];
    /** What the daemon answers a permit_read with, in place of marking the
     * ids read. */
    permitRead?: WsHandle["permitRead"];
    /** A store a Timeline was mounted on before (its state already in it),
     * to mount it again. */
    store?: Store;
  } = {},
): Promise<{
  root: HTMLElement;
  store: Store;
  /** Each permit_read: its ids. */
  reads: Array<readonly string[]>;
  /** Each permit_grant: the request's id and the items it copied. */
  grants: Array<[string, readonly PermitGrantedItem[]]>;
  opens: string[];
  /** How many times the bubble asked the session's composer to open. */
  composerOpens: () => number;
  /** Each permit_dismiss: the request's id, the item's kind and place, and
   * whether it was dismissed or taken back. */
  dismissals: Array<[string, PermitItemKind, number, boolean]>;
}> {
  const { agent, userPrompt } = options;
  const held = options.store;
  const store = held ?? timelineStore(agent !== undefined ? { agent } : {});
  if (held === undefined) {
    store.dispatch({
      type: "permit-state/loaded",
      unread: [...(options.unread ?? [unread(ID)])],
      granted: [...(options.granted ?? [])],
      marks: [],
      rules: [],
    });
  }
  const ws = new FakeTranscriptWs(store);
  const reads: Array<readonly string[]> = [];
  const grants: Array<[string, readonly PermitGrantedItem[]]> = [];
  const opens: string[] = [];
  const dismissals: Array<[string, PermitItemKind, number, boolean]> = [];
  const handle = {
    ...ws.handle,
    permitRead: (ids: readonly string[]) => {
      reads.push(ids);
      const state = store.getState();
      store.dispatch({
        type: "permit-state/loaded",
        unread: state.permitUnread.filter((p) => !ids.includes(p.tool_use_id)),
        granted: state.permitGranted,
        marks: state.permitMarks,
        rules: state.permitRuleSets,
      });
      return Promise.resolve({ ok: true as const, ids: [...ids] });
    },
    permitGrant: (_sid: string, id: string, items: readonly PermitGrantedItem[]) => {
      grants.push([id, items]);
      const state = store.getState();
      store.dispatch({
        type: "permit-state/loaded",
        unread: state.permitUnread.filter((p) => p.tool_use_id !== id),
        granted: state.permitGranted.includes(id)
          ? state.permitGranted
          : [...state.permitGranted, id],
        marks: [
          ...state.permitMarks,
          ...items.map((item) => ({
            tool_use_id: id,
            ...item,
            mark: "run" as const,
            at: "2026-11-21T00:00:00.000Z",
          })),
        ],
        rules: state.permitRuleSets,
      });
      return Promise.resolve({ ok: true as const });
    },
    permitAttachmentRead: (
      sid: string,
      id: string,
      path: string,
    ): Promise<ReplyOf<"permit_attachment_read">> => {
      opens.push(`${sid} ${id} ${path}`);
      const attachment = OPENED[path];
      return Promise.resolve(
        attachment !== undefined
          ? { ok: true, attachment }
          : { ok: false, error: { code: "invalid_args", msg: `no permit request with id ${id}` } },
      );
    },
    permitDismiss: (
      _sid: string,
      id: string,
      kind: PermitItemKind,
      index: number,
      dismissed: boolean,
    ) => {
      dismissals.push([id, kind, index, dismissed]);
      const state = store.getState();
      const others = state.permitMarks.filter(
        (m) => !(m.tool_use_id === id && m.kind === kind && m.index === index),
      );
      store.dispatch({
        type: "permit-state/loaded",
        unread: state.permitUnread,
        granted: state.permitGranted,
        marks: dismissed
          ? [
              ...others,
              { tool_use_id: id, kind, index, mark: "dismiss", at: "2026-11-21T00:00:00.000Z" },
            ]
          : others,
        rules: state.permitRuleSets,
      });
      return Promise.resolve({ ok: true as const });
    },
    ...(userPrompt !== undefined ? { userPrompt } : {}),
    ...(options.permitRead !== undefined ? { permitRead: options.permitRead } : {}),
  };
  let composerOpens = 0;
  const openComposer = (): void => {
    composerOpens++;
  };
  const root = await mounted.mount(
    store,
    handle,
    h(
      OpenComposerContext.Provider,
      { value: openComposer },
      h(TimelineOf, agent !== undefined ? { agent } : {}),
    ),
  );
  // A store mounted before holds the window: the Timeline reads nothing.
  if (ws.reads.length > 0) await ws.lastRead().answer(page(rows));
  return { root, store, reads, grants, opens, composerOpens: () => composerOpens, dismissals };
}

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  restores.push(stubProperty(navigator, "clipboard", { value: { writeText }, configurable: true }));
}

function bubbles(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".tl-bubble-permit")];
}

function foldsOf(root: HTMLElement): HTMLDetailsElement[] {
  return [...root.querySelectorAll<HTMLDetailsElement>("details.permit-attachment")];
}

/** Open or close a fold as the person does, and let its read settle. */
async function toggle(fold: HTMLDetailsElement | undefined, open: boolean): Promise<void> {
  const details = defined(fold, "fold");
  await act(async () => {
    // happy-dom fires `toggle` itself when `open` changes, after the change
    // as browsers do: wait for that event, then for the reply.
    const toggled = new Promise((resolve) =>
      details.addEventListener("toggle", resolve, { once: true }),
    );
    details.open = open;
    await toggled;
    await Promise.resolve();
  });
}

async function press(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}

/** The ✔️ / ✖️ of the item of `kind` at `index` in `bubble`. */
function toggleOf(
  bubble: HTMLElement,
  kind: PermitItemKind,
  index: number,
  which: "pick" | "dismiss",
): HTMLButtonElement {
  return instanceOf(
    bubble.querySelector(
      `[data-permit-kind="${kind}"][data-permit-index="${String(index)}"] button.permit-toggle-${which}`,
    ),
    HTMLButtonElement,
    `${kind} ${String(index)} ${which}`,
  );
}

/** Pick (✔️) every intent and command of `bubble`, as the person does before
 * まとめて許可 copies them all. */
async function pickAll(bubble: HTMLElement): Promise<void> {
  for (const button of bubble.querySelectorAll<HTMLButtonElement>("button.permit-toggle-pick")) {
    if (button.getAttribute("aria-pressed") !== "true") await press(button);
  }
}

function grantButton(bubble: HTMLElement): HTMLButtonElement {
  return instanceOf(bubble.querySelector("button.permit-grant"), HTMLButtonElement, "grant");
}

/** What the last row says: the まとめて許可 label shown (the one not
 * aria-hidden), and 既読's words and whether it is disabled. */
function actionsOf(bubble: HTMLElement): { grant: string; read: [string, boolean] } {
  const shown = [...grantButton(bubble).querySelectorAll("span")].filter(
    (span) => span.getAttribute("aria-hidden") !== "true",
  );
  const read = instanceOf(bubble.querySelector("button.permit-read"), HTMLButtonElement, "既読");
  return {
    grant: shown.map((span) => span.textContent).join("|"),
    read: [read.textContent ?? "", read.disabled],
  };
}

describe("permission request bubbles", () => {
  test("show the session's request: what was stopped, the files, and what to permit", async () => {
    const { root } = await openWith(permitRows(1, ID, inputOf()));
    const [bubble, ...others] = bubbles(root);
    expect(others.length).toBe(0);
    const shown = defined(bubble, "the session's bubble");
    // The same frame as the Timeline's other bubbles: the body, then the
    // footer row with the time alone (the jsonl toggle is the item's, at its
    // top right corner, DR-0049 §8). The button is the body's last row.
    expect(shown.classList.contains("tl-bubble")).toBe(true);
    expect(shown.classList.contains("tl-bubble-left")).toBe(true);
    expect([...shown.children].map((el) => el.className)).toEqual([
      "tl-bubble-body",
      "tl-bubble-footer",
    ]);
    expect(shown.querySelector(".tl-bubble-body > .tl-bubble-from")?.textContent).toBe(
      "🔐許可依頼",
    );
    expect(
      [...defined(shown.querySelector(".tl-bubble-footer"), "footer").children].map(
        (el) => el.className,
      ),
    ).toEqual(["tl-bubble-time"]);
    // DR-0040 §7: the body's last row ends with まとめて許可 (at its right end,
    // by the row's flex-end), with 既読 just left of it. Moving to the
    // request in the Timeline is a click on the bubble under a filter
    // (DR-0058 §6), with no button of its own in the row.
    const lastRow = defined(shown.querySelector(".tl-bubble-body > :last-child"), "last row");
    expect(lastRow.className).toBe("permit-grant-row");
    expect([...lastRow.children].map((el) => el.className)).toEqual([
      "permit-read",
      "permit-grant",
    ]);
    expect(lastRow.querySelector("button.permit-read")?.textContent).toBe("既読");
    expect([...shown.querySelectorAll(".permit-heading")].map((el) => el.textContent)).toEqual([
      "止められた行動",
      "添付",
      "許可してほしいこと",
    ]);
    expect(shown.querySelector(".permit-section .md")?.textContent).toContain(
      "aws s3api put-bucket-policy が止められた",
    );
    // Each file is a closed fold showing its path alone, nothing read yet.
    const folds = [...shown.querySelectorAll("details.permit-attachment")];
    expect(
      folds.map((d) => [d.querySelector("summary")?.textContent, d.hasAttribute("open")]),
    ).toEqual([
      ["/w/policy.json", false],
      ["/w/gone.sh", false],
      ["/w/offline.txt", false],
    ]);
    expect(shown.querySelector(".permit-attachment pre")).toBeNull();
    const asks = [...shown.querySelectorAll(".permit-asks > li > .permit-item-body")].map(
      (body) => body.textContent,
    );
    expect(asks).toEqual([
      "/w/a.ts の編集\n",
      "以下コマンドの実行（公開読み取りの policy を当てる）aws s3api put-bucket-policy --bucket b --policy file://policy.json",
      "以下コマンドの実行ls",
    ]);
  });

  // 複数項目を持つセクション (添付・許可対象・settings 修正許可) は視認性のため
  // 項目ごとに ul > li で描画する。
  test("draw each list as ul > li, one item each", async () => {
    const { root } = await openWith(
      permitRows(1, ID, {
        ...inputOf(),
        project_permissions: [{ add: "Bash(ls)" }, { remove: "Bash(ls -la)" }],
      }),
    );
    const bubble = defined(bubbles(root)[0], "bubble");
    const listOf = (heading: string): string[] => {
      const section = [...bubble.querySelectorAll(".permit-section")].find(
        (el) => el.querySelector(".permit-heading")?.textContent === heading,
      );
      const lists = [...(section?.querySelectorAll("ul") ?? [])];
      expect(lists.length).toBe(1);
      return [...(lists[0]?.children ?? [])].map(
        (li) =>
          `${li.tagName}:${li.querySelector("summary, .permit-item-body, pre")?.textContent ?? ""}`,
      );
    };
    expect(listOf("添付")).toEqual(["LI:/w/policy.json", "LI:/w/gone.sh", "LI:/w/offline.txt"]);
    expect(listOf("許可してほしいこと")).toEqual([
      "LI:/w/a.ts の編集\n",
      "LI:以下コマンドの実行（公開読み取りの policy を当てる）aws s3api put-bucket-policy --bucket b --policy file://policy.json",
      "LI:以下コマンドの実行ls",
    ]);
    expect(listOf(".claude/settings.local.json の修正許可")).toEqual([
      "LI:+Bash(ls)",
      "LI:-Bash(ls -la)",
    ]);
  });

  // intents と commands は初期状態で全選択 (✅) とし、そのまま「まとめて許可」で全件コピーできる
  // (✅ を外した項目は許可文から除外される)。
  test("every intent and command starts picked, and one taken off is left out", async () => {
    const written: string[] = [];
    stubClipboard(async (text) => {
      written.push(text);
    });
    const { root } = await openWith(permitRows(1, ID, inputOf()));
    const bubble = defined(bubbles(root)[0], "bubble");
    const picks = [...bubble.querySelectorAll("button.permit-toggle-pick")];
    expect(picks.map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "true",
      "true",
      "true",
    ]);
    await press(grantButton(bubble));
    await press(toggleOf(bubble, "commands", 0, "pick"));
    await press(grantButton(bubble));
    expect(written).toEqual([
      permitGrantText(ASKED, ALL_PICKED),
      permitGrantText(ASKED, { intents: [0], commands: [1] }),
    ]);
  });

  // 何を保証するか: 添付は開いた時に読み、中身か読めない理由をその折り畳みに
  // 差し込む。読めた後は閉じて開き直しても読み直さない。daemon が答えなかった
  // 時はそう言い、次に開いた時に読み直す。
  test("read a file when it is opened, once it has been read", async () => {
    const { root, opens } = await openWith(permitRows(1, ID, inputOf()));
    const folds = foldsOf(root);
    await toggle(folds[0], true);
    expect(folds[0]?.querySelector("pre")?.textContent).toBe('{"Statement":[]}\n');
    await toggle(folds[0], false);
    await toggle(folds[0], true);
    await toggle(folds[1], true);
    expect(folds[1]?.querySelector(".permit-attachment-status")?.textContent).toBe(
      "ファイルが無い",
    );
    expect(folds[1]?.querySelector("pre")).toBeNull();
    await toggle(folds[2], true);
    expect(folds[2]?.querySelector(".permit-attachment-status")?.textContent).toBe(
      `読めませんでした: no permit request with id ${ID}`,
    );
    await toggle(folds[2], false);
    await toggle(folds[2], true);
    expect(opens).toEqual([
      `${SID} ${ID} /w/policy.json`,
      `${SID} ${ID} /w/gone.sh`,
      `${SID} ${ID} /w/offline.txt`,
      `${SID} ${ID} /w/offline.txt`,
    ]);
  });

  // 何を保証するか: 結果が「許可依頼を出した」でない呼び出し (断られた
  // subagent の呼び出し、他の断り) と、結果がまだ無い呼び出しはバブルにならない。
  // subagent の TL の呼び出しは module が断っているので、そこにも出ない。
  test("are not shown for a refused call, nor for one not answered yet", async () => {
    const refused = "permit は subagent からは使えない。止められた操作は委譲元に報告して止まる";
    const rows = [
      ...permitRows(1, "toolu_refused", inputOf(), { result: refused }),
      ...permitRows(2, "toolu_failed", inputOf(), { result: "許可依頼を出せなかった: x" }),
      ...permitRows(3, "toolu_waiting", inputOf(), { result: null }),
    ];
    const { root } = await openWith(rows);
    expect(bubbles(root).length).toBe(0);
    await mounted.unmount();
    const inAgent = await openWith(permitRows(1, ID, inputOf(), { result: refused }), {
      agent: { agentId: "a1" },
    });
    expect(bubbles(inAgent.root).length).toBe(0);
  });

  test("leave out the 添付 section when there are none", async () => {
    const { root } = await openWith(permitRows(1, ID, inputOf({ attachments: [] })));
    const shown = defined(bubbles(root)[0], "bubble");
    expect([...shown.querySelectorAll(".permit-heading")].map((el) => el.textContent)).toEqual([
      "止められた行動",
      "許可してほしいこと",
    ]);
  });

  // 「まとめて許可」は選択済み (✅) 項目の許可文をコピーし、成功時に「コピーしました」を
  // 表示して permit_grant で許可済み (既読含む)・選択項目 run とし入力欄を開く。
  // 許可済み後は塗りなしの「許可済み」ボタン (再押下で再コピー)、既読は「既読済み」(無効) になる。
  test("まとめて許可 copies the permission, says it did, marks the request granted, and opens the composer", async () => {
    const written: string[] = [];
    stubClipboard(async (text) => {
      written.push(text);
    });
    const { root, store, reads, grants, composerOpens } = await openWith(
      permitRows(1, ID, inputOf()),
    );
    const bubble = defined(bubbles(root)[0], "bubble");
    await pickAll(bubble);
    const button = grantButton(bubble);
    expect(button.classList.contains("copied")).toBe(false);
    // Unread: the closed lock.
    expect(bubble.querySelector(".tl-bubble-from")?.textContent).toBe("🔐許可依頼");
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(written).toEqual([permitGrantText(ASKED, ALL_PICKED)]);
    expect(button.classList.contains("copied")).toBe(true);
    expect(button.querySelector(".permit-grant-copied")?.getAttribute("aria-hidden")).toBe("false");
    expect(root.querySelector(".permit-grant-error")).toBeNull();
    expect(reads).toEqual([]);
    expect(grants).toEqual([[ID, ALL_GRANTED]]);
    expect(store.getState().permitUnread).toEqual([]);
    expect(store.getState().permitGranted).toEqual([ID]);
    // Read: the open lock, in the same bubble with the same look.
    const settled = defined(bubbles(root)[0], "bubble");
    expect(settled.className).toBe(bubble.className);
    expect(settled.querySelector(".tl-bubble-from")?.textContent).toBe("🔓許可依頼");
    // Granted: the outline look, its label under 「コピーしました」 for now.
    expect(grantButton(settled).classList.contains("granted")).toBe(true);
    expect(actionsOf(settled)).toEqual({ grant: "コピーしました", read: ["既読済み", true] });
    // DR-0040 §7: the session's input box opens to paste the text into.
    expect(composerOpens()).toBe(1);
    // Granted already: it copies again (the daemon changes nothing for it).
    await press(grantButton(defined(bubbles(root)[0], "bubble")));
    expect(written).toEqual([
      permitGrantText(ASKED, ALL_PICKED),
      permitGrantText(ASKED, ALL_PICKED),
    ]);
    expect(store.getState().permitGranted).toEqual([ID]);
  });

  // 何を保証するか: 全体の「まとめて許可」と「既読」の見た目で、未操作 / 既読
  // (無視) / 許可済みの 3 つが分かれる (DR-0040 §7 の表)。daemon の状態
  // (ev:"permit_state" の unread / granted) から描くので、読み直したタブでも同じ。
  test("tell apart untouched, read (ignored), and granted at a glance", async () => {
    const { root } = await openWith(
      [
        ...permitRows(1, ID, inputOf()),
        ...permitRows(2, "toolu_r", inputOf()),
        ...permitRows(3, "toolu_g", inputOf()),
      ],
      { unread: [unread(ID)], granted: ["toolu_g"] },
    );
    // The read and the granted are folded to one line (DR-0068 §5): opened,
    // each is its bubble as it was.
    await openFoldedItems(root);
    expect(bubbles(root).map(actionsOf)).toEqual([
      { grant: "✅ まとめて許可", read: ["既読", false] },
      { grant: "✅ まとめて許可", read: ["既読済み", true] },
      { grant: "許可済み", read: ["既読済み", true] },
    ]);
    expect(bubbles(root).map((b) => grantButton(b).classList.contains("granted"))).toEqual([
      false,
      false,
      true,
    ]);
  });

  // 未読の依頼は未読バッジと同じ --danger で帯と枠を強調し、既読・許可済みは通常色にする
  // (「既読」や「まとめて許可」実行時に即座に通常色へ戻り、フィルタ表示中でも未読を識別できる)。
  test("an unread request's band and frame are red, ink again once read or granted", async () => {
    stubClipboard(async () => {});
    const style = document.createElement("style");
    // happy-dom drops a rule whose selector list spans lines; whitespace is
    // insignificant, so the sheet is fed as one line (as the filter tests do).
    const css = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    style.textContent = css.replace(/\s+/g, " ");
    document.head.append(style);
    try {
      const { root } = await openWith(
        [
          ...permitRows(1, ID, inputOf()),
          ...permitRows(2, "toolu_u2", inputOf()),
          ...permitRows(3, "toolu_r", inputOf()),
          ...permitRows(4, "toolu_g", inputOf()),
        ],
        { unread: [unread(ID), unread("toolu_u2")], granted: ["toolu_g"] },
      );
      // The read and the granted are folded to one line (DR-0068 §5): opened,
      // each is its bubble as it was.
      await openFoldedItems(root);
      // The unread colour as the sheet resolves it, not a copy of the token.
      const probe = document.createElement("span");
      probe.style.color = "var(--danger)";
      document.body.append(probe);
      const danger = getComputedStyle(probe).color;
      probe.remove();
      const colours = (bubble: HTMLElement): [string, string] => [
        getComputedStyle(defined(bubble.querySelector(".tl-bubble-from"), "band")).backgroundColor,
        getComputedStyle(defined(bubble.querySelector(".tl-bubble-body"), "body")).borderTopColor,
      ];
      const [first, second, read, granted] = bubbles(root);
      const ink = colours(defined(read, "read"));
      expect(ink[0]).not.toBe(danger);
      expect(ink[0]).toBe(ink[1]);
      expect(colours(defined(granted, "granted"))).toEqual(ink);
      expect(bubbles(root).map((b) => b.hasAttribute("data-unread"))).toEqual([
        true,
        true,
        false,
        false,
      ]);
      expect(colours(defined(first, "first"))).toEqual([danger, danger]);
      expect(colours(defined(second, "second"))).toEqual([danger, danger]);
      // 既読 turns the first back to ink there and then.
      await press(
        instanceOf(
          defined(first, "first").querySelector("button.permit-read"),
          HTMLButtonElement,
          "既読",
        ),
      );
      expect(colours(defined(bubbles(root)[0], "first"))).toEqual(ink);
      // So does copying with まとめて許可.
      await pickAll(defined(bubbles(root)[1], "second"));
      await press(grantButton(defined(bubbles(root)[1], "second")));
      expect(colours(defined(bubbles(root)[1], "second"))).toEqual(ink);
      expect(bubbles(root).some((b) => b.hasAttribute("data-unread"))).toBe(false);
    } finally {
      style.remove();
    }
  });

  // 「既読」はコピーも入力欄展開も行わずに依頼を既読化する
  // (Sessions 一覧の 🔐 件数から外す)。既読済み依頼では無効。
  test("既読 marks the request read without copying or opening the composer", async () => {
    const written: string[] = [];
    stubClipboard(async (text) => {
      written.push(text);
    });
    const { root, store, reads, grants, composerOpens } = await openWith(
      permitRows(1, ID, inputOf()),
    );
    const readButton = (): HTMLButtonElement =>
      instanceOf(
        defined(bubbles(root)[0], "bubble").querySelector("button.permit-read"),
        HTMLButtonElement,
        "既読",
      );
    expect(readButton().disabled).toBe(false);
    await press(readButton());
    expect(reads).toEqual([[ID]]);
    expect(store.getState().permitUnread).toEqual([]);
    expect(store.getState().permitGranted).toEqual([]);
    expect(written).toEqual([]);
    expect(composerOpens()).toBe(0);
    const bubble = defined(bubbles(root)[0], "bubble");
    expect(bubble.querySelector(".tl-bubble-from")?.textContent).toBe("🔓許可依頼");
    expect(actionsOf(bubble)).toEqual({ grant: "✅ まとめて許可", read: ["既読済み", true] });
    expect(readButton().disabled).toBe(true);
    // まとめて許可 stays: pressing it after 既読 makes the request granted.
    await pickAll(bubble);
    await press(grantButton(bubble));
    expect(written).toEqual([permitGrantText(ASKED, ALL_PICKED)]);
    expect(reads).toEqual([[ID]]);
    expect(grants).toEqual([[ID, ALL_GRANTED]]);
    expect(grantButton(defined(bubbles(root)[0], "bubble")).classList.contains("granted")).toBe(
      true,
    );
  });

  // 何を保証するか: 既読にできなかった理由は、写せなかった理由と同じく
  // ボタンの左 (行の先頭) に出し、ボタンの並び (既読、まとめて許可) を動かさない。
  test("a refused 既読 says why, left of the buttons", async () => {
    const { root } = await openWith(permitRows(1, ID, inputOf()), {
      permitRead: () =>
        Promise.resolve({
          ok: false,
          error: { code: "invalid_args", msg: `no permit request with id ${ID}` },
        }),
    });
    const bubble = defined(bubbles(root)[0], "bubble");
    await press(instanceOf(bubble.querySelector("button.permit-read"), HTMLButtonElement, "既読"));
    const row = defined(bubble.querySelector(".permit-grant-row"), "row");
    expect([...row.children].map((el) => el.className)).toEqual([
      "permit-grant-notes",
      "permit-read",
      "permit-grant",
    ]);
    expect(row.querySelector(".permit-grant-error")?.textContent).toBe(
      `no permit request with id ${ID}`,
    );
  });

  // 何を保証するか: 許可の文には添付を全部並べる。開いていない添付も、開いて
  // 読めなかった添付 (無い、daemon が答えなかった) も並べる。確認したかは人が
  // 判断することで、バブルは開いたかを追わない。
  test("lists every file, opened or not, read or not", async () => {
    const written: string[] = [];
    stubClipboard(async (text) => {
      written.push(text);
    });
    const { root } = await openWith(permitRows(1, ID, inputOf()));
    const folds = foldsOf(root);
    await toggle(folds[1], true);
    await toggle(folds[2], true);
    await pickAll(defined(bubbles(root)[0], "bubble"));
    await press(grantButton(defined(bubbles(root)[0], "bubble")));
    expect(written).toEqual([permitGrantText(ASKED, ALL_PICKED)]);
    expect(written[0]).toContain(
      "以下ファイルの内容を確認しました。問題無し。\n- /w/policy.json\n- /w/gone.sh\n- /w/offline.txt\n\n",
    );
  });

  test("says so when the permission could not be copied", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    const { root, grants, composerOpens } = await openWith(permitRows(1, ID, inputOf()));
    await pickAll(defined(bubbles(root)[0], "bubble"));
    const button = grantButton(defined(bubbles(root)[0], "bubble"));
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(button.classList.contains("copied")).toBe(false);
    expect(grants).toEqual([]);
    // Nothing to paste, so the input box stays as it was.
    expect(composerOpens()).toBe(0);
    expect(root.querySelector(".permit-grant-error")?.textContent).toContain(
      "コピーできませんでした",
    );
  });

  // 何を保証するか: live で届いた permit の呼び出しは、結果の行が届いた時に
  // その呼び出しの行の位置でバブルになる。既読かどうかは ev:"permit_state" に
  // 従い、バブルの錠が替わる (帯と枠の色は下の試験)。
  test("a call whose result comes later becomes a bubble then, its lock following the daemon", async () => {
    const first = permitRows(1, ID, inputOf());
    const { root, store } = await openWith(first);
    const later = permitRows(2, "toolu_p2", inputOf({ blocked: "later" }));
    const size = (lines: readonly string[]): number =>
      lines.reduce((sum, text) => sum + new TextEncoder().encode(text).length + 1, 0);
    const tail = (lines: readonly string[], start: number): void =>
      store.dispatch({
        type: "timeline/tail",
        sid: SID,
        lines: [...lines],
        start,
        end: start + size(lines),
        size: start + size(lines),
      });
    await act(() => tail([later[0] ?? ""], size(first)));
    expect(bubbles(root).length).toBe(1);
    await act(() => tail([later[1] ?? ""], size([...first, later[0] ?? ""])));
    // Not unread, the later one is folded to one line (DR-0068 §5): opened, it
    // is its bubble.
    await openFoldedItems(root);
    expect(bubbles(root).map((b) => b.querySelector(".permit-section .md")?.textContent)).toEqual([
      "aws s3api put-bucket-policy が止められた\n",
      "later\n",
    ]);
    expect(bubbles(root).map((b) => b.querySelector(".tl-bubble-from")?.textContent)).toEqual([
      "🔐許可依頼",
      "🔓許可依頼",
    ]);
    await act(() =>
      store.dispatch({
        type: "permit-state/loaded",
        unread: [unread("toolu_p2")],
        granted: [],
        marks: [],
        rules: [],
      }),
    );
    expect(bubbles(root).map((b) => b.querySelector(".tl-bubble-from")?.textContent)).toEqual([
      "🔓許可依頼",
      "🔐許可依頼",
    ]);
  });
});

// DR-0040 §11: every command, one line or several, has 「! で実行」 under its
// code block, which runs it in the asking session as the person's
// `! <command>` (user_prompt with mode bash), sent as written. It is 実行中… until the session's `<bash-input>` row for
// the command comes (ev:"bash_command_ended"), then 実行済み for good. The
// button is apart from まとめて許可: it neither copies nor marks the request
// read. Its words come from CSS, not the DOM, so they join neither the
// commands' copied text nor the Timeline's search.
describe("! で実行", () => {
  const BANG_INPUT = inputOf({
    attachments: [],
    commands: [
      { command: "ls -la", description: "一覧" },
      { command: "cat <<EOF\nx\nEOF" },
      { command: "echo a\r\necho b\r\n" },
    ],
  });
  const ONE_AND_MANY = permitRows(1, ID, BANG_INPUT);

  /** A user_prompt that records what it was asked and answers `reply`. */
  function answering(reply: ReplyOf<"user_prompt">, asked: unknown[][]): WsHandle["userPrompt"] {
    return (...args) => {
      asked.push(args);
      return Promise.resolve(reply);
    };
  }

  function bangOf(li: Element | undefined): HTMLButtonElement | null {
    return defined(li, "command").querySelector<HTMLButtonElement>("button.permit-bang");
  }

  /** The button's state as the person sees it: its words (data-run, which
   * picks the CSS content, and the aria-label naming them) and whether it
   * can be pressed. */
  function stateOf(button: HTMLButtonElement): [string | null, string | null, boolean] {
    return [button.dataset.run ?? null, button.getAttribute("aria-label"), button.disabled];
  }

  function firstBang(root: HTMLElement): HTMLButtonElement {
    return instanceOf(
      bangOf(root.querySelector(".permit-command") ?? undefined),
      HTMLButtonElement,
      "! で実行",
    );
  }

  /** The session's `<bash-input>` row for `command` reached the daemon
   * (ev:"bash_command_ended"). */
  async function ended(store: Store, command: string, sid: string = SID): Promise<void> {
    await act(() => {
      store.dispatch({ type: "bash-command/ended", sid, command });
    });
  }

  test("sits under the code block of each command, one line or several", async () => {
    const { root } = await openWith(ONE_AND_MANY);
    const commands = [...root.querySelectorAll(".permit-command")];
    expect(commands.length).toBe(3);
    for (const li of commands) {
      const button = instanceOf(bangOf(li), HTMLButtonElement, "! で実行");
      expect(button.getAttribute("aria-label")).toBe("! で実行");
      expect(button.textContent).toBe("");
      // Right under the code block: the item's action row comes after the
      // body, whose last part is the code's frame (DR-0040 §7).
      const row = defined(button.parentElement, "row");
      expect(row.className).toBe("permit-bang-row permit-item-actions");
      const body = defined(row.previousElementSibling, "the item's body");
      expect(body.className).toBe("permit-item-body");
      expect(body.lastElementChild?.className).toContain("code-copy-frame");
    }
  });

  // 何を保証するか: 複数行のコマンドも改行ごとそのまま (CRLF も末尾の改行も
  // 書き換えずに) 送る。終わりは Claude Code が書く形の行 (末尾の空白を落とし、
  // CR の改行を LF にした形) で知り、その行で「実行済み」になる。別のコマンドの
  // 行では終わらない (findings 2026-11-11-permit-bang-multiline.md)。
  test("sends a multi-line command as written and ends it on the row Claude Code writes", async () => {
    const asked: unknown[][] = [];
    const { root, store } = await openWith(ONE_AND_MANY, {
      userPrompt: answering({ ok: true, outcome: "accepted" }, asked),
    });
    const [, heredoc, crlf] = [...root.querySelectorAll(".permit-command")];
    const heredocBang = () => instanceOf(bangOf(heredoc), HTMLButtonElement, "heredoc");
    const crlfBang = () => instanceOf(bangOf(crlf), HTMLButtonElement, "crlf");
    await press(heredocBang());
    await press(crlfBang());
    expect(asked).toEqual([
      [SID, "cat <<EOF\nx\nEOF", undefined, "bash"],
      [SID, "echo a\r\necho b\r\n", undefined, "bash"],
    ]);
    expect(stateOf(heredocBang())).toEqual(["running", "実行中…", true]);
    expect(stateOf(crlfBang())).toEqual(["running", "実行中…", true]);
    await ended(store, "cat <<EOF");
    await ended(store, "echo a\necho");
    expect(stateOf(heredocBang())).toEqual(["running", "実行中…", true]);
    expect(stateOf(crlfBang())).toEqual(["running", "実行中…", true]);
    await ended(store, "cat <<EOF\nx\nEOF");
    expect(stateOf(heredocBang())).toEqual(["ended", "実行済み", false]);
    expect(stateOf(crlfBang())).toEqual(["running", "実行中…", true]);
    await ended(store, "echo a\necho b");
    expect(stateOf(crlfBang())).toEqual(["ended", "実行済み", false]);
    expect(stateOf(firstBang(root))).toEqual(["idle", "! で実行", false]);
  });

  // 「! で実行」押下で依頼先セッションへ bash mode 送信し、同セッション・同コマンドの
  // `<bash-input>` 行到着まで「実行中…」(無効)、完了後は「実行済み」(終了コード非表示) にする。
  // 「実行済み」押下時は送信せず「! で実行」へ戻し、再押下で再実行できる。
  // 「まとめて許可」とは独立しており、コピー・既読化・入力欄展開は行わない。
  test("runs the command as bash mode, 実行中… until its row comes, then 実行済み, which a press puts back", async () => {
    const asked: unknown[][] = [];
    const { root, store, reads, composerOpens } = await openWith(ONE_AND_MANY, {
      userPrompt: answering({ ok: true, outcome: "accepted" }, asked),
    });
    expect(stateOf(firstBang(root))).toEqual(["idle", "! で実行", false]);
    await press(firstBang(root));
    expect(asked).toEqual([[SID, "ls -la", undefined, "bash"]]);
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
    expect(firstBang(root).getAttribute("aria-busy")).toBe("true");
    await ended(store, "ls -la", "someone-else");
    await ended(store, "ls");
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
    await ended(store, "ls -la");
    expect(stateOf(firstBang(root))).toEqual(["ended", "実行済み", false]);
    expect(firstBang(root).getAttribute("aria-busy")).toBe("false");
    expect(root.querySelector(".session-input-notice")).toBeNull();
    // Pressing a done one puts the button back, sending nothing.
    await press(firstBang(root));
    expect(asked.length).toBe(1);
    expect(stateOf(firstBang(root))).toEqual(["idle", "! で実行", false]);
    expect(store.getState().permitBangRuns.get(permitBangKey(ID, 0))).toEqual({
      kind: "ended",
    });
    // Pressed again, it runs again.
    await press(firstBang(root));
    expect(asked).toEqual([
      [SID, "ls -la", undefined, "bash"],
      [SID, "ls -la", undefined, "bash"],
    ]);
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
    await ended(store, "ls -la");
    expect(stateOf(firstBang(root))).toEqual(["ended", "実行済み", false]);
    // Apart from まとめて許可: nothing copied, not marked read, no composer.
    expect(reads).toEqual([]);
    expect(composerOpens()).toBe(0);
  });

  // intents と commands の行頭には ✔️ / ✖️ トグルがあり、data-permit-kind / data-permit-index
  // を持つ。状態は「未選択 ✔️✖️ / 選択 ✅✖️ / やらない ✔️❌」の 3 種で初期値は ✅✖️ (✅ と ❌ は排他)。
  // ✅ はクライアント内状態のみで送信せず、❌ は permit_dismiss で同期する (❌ でも「! で実行」は押せる)。
  test("✔️ and ✖️ of each intent and command: three states, ✅ the tab's, ❌ the daemon's", async () => {
    const asked: unknown[][] = [];
    const { root, store, dismissals, reads, grants } = await openWith(
      permitRows(
        1,
        ID,
        inputOf({ attachments: [], commands: [{ command: "ls -la" }, { command: "ls" }] }),
      ),
      { userPrompt: answering({ ok: true, outcome: "accepted" }, asked) },
    );
    const bubble = defined(bubbles(root)[0], "bubble");
    /** An item's state as the person sees it: ✅ / ❌ shown, by aria-pressed. */
    const stateOf = (kind: PermitItemKind, i: number): string =>
      `${toggleOf(bubble, kind, i, "pick").getAttribute("aria-pressed") === "true" ? "✅" : "✔️"}${
        toggleOf(bubble, kind, i, "dismiss").getAttribute("aria-pressed") === "true" ? "❌" : "✖️"
      }`;
    // The body takes the item's whole width; the toggles are on the action
    // row under it: a command's right of its 「! で実行」, an intent's at the
    // row's start (DR-0040 §7).
    const rowsOf = (kind: PermitItemKind): string[][][] =>
      [...bubble.querySelectorAll(`.permit-asks > li[data-permit-kind="${kind}"]`)].map((li) => [
        [...li.children].map((el) => el.className),
        [...defined(li.querySelector(".permit-item-actions"), "actions").children].map(
          (el) => el.className,
        ),
      ]);
    expect(rowsOf("intents")).toEqual([
      [["permit-item-body", "permit-item-actions"], ["permit-toggles"]],
    ]);
    expect(rowsOf("commands")).toEqual(
      [0, 1].map(() => [
        ["permit-item-body", "permit-bang-row permit-item-actions"],
        ["permit-bang", "permit-toggles"],
      ]),
    );
    expect([stateOf("intents", 0), stateOf("commands", 0), stateOf("commands", 1)]).toEqual([
      "✅✖️",
      "✅✖️",
      "✅✖️",
    ]);

    await press(toggleOf(bubble, "commands", 1, "pick"));
    expect(stateOf("commands", 1)).toBe("✔️✖️");
    expect(store.getState().permitUnpicked.has(permitItemKey(ID, "commands", 1))).toBe(true);
    await press(toggleOf(bubble, "commands", 1, "pick"));
    expect(stateOf("commands", 1)).toBe("✅✖️");
    expect(store.getState().permitUnpicked.has(permitItemKey(ID, "commands", 1))).toBe(false);
    expect(dismissals).toEqual([]);
    // ✖️ on a picked item: ❌, and the pick goes.
    await press(toggleOf(bubble, "commands", 1, "dismiss"));
    expect(stateOf("commands", 1)).toBe("✔️❌");
    // ✔️ on a dismissed item: ✅, and the dismissal is taken back.
    await press(toggleOf(bubble, "commands", 1, "pick"));
    expect(stateOf("commands", 1)).toBe("✅✖️");
    await press(toggleOf(bubble, "intents", 0, "dismiss"));
    expect(stateOf("intents", 0)).toBe("✔️❌");
    await press(toggleOf(bubble, "intents", 0, "dismiss"));
    expect(stateOf("intents", 0)).toBe("✔️✖️");
    expect(dismissals).toEqual([
      [ID, "commands", 1, true],
      [ID, "commands", 1, false],
      [ID, "intents", 0, true],
      [ID, "intents", 0, false],
    ]);
    // ❌ の間は「! で実行」は押せず、❌ を外すと押せる。
    const bangDisabled = (): boolean | undefined =>
      bubble.querySelector<HTMLButtonElement>('[data-permit-index="0"] button.permit-bang')
        ?.disabled;
    expect(bangDisabled()).toBe(false);
    await press(toggleOf(bubble, "commands", 0, "dismiss"));
    expect(stateOf("commands", 0)).toBe("✔️❌");
    expect(bangDisabled()).toBe(true);
    await press(toggleOf(bubble, "commands", 0, "dismiss"));
    expect(stateOf("commands", 0)).toBe("✔️✖️");
    expect(bangDisabled()).toBe(false);
    expect(asked).toEqual([]);
    expect([reads, grants]).toEqual([[], []]);
  });

  // 何を保証するか: settings の項目の行は、まとめて許可の ✔️ (選ぶ) は持たず、
  // 行のボタンと、その状態を映す印 (済み / やらない) を持つ。add の項目は「適用」
  // 「削除」(DR-0040 §12)。
  test("a settings item has its own 適用 and 削除, and marks of its state", async () => {
    const { root } = await openWith(
      permitRows(1, ID, {
        ...inputOf({ attachments: [] }),
        project_permissions: [{ add: "Bash(ls)" }],
      }),
    );
    const bubble = defined(bubbles(root)[0], "bubble");
    const item = defined(
      bubble.querySelector('[data-permit-kind="project_permissions"][data-permit-index="0"]'),
      "settings item",
    );
    expect([...item.querySelectorAll("button")].map((b) => b.className)).toEqual([
      "permit-settings-apply",
      "permit-settings-delete",
      "permit-toggle permit-toggle-pick",
      "permit-toggle permit-toggle-dismiss",
    ]);
  });

  // 何を保証するか: daemon が実行済みと数えたコマンド (marks の run。別のタブや
  // 端末の ! で実行した時も) は、このタブで押していなくても「実行済み」で出る。
  // run の項目の ✖️ は押せない (run が勝つ)。
  test("a command the daemon counts as run shows 実行済み in any tab, its ✖️ not pressable", async () => {
    const { root, store } = await openWith(ONE_AND_MANY);
    const mark = (index: number, kind: "run" | "dismiss") => ({
      tool_use_id: ID,
      kind: "commands" as const,
      index,
      mark: kind,
      at: "2026-11-21T00:00:00.000Z",
    });
    await act(() =>
      store.dispatch({
        type: "permit-state/loaded",
        unread: [unread(ID)],
        granted: [],
        marks: [mark(0, "run"), mark(1, "dismiss")],
        rules: [],
      }),
    );
    expect(stateOf(firstBang(root))).toEqual(["ended", "実行済み", false]);
    const bubble = defined(bubbles(root)[0], "bubble");
    expect(
      [0, 1, 2].map((i) => {
        const toggle = toggleOf(bubble, "commands", i, "dismiss");
        return [toggle.disabled, toggle.getAttribute("aria-pressed")];
      }),
    ).toEqual([
      [true, "false"],
      [false, "true"],
      [false, "false"],
    ]);
  });

  // 何を保証するか: ✅ を付けて「まとめて許可」で許可の文を送った後も、「! で実行」は
  // 「! で実行」のまま押せて、押せば実行する (許可の文を送ったことは実行ではない。
  // プロンプトで許可しても実行できなかった時に、実行したい)。
  test("! で実行 stays pressable after まとめて許可 has been sent with ✅", async () => {
    stubClipboard(async () => {});
    const asked: unknown[][] = [];
    const { root, grants } = await openWith(ONE_AND_MANY, {
      userPrompt: answering({ ok: true, outcome: "accepted" }, asked),
    });
    const bubble = defined(bubbles(root)[0], "bubble");
    await pickAll(bubble);
    await act(async () => {
      grantButton(bubble).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(grants.length).toBe(1);
    expect(
      [...bubble.querySelectorAll<HTMLButtonElement>("button.permit-bang")].map(stateOf),
    ).toEqual([
      ["idle", "! で実行", false],
      ["idle", "! で実行", false],
      ["idle", "! で実行", false],
    ]);
    await press(firstBang(root));
    expect(asked.length).toBe(1);
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
  });

  // 何を保証するか: 依頼全体の「まとめて許可」は、✅ が 1 つも無い間は押せない。✅ の
  // intents と commands だけで許可の文を作って写し (依頼の順。✅ でない項目と
  // settings は入れない)、それらを permit_grant で run として送る。
  test("まとめて許可 copies the picked intents and commands alone, and is not pressable with none", async () => {
    const written: string[] = [];
    stubClipboard(async (text) => {
      written.push(text);
    });
    const { root, grants } = await openWith(permitRows(1, ID, inputOf()));
    const bubble = defined(bubbles(root)[0], "bubble");
    // Every item starts picked: taking the ✅ off all of them leaves nothing
    // to copy.
    expect(grantButton(bubble).disabled).toBe(false);
    await press(toggleOf(bubble, "commands", 0, "pick"));
    await press(toggleOf(bubble, "commands", 1, "pick"));
    await press(toggleOf(bubble, "intents", 0, "pick"));
    expect(grantButton(bubble).disabled).toBe(true);
    await press(toggleOf(bubble, "commands", 1, "pick"));
    await press(toggleOf(bubble, "intents", 0, "pick"));
    expect(grantButton(bubble).disabled).toBe(false);
    await press(grantButton(bubble));
    expect(written).toEqual([permitGrantText(ASKED, { intents: [0], commands: [1] })]);
    expect(written[0]).not.toContain("aws s3api");
    expect(grants).toEqual([
      [
        ID,
        [
          { kind: "intents", index: 0 },
          { kind: "commands", index: 1 },
        ],
      ],
    ]);
  });

  // 何を保証するか: 送っている間 (返事の前) も「実行中…」で、連打しても 1 度
  // しか送らない (再 render の前の 2 度目も store で止める)。
  test("sends once however fast it is pressed", async () => {
    const asked: unknown[][] = [];
    let answer: (reply: ReplyOf<"user_prompt">) => void = () => {};
    const { root } = await openWith(ONE_AND_MANY, {
      userPrompt: (...args) => {
        asked.push(args);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const button = firstBang(root);
    await act(async () => {
      button.click();
      button.click();
      await Promise.resolve();
    });
    expect(asked.length).toBe(1);
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
    await act(async () => {
      answer({ ok: true, outcome: "accepted" });
      await Promise.resolve();
    });
    // Taken, not ended: still running.
    expect(stateOf(firstBang(root))).toEqual(["running", "実行中…", true]);
  });

  // 何を保証するか: コマンドの行は、受け付けの返事より先に届くことがある
  // (短いコマンド)。その時も「実行済み」になり、後から来た返事で戻らない
  // (受け付けられなかったと言われても、同じコマンドが終わった行がある)。
  test("a row before the reply ends it, and the reply does not take it back", async () => {
    for (const reply of [
      { ok: true, outcome: "accepted" },
      { ok: true, outcome: "not_delivered", reason: "dialog" },
    ] as const) {
      let answer: (reply: ReplyOf<"user_prompt">) => void = () => {};
      const { root, store } = await openWith(ONE_AND_MANY, {
        userPrompt: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      });
      await press(firstBang(root));
      await ended(store, "ls -la");
      await act(async () => {
        answer(reply);
        await Promise.resolve();
      });
      expect(stateOf(firstBang(root))).toEqual(["ended", "実行済み", false]);
      await mounted.unmount();
    }
  });

  // 何を保証するか: 受け付けられなかった (届かなかった)・確かめられなかった時
  // は「! で実行」に戻して入力欄と同じ注記を出す。その後に同じコマンドの行が
  // 来ても実行済みにしない (押していない扱い)。もう一度押すと注記は消える。
  test("not taken, or not known to be, goes back with the input box's notice", async () => {
    for (const [reply, tone, title] of [
      [{ ok: true, outcome: "not_delivered", reason: "dialog" }, "danger", "届きませんでした"],
      [
        { ok: false, error: { code: "request_timeout", msg: "no reply" } },
        "warn",
        "届いたか確認できませんでした",
      ],
    ] as const) {
      const asked: unknown[][] = [];
      const { root, store } = await openWith(ONE_AND_MANY, {
        userPrompt: answering(reply, asked),
      });
      const li = root.querySelector(".permit-command") ?? undefined;
      await press(firstBang(root));
      expect(stateOf(firstBang(root))).toEqual(["idle", "! で実行", false]);
      const notice = defined(li?.querySelector(".session-input-notice") ?? undefined, "notice");
      expect(notice.classList.contains(`session-input-notice-${tone}`)).toBe(true);
      expect(notice.querySelector(".session-input-notice-title")?.textContent).toBe(title);
      await ended(store, "ls -la");
      expect(stateOf(firstBang(root))).toEqual(["idle", "! で実行", false]);
      await press(firstBang(root));
      expect(asked.length).toBe(2);
      await mounted.unmount();
    }
  });

  // 何を保証するか: 実行中・実行済みは、バブルが描き直されても (Timeline が
  // 作り直す、開き直す) 残る。「実行済み」を押して戻したのは表示だけなので、
  // 描き直すと「実行済み」に戻る。同じコマンドを持つ別の依頼のボタンは、その
  // 依頼で押していなければ実行済みにならない。
  test("keeps 実行中 / 実行済み when the bubble is drawn again, per request", async () => {
    const rows = [...ONE_AND_MANY, ...permitRows(9, "toolu_p9", BANG_INPUT)];
    const asked: unknown[][] = [];
    const userPrompt = answering({ ok: true, outcome: "accepted" }, asked);
    const { root, store } = await openWith(rows, { userPrompt });
    await press(firstBang(root));
    await mounted.unmount();
    const again = await openWith(rows, { store, userPrompt });
    expect(stateOf(firstBang(again.root))).toEqual(["running", "実行中…", true]);
    await ended(store, "ls -la");
    await mounted.unmount();
    const third = await openWith(rows, { store, userPrompt });
    // The other request is not unread, folded to one line (DR-0068 §5): opened,
    // it is its bubble.
    await openFoldedItems(third.root);
    const [mine, theirs] = [...third.root.querySelectorAll<HTMLElement>(".tl-bubble-permit")].map(
      (bubble) => stateOf(firstBang(bubble)),
    );
    expect(mine).toEqual(["ended", "実行済み", false]);
    expect(theirs).toEqual(["idle", "! で実行", false]);
    await press(
      firstBang(defined(third.root.querySelector<HTMLElement>(".tl-bubble-permit"), "mine")),
    );
    expect(stateOf(firstBang(third.root))).toEqual(["idle", "! で実行", false]);
    await mounted.unmount();
    const fourth = await openWith(rows, { store, userPrompt });
    expect(stateOf(firstBang(fourth.root))).toEqual(["ended", "実行済み", false]);
  });
});
