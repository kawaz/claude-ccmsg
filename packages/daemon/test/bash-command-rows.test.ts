// The daemon learns that a bash mode command ended (the person's
// `! <command>`, or a request's 「! で実行」, DR-0040 §11) by the
// `<bash-input>` row the session's module pushes, and tells the tabs
// (ev:"bash_command_ended").
//
// 何を保証するか (各 test の doc comment 参照):
//   - `<bash-input>` 行 (content が文字列でも text ブロックでも) からコマンドを
//     そのまま抽出する。出力行 (`<bash-stdout>`)、通常の prompt、前後に別テキストが
//     付いた行、assistant 行はコマンドとみなさない
//   - subagent / teammate 行は対象外 (bash mode はメインスレッドのみ)
//   - push で受けた新規行のコマンドを user role の購読者に送る。キャッチアップで
//     読み込み済みの行が compaction で再 push されても送らない
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TranscriptPushRow } from "@ccmsg/protocol";
import { bashCommandsEnded, bashInputOf } from "../src/bash-command-rows.ts";
import {
  fixtureDir,
  liveSessionConn,
  stampRows,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type TestClient,
} from "./helpers.ts";

const A = "ba500000-0000-4000-8000-000000000001";

/** A person's row as the engine hands it (`e.message`): what `session.append`
 * carried for `! <command>` in 2.1.319 (findings 2026-11-06-permit-bang-run.md). */
function userRow(text: string, fields: Partial<TranscriptPushRow> = {}): TranscriptPushRow {
  return {
    uuid: crypto.randomUUID(),
    door: "command",
    message: { role: "user", content: [{ type: "text", text }] },
    ...fields,
  };
}

describe("bashInputOf", () => {
  // 何を保証するか: `<bash-input>` のみの行からコマンドをそのまま (先頭・途中の空白、
  // 引用符、未エスケープの `<` `&` も含む) 抽出する。content が文字列の行
  // (transcript 行と同形式) も扱う。
  test("reads the command of a <bash-input> row as written", () => {
    expect(bashInputOf(userRow("<bash-input>ls -la</bash-input>"))).toBe("ls -la");
    expect(bashInputOf(userRow("<bash-input>  echo   '<a&b>'</bash-input>"))).toBe(
      "  echo   '<a&b>'",
    );
    expect(
      bashInputOf({
        uuid: "u",
        door: "command",
        message: { role: "user", content: "<bash-input>false</bash-input>" },
      }),
    ).toBe("false");
  });

  // 何を保証するか: コマンド終了の根拠にするのは `<bash-input>` 行のみ。出力行、
  // 通常の prompt、前後に文字のある行、text 以外のブロック行は null。
  test("is null for any other row", () => {
    for (const text of [
      "<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>",
      "ls -la",
      "! ls -la",
      "x<bash-input>ls</bash-input>",
      "<bash-input>ls</bash-input>\n",
    ]) {
      expect(bashInputOf(userRow(text))).toBeNull();
    }
    expect(
      bashInputOf({
        uuid: "u",
        door: "response",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }],
        },
      }),
    ).toBeNull();
    expect(bashInputOf({ uuid: "u", door: "response", message: {} })).toBeNull();
  });
});

describe("bashCommandsEnded", () => {
  // 何を保証するか: メインスレッドの `<bash-input>` 行のコマンドを出現順に返し、
  // subagent / teammate 行やその他の行は除外する。
  test("the main thread's commands, in order", () => {
    expect(
      bashCommandsEnded([
        userRow("<bash-input>one</bash-input>"),
        userRow("<bash-stdout>1</bash-stdout><bash-stderr></bash-stderr>"),
        userRow("<bash-input>agent's</bash-input>", { agent_id: "a1" }),
        userRow("<bash-input>two</bash-input>"),
      ]),
    ).toEqual(["one", "two"]);
  });
});

/** The transcript line of a person's `<bash-input>` row. */
function bashInputLine(command: string): string {
  return `${JSON.stringify({
    type: "user",
    timestamp: new Date().toISOString(),
    message: { role: "user", content: `<bash-input>${command}</bash-input>` },
  })}\n`;
}

/** Write a `<bash-input>` row to the session's file and push it, as Claude
 * Code and the module do. */
async function writeAndPush(session: TestClient, file: string, command: string): Promise<void> {
  const row = stampRows(bashInputLine(command));
  fs.appendFileSync(file, row.text);
  await session.requestOk({
    op: "transcript_push",
    rows: [userRow(`<bash-input>${command}</bash-input>`, { uuid: row.uuids[0] ?? "" })],
  });
}

describe("ev:bash_command_ended", () => {
  // 何を保証するか: push で受けた新規 `<bash-input>` 行のコマンドを、対象セッションの
  // sid とともに user role の購読者へ送る。キャッチアップ (live 移行時のファイル先頭からの
  // 読み込み) で読み込み済みの行が compaction で再 push されても送らず、subagent 行も送らない。
  // 最初に届く ev が新規行のものであることで、先行 push が何も送らなかったことを検証する。
  test("tells the tabs of a pushed new row, and not of one read before", async () => {
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("bash-ended");
    try {
      const file = path.join(dir, `${A}.jsonl`);
      const old = stampRows(bashInputLine("old-command"));
      fs.writeFileSync(file, old.text);
      const session = await liveSessionConn(ctx, A, { transcript_path: file });
      const user = await userConn(ctx);
      await user.requestOk({ op: "subscribe" });
      await session.requestOk({
        op: "transcript_push",
        rows: [
          userRow("<bash-input>old-command</bash-input>", { uuid: old.uuids[0] ?? "" }),
          userRow("<bash-input>agent-command</bash-input>", { agent_id: "a1" }),
        ],
      });
      await writeAndPush(session, file, "ls -la");
      const { ev } = await user.readEventUntil("bash_command_ended");
      expect(ev).toEqual({ ev: "bash_command_ended", sid: A, command: "ls -la" });
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
