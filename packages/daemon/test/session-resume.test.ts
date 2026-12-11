// The launch the tool `session`'s `resume` stands for (DR-0078 統括の判断 A, B,
// F): where the stopped session ran and the name it last had, read from its
// transcript, and a running session refused.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 名前は transcript の最後の custom-title (空は名前でない)。読みの区切りを
//     またぐ行も読む。無い・読めない時は名前なし
//   - 動いているセッションは transcript を読む前に断り、restart を案内する
//   - transcript が無い・cwd が無い時は、それぞれの理由で断る
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { line, userRow } from "../../protocol/test/transcript-rows.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { scanTranscriptTitle, sessionResumeLaunch } from "../src/session-resume.ts";

const tmp = perTestTmpDir();
const SID = "dddddddd-0000-4000-8000-000000000004";

function transcript(rows: string[]): string {
  const file = path.join(tmp("ccmsg-resume-"), `${SID}.jsonl`);
  fs.writeFileSync(file, rows.join("\n") + "\n");
  return file;
}

const title = (customTitle: string): string =>
  line({ type: "custom-title", customTitle, sessionId: SID });

describe("scanTranscriptTitle", () => {
  test("the last title that names one is the session's", async () => {
    expect(
      await scanTranscriptTitle(
        transcript([line(userRow()), title("first"), line(userRow()), title("second"), title("")]),
      ),
    ).toBe("second");
  });

  // 1 MiB ごとに読むので、その区切りをまたぐ行も 1 行として読む。
  test("a title row across the reads' boundary is read whole", async () => {
    const filler = line(
      userRow({ message: { role: "user", content: "x".repeat(1024 * 1024 - 300) } }),
    );
    expect(await scanTranscriptTitle(transcript([filler, title("across")]))).toBe("across");
  });

  test("no title, or no file, is none", async () => {
    expect(await scanTranscriptTitle(transcript([line(userRow())]))).toBeUndefined();
    expect(
      await scanTranscriptTitle(path.join(tmp("ccmsg-resume-"), "none.jsonl")),
    ).toBeUndefined();
  });
});

describe("sessionResumeLaunch", () => {
  const notRunning = async () => ({ found: false as const, msg: "no process" });

  test("a stopped session resumes where its transcript started, under its last name", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-resume-cwd-"));
    const file = transcript([line(userRow({ cwd })), title("t")]);
    expect(
      await sessionResumeLaunch(SID, "process resumed", {
        process: notRunning,
        transcript: async () => file,
      }),
    ).toEqual({
      ok: true,
      launch: { cwd, resume: SID, name: "t", prompt: "process resumed" },
    });
  });

  test("a running session is refused before its transcript is read, pointing to restart", async () => {
    let read = false;
    const refused = await sessionResumeLaunch(SID, "p", {
      process: async () => ({ found: true, record: { pid: 4242, sessionId: SID } }),
      transcript: async () => {
        read = true;
        return undefined;
      },
    });
    expect(refused).toEqual({
      ok: false,
      code: "invalid_args",
      msg: `セッション ${SID} は動いている (pid 4242)。動いているセッションを開き直すのは restart`,
    });
    expect(read).toBe(false);
  });

  test("no transcript is session_not_found, and one with no cwd not_found", async () => {
    expect(
      await sessionResumeLaunch(SID, "p", {
        process: notRunning,
        transcript: async () => undefined,
      }),
    ).toMatchObject({ ok: false, code: "session_not_found" });
    const file = transcript([title("t")]);
    expect(
      await sessionResumeLaunch(SID, "p", { process: notRunning, transcript: async () => file }),
    ).toMatchObject({ ok: false, code: "not_found" });
  });
});
