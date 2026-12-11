// The tool `session`'s input and the texts of what came of it (DR-0078): the
// fields the model is shown as one object, each op's own fields read by its
// strict schema into the call the module asks the daemon, the first prompt
// SESSION_RESUMED_PROMPT where a continue, resume or restart names none, and
// the words a result, a refusal and a late outcome are told in.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 各 op は裁定のスキーマの field だけを受け、他の field は名前を挙げて断る
//   - launch は cwd・model・prompt が必須で effort・name は任意。continue・resume・
//     restart の prompt の既定は "process resumed"
//   - 結果の文は op を除いた JSON。拒否の文は「何もしていない」と「止めたが開き直して
//     いない」(restart の起動コマンドの失敗) と「確かめられなかった」(internal) を分ける
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import {
  readSessionCall,
  SESSION_RESUMED_PROMPT,
  SessionFieldsSchema,
  sessionErrorText,
  sessionOutcomeNotice,
  sessionResultText,
  SessionToolResponseSchema,
} from "../src/session-tool.ts";

const SID = "11111111-2222-4333-8444-555555555555";

/** `input` read as the tool reads a call: the fields, then the op's own. */
function read(input: object): ReturnType<typeof readSessionCall> {
  const fields = parseWith(SessionFieldsSchema, input);
  if (!fields.ok) return fields;
  return readSessionCall(fields.value);
}

function refusal(input: object): string {
  const result = read(input);
  if (result.ok) throw new Error(`read: ${JSON.stringify(result.value)}`);
  return result.failure.summary;
}

describe("readSessionCall", () => {
  test("a launch takes cwd, model, effort, name and prompt as the launch it stands for", () => {
    expect(
      read({ op: "launch", cwd: "/w", model: "opus", effort: "high", name: "n", prompt: "p" }),
    ).toEqual({
      ok: true,
      value: {
        op: "launch",
        launch: { cwd: "/w", model: "opus", effort: "high", name: "n", prompt: "p" },
      },
    });
  });

  // kawaz 2026-12-11 (統括の判断 E): effort は省略可。起動コマンドが model ごとに決める。
  test("a launch without an effort or a name is taken as it is", () => {
    expect(read({ op: "launch", cwd: "/w", model: "claude-opus-5-5", prompt: "p" })).toEqual({
      ok: true,
      value: { op: "launch", launch: { cwd: "/w", model: "claude-opus-5-5", prompt: "p" } },
    });
  });

  test("a launch without a model or a prompt is refused on the field", () => {
    expect(refusal({ op: "launch", cwd: "/w", prompt: "p" })).toContain("model");
    expect(refusal({ op: "launch", cwd: "/w", model: "opus" })).toContain("prompt");
    expect(refusal({ op: "launch", cwd: "w", model: "opus", prompt: "p" })).toContain("絶対パス");
  });

  test("continue, resume and restart start on 'process resumed' unless the call names a prompt", () => {
    expect(SESSION_RESUMED_PROMPT).toBe("process resumed");
    expect(read({ op: "continue", cwd: "/w" })).toEqual({
      ok: true,
      value: { op: "continue", cwd: "/w", prompt: "process resumed" },
    });
    expect(read({ op: "continue", cwd: "/w", prompt: "go" })).toEqual({
      ok: true,
      value: { op: "continue", cwd: "/w", prompt: "go" },
    });
    for (const op of ["resume", "restart"] as const) {
      expect(read({ op, session_id: SID })).toEqual({
        ok: true,
        value: { op, session_id: SID, prompt: "process resumed" },
      });
      expect(read({ op, session_id: SID, prompt: "go" })).toEqual({
        ok: true,
        value: { op, session_id: SID, prompt: "go" },
      });
    }
  });

  test("a stop takes the session alone", () => {
    expect(read({ op: "stop", session_id: SID })).toEqual({
      ok: true,
      value: { op: "stop", session_id: SID },
    });
  });

  // 裁定のスキーマに無い field (今の launch の fork_session、resume の name・model・
  // effort、restart の model・effort、stop の prompt) は黙って捨てずに断る。
  test("a field the op takes none of is refused by name", () => {
    for (const [input, field] of [
      [{ op: "launch", cwd: "/w", model: "opus", prompt: "p", session_id: SID }, "session_id"],
      [{ op: "continue", cwd: "/w", model: "opus" }, "model"],
      [{ op: "resume", session_id: SID, name: "n" }, "name"],
      [{ op: "resume", session_id: SID, cwd: "/w" }, "cwd"],
      [{ op: "restart", session_id: SID, effort: "max" }, "effort"],
      [{ op: "restart", session_id: SID, model: "opus" }, "model"],
      [{ op: "stop", session_id: SID, prompt: "p" }, "prompt"],
    ] as const) {
      expect(refusal(input)).toContain(field);
    }
  });

  // 旧名 sid は tool に無い field として名指しで断る (黙って落とすと、session_id が無い
  // という別の理由に見えて正しい名前を探せない)。
  test("the former field name sid is refused as a field the tool lacks", () => {
    for (const op of ["resume", "restart", "stop"]) {
      expect(refusal({ op, sid: SID })).toBe("sid: session の tool に無い field");
    }
  });

  // 必須の field が無い時は「必要」、op が受けない field は「書けない」と、逆の意味の文にならない。
  test("a missing field and a field the op does not take are told apart", () => {
    for (const op of ["resume", "restart", "stop"]) {
      expect(refusal({ op })).toBe("session_id: この op に必要な field が無い");
    }
    expect(refusal({ op: "continue" })).toBe("cwd: この op に必要な field が無い");
    expect(refusal({ op: "stop", session_id: SID, prompt: "p" })).toBe(
      "prompt: この op には書けない field",
    );
  });

  test("an op without its target, or with a session id not a lowercase uuid, is refused", () => {
    expect(refusal({ op: "continue" })).toContain("cwd");
    expect(refusal({ op: "stop" })).toContain("session_id");
    expect(
      refusal({ op: "restart", session_id: "ABCDEF01-2222-4333-8444-555555555555" }),
    ).toContain("session_id");
    expect(refusal({ op: "kill", session_id: SID })).toContain("op");
  });

  // tool の入力には engine が同じ階層に自分の field (tool・tool_use_id・agentId) を足す。
  test("the engine's fields beside the call are left out", () => {
    expect(
      read({
        op: "stop",
        session_id: SID,
        tool: "mcp__ccmsg-v1__session",
        tool_use_id: "t",
        agentId: "a",
      }),
    ).toEqual({ ok: true, value: { op: "stop", session_id: SID } });
  });
});

describe("the texts of what came of a call", () => {
  test("a result is its fields but op, as JSON", () => {
    expect(
      sessionResultText({ op: "launch", session_id: SID, exit_code: 0, stdout: "", stderr: "" }),
    ).toBe(JSON.stringify({ session_id: SID, exit_code: 0, stdout: "", stderr: "" }));
    expect(sessionResultText({ op: "stop", terminated: true })).toBe('{"terminated":true}');
  });

  test("a refusal says nothing was done, but a restart's failed launch says it stopped", () => {
    expect(sessionErrorText("stop", { code: "not_found", msg: "m" })).toEqual({
      done: "nothing",
      text: "ccmsg の daemon が stop を断ったので、止めていない (not_found): m",
    });
    expect(sessionErrorText("launch", { code: "launch_busy", msg: "m" }).text).toContain(
      "起動していない",
    );
    expect(sessionErrorText("restart", { code: "restart_timeout", msg: "m" })).toMatchObject({
      done: "nothing",
    });
    expect(
      sessionErrorText("restart", { code: "launch_command_unavailable", msg: "m" }),
    ).toMatchObject({ done: "stopped" });
    expect(sessionErrorText("resume", { code: "internal", msg: "boom" })).toEqual({
      done: "unknown",
      text: "resume が何をしたか確かめられなかった: boom",
    });
  });

  test("a late outcome names the op and its target", () => {
    expect(
      sessionOutcomeNotice(
        { op: "restart", session_id: SID, prompt: "p" },
        {
          ok: true,
          result: {
            op: "restart",
            restarted: true,
            session_id: SID,
            exit_code: 0,
            stdout: "",
            stderr: "",
          },
        },
      ),
    ).toBe(
      `ccmsg の session の restart (session_id: ${SID}) が終わった: ${JSON.stringify({ restarted: true, session_id: SID, exit_code: 0, stdout: "", stderr: "" })}`,
    );
    expect(
      sessionOutcomeNotice(
        { op: "launch", launch: { cwd: "/w", model: "opus", prompt: "p" } },
        { ok: false, code: "internal", msg: "boom" },
      ),
    ).toBe(
      "ccmsg の session の launch (cwd: /w) が終わった: launch が何をしたか確かめられなかった: boom。`peers` で確かめる",
    );
  });

  test("a reply is one of the ops' results, or running", () => {
    expect(
      parseWith(SessionToolResponseSchema, {
        ok: true,
        outcome: "done",
        result: { op: "stop", terminated: false },
      }).ok,
    ).toBe(true);
    // A launch's fields are not a stop's result.
    expect(
      parseWith(SessionToolResponseSchema, {
        ok: true,
        outcome: "done",
        result: { op: "stop", exit_code: 0, stdout: "", stderr: "" },
      }).ok,
    ).toBe(false);
  });
});
