// A comment's attachments in the Timeline (DR-0062 §3, §7, §12, §13), mounted
// with the session's input. The input's main tab and its comment tab share
// the attaching parts (the upload, the chips, the `[FILE<N>]` put at the
// caret): what the main tab does with them is
// session-input-composer.dom.test.ts's.
// 保証内容:
//   - comment のタブの欄への貼り付け・📎 選択でファイルをアップロードし、チップ (`FILE<N>: 名前`) を
//     表示して本文のキャレット位置へ `[FILE<N>]` を挿入する
//   - 保存時の comment_add にはアップロード完了済み添付 (番号・名前・パス) を含める (アップロード中は保存不可)
//   - 書きかけの添付 (アップロード済み) は本文と一緒に対象ごとに保持され、開き直すと残っている
//   - 未送信コメントバブルは送信済みと同じく添付展開後の本文を表示し (チップ非表示)、編集時にチップの
//     × と 📎 を持つ (× で本文中の `[FILE<N>]` ごと削除し、comment_update に残存添付を送る)
//   - 送信済みコメントバブルは添付展開後の本文 (`[FILE<N>:<名前>](<パス>)`) をユーザ発話と同じ形式で
//     描画し、state dir 配下の画像はインライン表示する (transcript 未反映記録・FAB 下書き送信行も同様)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resetTabDrafts } from "../src/client/components/tab-drafts.ts";
import { h } from "preact";
import { act } from "preact/test-utils";
import {
  commentsPromptText,
  type CommentRecord,
  type PromptDraftAttachment,
  type UserComment,
} from "@ccmsg/protocol";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { line as jsonl, userContentRow } from "../../protocol/test/transcript-rows.ts";
import {
  instanceOf,
  LINK_MARKDOWN,
  MemStorage,
  stubGlobal,
  pasteHtmlThenPlain,
  stubProperty,
} from "./helpers.ts";
import { withDom } from "./dom.ts";
import {
  commentText,
  inputClose,
  inputPanel,
  inputPanelOf,
  TimelineWithInput,
} from "./timeline-comment-input.ts";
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
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  resetTabDrafts();
});

/** Where an uploaded file of the test lands (POST /attachment's answer). */
const UPLOADED = "/tmp/claude-ccmsg-501/attachment/11111111-1111-4111-8111-000000000001.png";
/** Where the daemon keeps a comment's attachment (DR-0062 P29). */
const KEPT = `/state/sessions/${SID}.att-11111111-1111-4111-8111-000000000001.png`;

/** An XHR whose upload ends at once with POST /attachment's answer for
 * UPLOADED, the file's own name. */
class DoneXhr {
  upload = {};
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  open(): void {}
  send(form: FormData): void {
    const file = form.get("file");
    const name = file instanceof File ? file.name : "";
    queueMicrotask(() => {
      this.status = 200;
      this.responseText = JSON.stringify({
        ok: true,
        uuid: "11111111-1111-4111-8111-000000000001",
        ext: ".png",
        size: 1,
        mime: "image/png",
        path: UPLOADED,
        name,
      });
      this.onload?.();
    });
  }
}

/** An XHR whose upload never ends. */
class PendingXhr {
  upload = {};
  open(): void {}
  send(): void {}
}

function comment(patch: Partial<UserComment> & Pick<UserComment, "cid">): UserComment {
  return {
    kind: "comment",
    author: "user",
    session_id: SID,
    anchor: { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z", after_uuid: uuidOf("a", 1) },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
    ...patch,
  };
}

type FakeHandle = FakeTranscriptWs["handle"];
type AddInput = Parameters<FakeHandle["commentAdd"]>[1];
interface UpdateInput {
  cid: string;
  body: string;
  attachments: PromptDraftAttachment[];
}

async function open(
  lines: readonly string[],
  records: readonly CommentRecord[] = [],
  filter: "comment" | null = null,
) {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  const store = timelineStore();
  if (filter !== null) {
    store.dispatch({
      type: "locator/changed",
      locator: { view: "timeline", sid: SID, filter },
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
  const adds: AddInput[] = [];
  const updates: UpdateInput[] = [];
  const handle: FakeHandle = {
    ...ws.handle,
    commentAdd: (sid, input) => {
      adds.push(input);
      return Promise.resolve({
        ok: true as const,
        comment: comment({ cid: "c9999", session_id: sid, body: input.body }),
      });
    },
    commentUpdate: (_sid, cid, _seen, body, attachments) => {
      updates.push({ cid, body, attachments: [...attachments] });
      return Promise.resolve({ ok: true as const, comment: comment({ cid, body }) });
    },
  };
  const root = await mounted.mount(store, handle, h(TimelineWithInput, { hasInput: true }));
  await ws.lastRead().answer(page([...lines]));
  return { root, adds, updates };
}

function itemOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    root.querySelector(`[data-timeline-uuid="${uuid}"]`),
    HTMLElement,
    `the item of ${uuid}`,
  );
}

function fileItem(file: File) {
  return {
    kind: "file",
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory: false, name: file.name }),
  };
}

/** A paste of `files` on `el`, as a browser sends one. */
async function paste(el: HTMLElement, files: File[]): Promise<void> {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  restores.push(stubProperty(event, "clipboardData", { value: { items: files.map(fileItem) } }));
  await act(async () => {
    el.dispatchEvent(event);
    // The upload's answer comes in a microtask after it is sent.
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function typeInto(el: HTMLTextAreaElement, text: string, caret = text.length): Promise<void> {
  await act(() => {
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  el.setSelectionRange(caret, caret);
}

function chipLabels(scope: Element): string[] {
  return Array.from(
    scope.querySelectorAll(".composer-attachment-label"),
    (n) => n.textContent ?? "",
  );
}

/** Opens the input's comment tab on answer 1 (its 返信): the panel and the
 * comment's text. */
async function openFormOnAnswer(root: HTMLElement) {
  const reply = instanceOf(
    itemOf(root, uuidOf("a", 1)).querySelector(".tl-comment-reply"),
    HTMLButtonElement,
    "返信",
  );
  await act(() => reply.click());
  return { float: inputPanel(root), input: commentText(root) };
}

/** Presses the chosen side of the panel's split button (it runs, unless it cannot). */
async function submit(float: HTMLElement): Promise<void> {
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

describe("attaching to a comment in the input's comment tab", () => {
  beforeEach(() => {
    restores.push(stubGlobal("XMLHttpRequest", DoneXhr));
  });

  // main のタブと同じ添付の操作: 貼り付けたファイルは upload され、チップが出て、本文の
  // caret の位置に [FILE<N>] が入る (DR-0015 §2.4)。comment のタブも 📎 のボタンを持つ。保存の
  // comment_add には upload の済んだ添付が、本文が名指す番号のまま載る (番号をセッションの
  // 続きに振り直すのは daemon)。
  test("a file pasted is uploaded, shows as a chip and a [FILE<N>] at the caret, and goes with the save", async () => {
    const { root, adds } = await open([...exchange(1)]);
    const { float, input } = await openFormOnAnswer(root);
    expect(float.querySelector(".composer-attach-btn")?.getAttribute("aria-label")).toBe(
      "ファイルを添付",
    );
    await typeInto(input, "これを見て", 2);
    await paste(input, [new File([new Uint8Array([1])], "a.png", { type: "image/png" })]);
    expect(input.value).toBe("これ[FILE1]を見て");
    expect(chipLabels(float)).toEqual(["FILE1: a.png"]);
    await submit(float);
    expect(adds).toEqual([
      {
        anchor: { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
        body: "これ[FILE1]を見て",
        attachments: [{ n: 1, name: "a.png", path: UPLOADED }],
        btw: false,
        sendNow: false,
      },
    ]);
  });

  // 📎 で選んだファイルも同じ経路で upload される。2 つ目は 1 つ目の番号の次を取る。
  test("files picked with 📎 are numbered on, each with its chip", async () => {
    const { root } = await open([...exchange(1)]);
    const { float, input } = await openFormOnAnswer(root);
    const picker = instanceOf(
      float.querySelector(".composer-attach-file"),
      HTMLInputElement,
      "the file input",
    );
    restores.push(
      stubProperty(picker, "files", {
        value: [
          new File([new Uint8Array([1])], "a.png", { type: "image/png" }),
          new File([new Uint8Array([2])], "b.txt", { type: "text/plain" }),
        ],
        configurable: true,
      }),
    );
    await act(async () => {
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // 空の欄 (行頭) に入れるので 1 つ 1 行 (kawaz 2026-12-03)
    expect(input.value).toBe("[FILE1]\n[FILE2]\n");
    expect(chipLabels(float)).toEqual(["FILE1: a.png", "FILE2: b.txt"]);
  });

  // upload の途中は保存できない: 添付の無いコメントや、[FILE<N>] がファイルを指さない
  // コメントを作らないため (main のタブの送信と同じ)。
  test("the save waits for an upload in flight", async () => {
    restores.push(stubGlobal("XMLHttpRequest", PendingXhr));
    const { root, adds } = await open([...exchange(1)]);
    const { float, input } = await openFormOnAnswer(root);
    await typeInto(input, "見て ");
    await paste(input, [new File([new Uint8Array([1])], "a.png", { type: "image/png" })]);
    const save = instanceOf(
      float.querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "the save",
    );
    expect(save.getAttribute("aria-disabled")).toBe("true");
    // Its text stays 送る (the split button's texts do not change), and 後で
    // can still be chosen.
    expect(save.textContent).toBe("送る");
    expect(save.getAttribute("aria-label")).toBe("送る (アップロード中...)");
    expect(save.title).toBe("アップロード中...");
    expect(float.querySelector(".send-split-later")?.getAttribute("aria-disabled")).toBeNull();
    await submit(float);
    expect(adds).toEqual([]);
  });

  // 書きかけは本文と添付 (upload の済んだもの) を対象ごとに保持する (DR-0062 §3): パネルを
  // 閉じて同じ吹き出しの「返信」で開き直すと、チップと本文の [FILE<N>] が残っている。
  test("what is written is kept with its uploaded files: opened on the same bubble again, the chip and its [FILE<N>] are there", async () => {
    const { root, adds } = await open([...exchange(1)]);
    const { input } = await openFormOnAnswer(root);
    await typeInto(input, "見て ");
    await paste(input, [new File([new Uint8Array([1])], "a.png", { type: "image/png" })]);
    await act(() => inputClose(root).click());
    expect(inputPanelOf(root)).toBeNull();
    const again = await openFormOnAnswer(root);
    expect(again.input.value).toBe("見て [FILE1]");
    expect(chipLabels(again.float)).toEqual(["FILE1: a.png"]);
    await submit(again.float);
    expect(adds.map((add) => [add.body, add.attachments])).toEqual([
      ["見て [FILE1]", [{ n: 1, name: "a.png", path: UPLOADED }]],
    ]);
  });
});

/** The bubble of the one unsent comment (the 💬 filter's). */
function unsentBubble(root: HTMLElement): HTMLElement {
  return instanceOf(
    root.querySelector(".tl-bubble-comment[data-unsent]"),
    HTMLElement,
    "the unsent comment",
  );
}

/** Opens the input's comment tab on the one unsent comment by its 編集: the
 * panel. */
async function editUnsent(root: HTMLElement): Promise<HTMLElement> {
  const edit = instanceOf(
    unsentBubble(root).querySelector(".tl-comment-actions button"),
    HTMLButtonElement,
    "編集",
  );
  expect(edit.textContent).toBe("編集");
  await act(() => edit.click());
  return inputPanel(root);
}

describe("an unsent comment's attachments", () => {
  beforeEach(() => {
    restores.push(stubGlobal("XMLHttpRequest", DoneXhr));
  });

  const withFile = comment({
    cid: "c0001",
    body: "[FILE3] を見て",
    attachments: [{ n: 3, name: "a.png", path: KEPT }],
  });

  // 未送信のコメントの吹き出しは、送ったものと同じく添付を置き換えた後の届く形
  // ([FILE3:a.png](<パス>) を見て) を描く: state dir の下の画像は画像で出る。直して
  // いない間はチップも × も持たない。
  test("the unsent comment's bubble shows the body as it goes, its kept file put in", async () => {
    const { root } = await open([...exchange(1)], [withFile], "comment");
    const card = unsentBubble(root);
    const body = card.querySelector(".tl-comment-body");
    expect(body?.querySelector("img.md-attachment-image")?.getAttribute("src")).toBe(
      `/attachment/${SID}.att-11111111-1111-4111-8111-000000000001.png`,
    );
    expect(body?.textContent).toBe(" を見て\n");
    expect(chipLabels(card)).toEqual([]);
    expect(card.querySelector(".composer-attachment-remove")).toBeNull();
  });

  // 「編集」で開く comment のタブでは添付を足し引きできる: 開くと添付はチップで出て、
  // チップの × は本文の [FILE<N>] ごと外し、📎・貼り付けで足した添付は入力欄の中の次の
  // 番号を取る (今ある添付と本文の [FILE<N>] の最大の次。セッションの続きの番号に振り直す
  // のは daemon)。後での comment_update には今ある添付が載り、既にある添付は daemon が
  // 置いたパスのまま (daemon はパスで見分けて番号を保つ)。
  test("編集's tab takes a chip off with its [FILE<N>], adds one, and 後で carries what is left", async () => {
    const { root, updates } = await open([...exchange(1)], [withFile], "comment");
    const card = await editUnsent(root);
    expect(chipLabels(card)).toEqual(["FILE3: a.png"]);
    expect(card.querySelector(".composer-attach-btn")).not.toBeNull();
    const input = commentText(root);
    expect(input.value).toBe("[FILE3] を見て");
    const remove = instanceOf(
      card.querySelector(".composer-attachment-remove"),
      HTMLButtonElement,
      "the chip's ×",
    );
    await act(() => remove.click());
    expect(input.value).toBe(" を見て");
    expect(chipLabels(card)).toEqual([]);
    input.setSelectionRange(0, 0);
    await paste(input, [new File([new Uint8Array([1])], "b.png", { type: "image/png" })]);
    // 行頭に入れるので [FILE1] と改行を 1 行として入れる (kawaz 2026-12-03)
    expect(input.value).toBe("[FILE1]\n を見て");
    await submit(card);
    expect(updates).toEqual([
      {
        cid: "c0001",
        body: "[FILE1]\n を見て",
        attachments: [{ n: 1, name: "b.png", path: UPLOADED }],
      },
    ]);
  });

  // 添付を変えない直しも、今ある添付をそのまま載せる (落とさない)。
  test("a change of the text alone carries the attachments held", async () => {
    const { root, updates } = await open([...exchange(1)], [withFile], "comment");
    const card = await editUnsent(root);
    const input = commentText(root);
    await typeInto(input, "[FILE3] をよく見て");
    await submit(card);
    expect(updates).toEqual([
      {
        cid: "c0001",
        body: "[FILE3] をよく見て",
        attachments: [{ n: 3, name: "a.png", path: KEPT }],
      },
    ]);
  });
});

describe("an HTML paste in a comment's text", () => {
  // コメントの本文もメッセージの本文: ファイルの無い HTML の貼り付けは markdown に
  // 直して入れる (DR-0065、入れ方と直し方は paste-html-as-markdown.dom.test.ts)。
  // 新しいコメントの欄と「編集」で開く欄は添付と同じ貼り付けの handler を持つ。
  test("in the comment tab, new and opened by 編集, it goes in as markdown; a plain one is the browser's", async () => {
    const { root } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "x" })],
      "comment",
    );
    const { input } = await openFormOnAnswer(root);
    expect(await pasteHtmlThenPlain(input)).toEqual({
      htmlTaken: true,
      value: LINK_MARKDOWN,
      plainTaken: false,
    });
    await editUnsent(root);
    const fix = commentText(root);
    expect(await pasteHtmlThenPlain(fix)).toEqual({
      htmlTaken: true,
      value: `x${LINK_MARKDOWN}`,
      plainTaken: false,
    });
  });
});

describe("a sent comment's attachments, and a FAB's draft's", () => {
  // 送ったコメントの吹き出しは、届いた形 (添付を置き換えた本文) をユーザの発言と同じ
  // markdown の描画で出す (DR-0010 §6)。コメントの添付は daemon が state dir の下 (sessions/<sid>.att-
  // <uuid><ext>) に移したもので、daemon がその名前で配るので、画像は <img>、他は添付の
  // リンクになる。transcript の行から描く時も、行が出る前に記録から描く時も同じ。
  test("its bubble shows the body as it went, its kept files as attachments, from the row and from its record", async () => {
    const KEPT_TXT = `/state/sessions/${SID}.att-11111111-1111-4111-8111-000000000002.txt`;
    const prompt = commentsPromptText([
      {
        comment: "c0001",
        on: { kind: "msg_start_with", value: "answer 1" },
        body: `[FILE1:a.png](${KEPT}) を見て`,
      },
    ]);
    const { root } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [
        comment({
          cid: "c0001",
          status: "delivered",
          body: "[FILE1] を見て",
          attachments: [{ n: 1, name: "a.png", path: KEPT }],
          sent: { at: "2030-01-01T00:00:01.000Z", after_uuid: uuidOf("a", 1) },
        }),
        comment({
          cid: "c0002",
          status: "sent",
          body: "[FILE2] も",
          attachments: [{ n: 2, name: "b.txt", path: KEPT_TXT }],
          sent: { at: "2030-01-01T00:00:02.000Z", after_uuid: uuidOf("a", 1) },
        }),
      ],
    );
    const bodies = [...root.querySelectorAll(".tl-bubble-comment .tl-comment-body")];
    // The one sent later and not in the transcript yet stands where it was
    // sent (after answer 1), before the row of the one delivered.
    expect(bodies.length).toBe(2);
    const [fromRecord, fromRow] = bodies;
    expect(fromRow?.querySelector("img.md-attachment-image")?.getAttribute("src")).toBe(
      `/attachment/${SID}.att-11111111-1111-4111-8111-000000000001.png`,
    );
    expect(fromRow?.textContent).toBe(" を見て\n");
    const link = fromRecord?.querySelector("a.md-attachment-link");
    expect(link?.getAttribute("href")).toBe(
      `/attachment/${SID}.att-11111111-1111-4111-8111-000000000002.txt`,
    );
    expect(fromRecord?.textContent).toBe("FILE2:b.txt も\n");
  });

  // FAB のキューの下書きも、送る時に添付が state dir の下のパスに置き換わる (DR-0062
  // §15)。届いた後の人の行 (普通のユーザの発言) でも、その添付は画像で出る。
  test("a FAB's draft's kept file shows as an image in the person's row it landed as", async () => {
    const { root } = await open([
      ...exchange(1),
      jsonl(userContentRow(`[FILE1:a.png](${KEPT}) あとで見て`, { uuid: uuidOf("u", 2) })),
    ]);
    const row = itemOf(root, uuidOf("u", 2));
    expect(row.querySelector("img.md-attachment-image")?.getAttribute("src")).toBe(
      `/attachment/${SID}.att-11111111-1111-4111-8111-000000000001.png`,
    );
  });
});
