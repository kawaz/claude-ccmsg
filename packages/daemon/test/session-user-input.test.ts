import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  parseWith,
  TranscriptRowLineSchema,
  type JsonObject,
  type PeerInfo,
  type TranscriptRow,
} from "@ccmsg/protocol";
import { classifyUserInputRow, isUserInputCandidate } from "../src/session-user-input.ts";
import {
  assistantContentRow,
  attachmentRow,
  imageBlock,
  line,
  queueOperationRow,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  appendPushed,
  liveSessionConn,
  sessionConn,
  userConn,
  fixtureDir,
} from "./helpers.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";
const T1 = "2026-08-31T10:00:00.000Z";
const T2 = "2026-08-31T10:05:00.000Z";
const T3 = "2026-08-31T10:09:00.000Z";

/** A prompt the human typed, shaped after a real CC 2.1.x transcript row:
 * `promptSource:"typed"` with `origin:{kind:"human"}`. */
function typedPromptRow(text: string, timestamp: string, fields: JsonObject = {}): JsonObject {
  return userContentRow(text, {
    promptSource: "typed",
    origin: { kind: "human" },
    timestamp,
    ...fields,
  });
}

function typedPromptLine(text: string, timestamp: string): string {
  return `${line(typedPromptRow(text, timestamp))}\n`;
}

/** A room message delivered through the session's `ccmsg subscribe`
 * Monitor, as the harness wrapped it: a `task-notification` with
 * `promptSource:"system"`, the event JSON inside the row's content string. */
function roomDeliveryLine(from: string, msg: string, timestamp: string): string {
  const event = JSON.stringify({ type: "msg", r: "r144", mid: 2, from, msg, ts: timestamp });
  return `${line(
    userContentRow(
      `<task-notification>\n<task-id>t1</task-id>\n<summary>Monitor event</summary>\n<event>${event}</event>\n</task-notification>`,
      { promptSource: "system", origin: { kind: "task-notification" }, timestamp },
    ),
  )}\n`;
}

/** A teammate relay — another Claude session talking, not the user. */
function teammateRelayLine(timestamp: string): string {
  return `${line(
    userContentRow(
      'Another Claude session sent a message:\n<teammate-message teammate_id="w1">done</teammate-message>',
      { promptSource: "system", origin: { kind: "peer" }, isMeta: true, timestamp },
    ),
  )}\n`;
}

function assistantLine(timestamp: string): string {
  return `${line(assistantContentRow([textBlock("ok")], { timestamp }))}\n`;
}

/** A transcript line read as its row, as the fold reads it. */
function row(text: string): TranscriptRow {
  const read = parseWith(TranscriptRowLineSchema, text);
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

/** A row built from its fields, read as the fold reads it. */
function rowOf(fields: JsonObject): TranscriptRow {
  return row(line(fields));
}

function inputAt(peers: readonly PeerInfo[], sid: string): string | undefined {
  return peers.find((p) => p.sid === sid)?.last_user_input_at;
}

describe("classifyUserInputRow", () => {
  // カウント対象は通常のプロンプトと、人から届いた ccmsg の封筒。判定は
  // wire field で行い、prefix カタログには依存しない。
  // 引数付き slash command (/clear に次タスクの本文を渡した形)
  // はユーザが書いたテキストなので数える。素の command (args 空/無し) は数えない。
  test("引数付き slash command はユーザ入力", () => {
    const command = userContentRow(
      "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args>8月の勤怠表を出力してください。</command-args>",
      { timestamp: "2026-09-01T03:02:23.224Z" },
    );
    expect(classifyUserInputRow(rowOf(command))).toBe("2026-09-01T03:02:23.224Z");
  });

  test("引数なし slash command は数えない", () => {
    for (const args of ["", "   "]) {
      const command = userContentRow(
        `<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args>${args}</command-args>`,
        { timestamp: "2026-09-01T03:02:23.224Z" },
      );
      expect(classifyUserInputRow(rowOf(command))).toBeUndefined();
    }
  });

  test("引数に markup が入っていてもユーザ入力 (webui の表示判定と同じ規則)", () => {
    const command = userContentRow(
      "<command-name>/clear</command-name>\n<command-args>直して: <div>a</div> の件</command-args>",
      { timestamp: "2026-09-01T03:02:23.224Z" },
    );
    expect(classifyUserInputRow(rowOf(command))).toBe("2026-09-01T03:02:23.224Z");
  });

  test("typed prompt counts, crediting the row's own timestamp", () => {
    expect(classifyUserInputRow(row(typedPromptLine("やって", T1)))).toBe(T1);
  });

  test("a queued prompt counts too — origin.kind is the signal, not promptSource", () => {
    const queued = rowOf(typedPromptRow("あとで", T1, { promptSource: "queued" }));
    expect(classifyUserInputRow(queued)).toBe(T1);
  });

  test("a pasted-image prompt counts: content shape is never consulted", () => {
    const pasted = rowOf(
      typedPromptRow("これ見て", T1, {
        message: { role: "user", content: [textBlock("これ見て"), imageBlock()] },
      }),
    );
    expect(classifyUserInputRow(pasted)).toBe(T1);
  });

  // room のメッセージの配送の行は、送り手が誰でも数えない (DR-0076)。
  test("a room message delivery does not count, whoever sent it", () => {
    for (const from of ["u1", "a3"]) {
      expect(classifyUserInputRow(row(roomDeliveryLine(from, "並び順", T2)))).toBeUndefined();
    }
  });

  // 直送の mid の形でない封筒 (room のメッセージの mid) は人の入力として数えない。
  test("an envelope whose mid is not a direct message's id does not count", () => {
    const envelope = `<cross-session-message from="ccmsg" from-name="user" from-mode="prompting" ccmsg-mid="r12m3" ccmsg-from="user">\n並び順\n\nReply in your normal assistant response.\n</cross-session-message>`;
    const delivery = userContentRow(`Another Claude session sent a message:\n${envelope}`, {
      isMeta: true,
      promptSource: "system",
      origin: { kind: "peer" },
      timestamp: T2,
    });
    expect(classifyUserInputRow(rowOf(delivery))).toBeUndefined();
  });

  // 移行で配送の行を人のプロンプトに書き換えた行 (typed・human) は数える。
  test("a delivery rewritten as a plain prompt counts", () => {
    const rewritten = rowOf(typedPromptRow("並び順を変えて", T2));
    expect(classifyUserInputRow(rewritten)).toBe(T2);
  });

  test("a teammate relay does not count", () => {
    expect(classifyUserInputRow(row(teammateRelayLine(T2)))).toBeUndefined();
  });

  test("an assistant row does not count", () => {
    expect(classifyUserInputRow(row(assistantLine(T2)))).toBeUndefined();
  });

  // サブエージェントの transcript に届いた spawn prompt は「親が書いた指示書」であって
  // ユーザーの発話ではない。
  test("a sidechain row does not count", () => {
    const sub = rowOf(typedPromptRow("調べて", T1, { isSidechain: true }));
    expect(classifyUserInputRow(sub)).toBeUndefined();
  });

  // origin/promptSource を持たない旧形式 (2026-01 頃まで) は答えを持たない。
  // 推測で拾うより「値なし」が正しい (= 一覧では末尾に落ちる)。
  test("a pre-origin transcript row yields nothing rather than a guess", () => {
    expect(
      classifyUserInputRow(rowOf(userContentRow("やって", { timestamp: T1 }))),
    ).toBeUndefined();
  });

  test("a row with no usable timestamp yields nothing", () => {
    const undated = rowOf(typedPromptRow("やって", ""));
    expect(classifyUserInputRow(undated)).toBeUndefined();
  });
});

// Standalone-ccmsg envelope rows, copied from a real transcript (Claude Code
// 2.1.282, 2026-09-26; path-bearing fields dropped).
const DIRECT_MID = "bfa02646e898a279fa4fea0065b06797/1";
function directEnvelope(from: string): string {
  const to = from === "user" ? "" : ` --to ${from}`;
  return `<cross-session-message from="ccmsg" from-name="${from}" from-mode="prompting" ccmsg-mid="${DIRECT_MID}" ccmsg-from="${from}">\nv2でのユーザメッセージはこんな感じで届きます。\n\nReply with: ccmsg reply ${DIRECT_MID}${to} <text>\n</cross-session-message>`;
}
function directDeliveryLine(from: string, timestamp: string): string {
  return line(
    userContentRow(
      `Another Claude session sent a message:\n${directEnvelope(from)}\n\nThis came from another Claude session — not typed by your user.`,
      {
        isMeta: true,
        promptSource: "system",
        turnOrigin: "peer",
        origin: { kind: "peer" },
        timestamp,
      },
    ),
  );
}

describe("standalone ccmsg envelopes", () => {
  test("a person's envelope is user input", () => {
    const delivery = directDeliveryLine("user", T2);
    expect(isUserInputCandidate(delivery)).toBe(true);
    expect(classifyUserInputRow(row(delivery))).toBe(T2);
  });

  test("a session's envelope is not", () => {
    const delivery = directDeliveryLine("11111111-2222-4333-8444-555555555555", T2);
    expect(classifyUserInputRow(row(delivery))).toBeUndefined();
  });

  test("the queue-operation copy is not counted", () => {
    const copy = queueOperationRow({ timestamp: T2, content: directEnvelope("user") });
    expect(classifyUserInputRow(rowOf(copy))).toBeUndefined();
  });
});

// The row shape of a standalone-ccmsg message that arrived while the session
// was mid-turn (Claude Code, 2026-09-28), reduced to the fields read here;
// the text is made up.
const QUEUED_MID = "0123456789abcdef0123456789abcdef/3";
const QUEUED_PROMPT = `<cross-session-message from="ccmsg" from-name="user" from-mode="prompting" ccmsg-mid="${QUEUED_MID}" ccmsg-from="user">\n両方 publish した。\n\nReply with: ccmsg reply ${QUEUED_MID} <text>\n</cross-session-message>`;
const queuedAttachmentRow = line(
  attachmentRow(
    {
      type: "queued_command",
      prompt: QUEUED_PROMPT,
      commandMode: "prompt",
      origin: { kind: "peer" },
      isMeta: true,
    },
    {
      timestamp: "2026-09-28T06:44:03.962Z",
      rendered: [
        {
          content: `<system-reminder>\nAnother Claude session sent a message while you were working:\n${QUEUED_PROMPT}\n\nThis came from another Claude session.\n</system-reminder>`,
        },
      ],
    },
  ),
);
const queuedEnqueueRow = line(
  queueOperationRow({ timestamp: "2026-09-28T06:44:03.962Z", content: QUEUED_PROMPT }),
);

describe("standalone ccmsg delivered mid-turn", () => {
  test("a person's queued_command attachment is user input; its enqueue copy is not", () => {
    expect(isUserInputCandidate(queuedAttachmentRow)).toBe(true);
    expect(classifyUserInputRow(row(queuedAttachmentRow))).toBe("2026-09-28T06:44:03.962Z");
    expect(classifyUserInputRow(row(queuedEnqueueRow))).toBeUndefined();
  });
});

// ツールの実行中にユーザが入力したプロンプトの行 (Claude Code 2.1.x の実物の
// 行の形から、ここで読むフィールドのみに絞った。本文は作成したもの)。
// `type:"user"` の行は記録されず、この attachment の行のみが残る (DR-0035 §5)。
function queuedHumanPromptRow(
  prompt: string | JsonObject[],
  timestamp: string,
  fields: JsonObject = {},
): JsonObject {
  return attachmentRow(
    { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" } },
    { timestamp, ...fields },
  );
}

describe("a prompt the user entered while a tool ran", () => {
  // Timeline がユーザの吹き出しとして表示する行 (queuedPersonPrompt) を、
  // 並び順でも通常のプロンプトと同じく数える。
  test("its queued_command attachment counts, crediting the row's timestamp", () => {
    const queued = line(queuedHumanPromptRow("ツールの実行中に入力した", T2));
    expect(isUserInputCandidate(queued)).toBe(true);
    expect(classifyUserInputRow(row(queued))).toBe(T2);
  });

  test("a prompt carrying an image counts too", () => {
    const queued = rowOf(queuedHumanPromptRow([textBlock("これ見て"), imageBlock()], T2));
    expect(classifyUserInputRow(queued)).toBe(T2);
  });

  // 通常のプロンプトの行と同じく、サブエージェントの行と時刻の無い行は数えない。
  test("a sidechain row or a row without a timestamp does not count", () => {
    expect(
      classifyUserInputRow(rowOf(queuedHumanPromptRow("調べて", T2, { isSidechain: true }))),
    ).toBeUndefined();
    expect(classifyUserInputRow(rowOf(queuedHumanPromptRow("調べて", "")))).toBeUndefined();
  });

  // ユーザの入力でない queued_command (タスクの完了の通知) は数えない。
  test("a queued task notification does not count", () => {
    const notification = rowOf(
      attachmentRow(
        {
          type: "queued_command",
          prompt: "<task-notification>\n<task-id>t1</task-id>\n</task-notification>",
          commandMode: "task-notification",
          origin: { kind: "task-notification" },
        },
        { timestamp: T2 },
      ),
    );
    expect(classifyUserInputRow(notification)).toBeUndefined();
  });

  test("the session's last user input is the queued prompt when it is the newest", async () => {
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-user-input-queued");
    try {
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const file = path.join(dir, `${A}.jsonl`);
      fs.writeFileSync(
        file,
        typedPromptLine("やって", T1) +
          `${line(queuedHumanPromptRow("ついでにこれも", T2))}\n` +
          assistantLine(T3),
      );
      await liveSessionConn(ctx, A, { transcript_path: file });
      expect(inputAt((await user.requestOk({ op: "peers" })).peers, A)).toBe(T2);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isUserInputCandidate", () => {
  // プレフィルタは「取りこぼさない」ことだけが要件 (通し過ぎは classify が弾く)。
  test("admits both counted kinds", () => {
    expect(isUserInputCandidate(typedPromptLine("やって", T1))).toBe(true);
    expect(isUserInputCandidate(directDeliveryLine("user", T2))).toBe(true);
  });

  test("rejects a plain assistant row", () => {
    expect(isUserInputCandidate(assistantLine(T2))).toBe(false);
  });
});

describe("last_user_input_at on peers", () => {
  test("module の run があるセッションも無いセッションも、transcript から最終ユーザ入力時刻が peers に載る", async () => {
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-user-input");
    try {
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const file = path.join(dir, `${A}.jsonl`);
      // 最後の行はアシスタント発話 = ユーザ入力より後。ソートキーは
      // 「最後のユーザ入力」であって「最後の行」ではない。
      fs.writeFileSync(file, typedPromptLine("やって", T1) + assistantLine(T2) + assistantLine(T3));
      await liveSessionConn(ctx, A, { transcript_path: file });
      expect(inputAt((await user.requestOk({ op: "peers" })).peers, A)).toBe(T1);
      // run の無いセッションは live の fold を持たないが、daemon がそのセッションを知った時に transcript を通読し、fold と同じ判定 (classifyUserInputRow) で値を埋める (DR-0053 §4)。読みは登録の後に走るので、値は push で届く。
      const unmoduled = path.join(dir, `${C}.jsonl`);
      fs.writeFileSync(unmoduled, typedPromptLine("やって", T1));
      await sessionConn(ctx, C, { transcript_path: unmoduled });
      const pushed = await user.readEventUntil("peers", (ev) => inputAt(ev.peers, C) === T1);
      expect(inputAt(pushed.ev.peers, A)).toBe(T1);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ccmsg で人から届いたメッセージもユーザ入力として時刻を進める", async () => {
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-user-input");
    try {
      const file = path.join(dir, `${A}.jsonl`);
      fs.writeFileSync(file, typedPromptLine("やって", T1));
      const session = await liveSessionConn(ctx, A, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      expect(inputAt((await user.requestOk({ op: "peers" })).peers, A)).toBe(T1);

      // push 駆動 (ポーリングではない): module が行を送った瞬間に ev:"peers" が飛ぶ。
      await appendPushed(session, file, `${directDeliveryLine("user", T2)}\n`);
      const pushed = await user.readEventUntil("peers", (event) => inputAt(event.peers, A) === T2);
      expect(inputAt(pushed.ev.peers, A)).toBe(T2);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("エージェントだけが喋り続けても時刻は動かない", async () => {
    // last_activity_at との違いの核心。走り続けているセッションが
    // 一覧の先頭に居座らないための性質。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-user-input");
    try {
      const file = path.join(dir, `${A}.jsonl`);
      fs.writeFileSync(file, typedPromptLine("やって", T1));
      const session = await liveSessionConn(ctx, A, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      expect(inputAt((await user.requestOk({ op: "peers" })).peers, A)).toBe(T1);

      // push は答える前にファイルを読むので、行は fold に入り終えている。
      await appendPushed(
        session,
        file,
        assistantLine(T2) + teammateRelayLine(T2) + roomDeliveryLine("a3", "できました", T3),
      );
      // 変化が無いことの確認なので、push を待つのではなく往復 1 回で確定させる。
      expect(inputAt((await user.requestOk({ op: "peers" })).peers, A)).toBe(T1);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transcript が読めないセッションは値を持たない (0 ではなく無し)", async () => {
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-user-input");
    try {
      const withPrompt = path.join(dir, `${A}.jsonl`);
      const empty = path.join(dir, `${B}.jsonl`);
      fs.writeFileSync(withPrompt, typedPromptLine("やって", T1));
      fs.writeFileSync(empty, assistantLine(T2));
      await liveSessionConn(ctx, A, { transcript_path: withPrompt });
      await liveSessionConn(ctx, B, { transcript_path: empty });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });

      const res = await user.requestOk({ op: "peers" });
      expect(inputAt(res.peers, A)).toBe(T1);
      expect(inputAt(res.peers, B)).toBeUndefined();
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
