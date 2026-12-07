// The `permit` tool's input and the `permit` of `permit_request` (DR-0040
// §2, §6): `voice`, the call the speakers say, goes from the tool to the
// daemon. And a `permit` call as a reader of the transcript shows it (§4):
// the call read for what the person is shown, and its result telling whether
// a request went out.
import { describe, expect, test } from "bun:test";
import {
  ccmsgPermitCall,
  permitRequested,
  permitRequestedBy,
} from "../src/ccmsg-direct-transcript.ts";
import { parseWith } from "../src/parse.ts";
import { CCMSG_TOOLS } from "../src/peer-tools.ts";
import {
  PERMIT_ITEM_TEXT_MAX_LENGTH,
  PERMIT_REQUESTED_TEXT,
  PERMIT_VOICE_MAX_LENGTH,
  PermitInputSchema,
  PermitProjectPermissionSchema,
  PermitToolInputSchema,
  absoluteFileRuleOf,
  fileRuleWrittenForm,
} from "../src/permit-request.ts";

const VOICE = "push の許可をお願いします。";
const REQUEST_BODY = { blocked: "`git push` が止められた", commands: [{ command: "git push" }] };
const REQUEST = { ...REQUEST_BODY, voice: VOICE };

/** The reasons `value` does not read as the tool's input, by field path;
 * empty when it reads. */
function toolIssues(value: object): Record<string, string> {
  const read = parseWith(PermitToolInputSchema, value);
  if (read.ok) return {};
  return Object.fromEntries(read.failure.issues.map((issue) => [issue.path, issue.message]));
}

describe("permit voice", () => {
  // 何を保証するか: ツール入力では voice は必須で、欠落時は voice フィールドで
  // 拒否される。上限ちょうどまでは受理される。sidecar 入力 (permit_request) は
  // voice 無しも受理する (daemon はそこの voice を参照しない)。
  test("the tool requires a voice, up to the limit", () => {
    expect(Object.keys(toolIssues(REQUEST_BODY))).toEqual(["voice"]);
    expect(parseWith(PermitInputSchema, REQUEST_BODY).ok).toBe(true);
    expect(toolIssues({ ...REQUEST, voice: "push してもいいですか" })).toEqual({});
    expect(toolIssues({ ...REQUEST, voice: "あ".repeat(PERMIT_VOICE_MAX_LENGTH) })).toEqual({});
  });

  // 何を保証するか: 空・空白のみ・上限超えの voice は voice フィールドで拒否され、
  // 書き直しを促す理由が付く (固定文に黙ってフォールバックしない)。
  test("an empty, a whitespace-only and a too long voice are refused on voice", () => {
    for (const voice of ["", "  ", "あ".repeat(PERMIT_VOICE_MAX_LENGTH + 1)]) {
      const issues = toolIssues({ ...REQUEST, voice });
      expect(Object.keys(issues)).toEqual(["voice"]);
    }
    expect(toolIssues({ ...REQUEST, voice: "あ".repeat(PERMIT_VOICE_MAX_LENGTH + 1) })).toEqual({
      voice: `voice is a short call of at most ${PERMIT_VOICE_MAX_LENGTH} characters`,
    });
  });

  // 何を保証するか: voice は permit_request の permit (module がツール入力を
  // そのまま渡すもの) でも受理され、ツール入力と同じ規則で検証される。
  test("permit_request's permit takes a voice, under the same rules", () => {
    expect(parseWith(PermitInputSchema, { ...REQUEST, voice: "プッシュしてもいいですか" }).ok).toBe(
      true,
    );
    expect(parseWith(PermitInputSchema, { ...REQUEST, voice: "" }).ok).toBe(false);
    expect(
      parseWith(PermitInputSchema, { ...REQUEST, voice: "あ".repeat(PERMIT_VOICE_MAX_LENGTH + 1) })
        .ok,
    ).toBe(false);
  });
});

describe("permit item text", () => {
  const LIMIT = PERMIT_ITEM_TEXT_MAX_LENGTH;
  /** A text of `n` characters as one reads them: a family emoji (several
   * code points joined) and a letter with a combining mark are one each. */
  const textOf = (n: number): string =>
    Array.from({ length: n }, (_, i) => ["あ", "👨‍👩‍👧", "é", "a"][i % 4]).join("");

  // 何を保証するか: intents の各要素と commands の各 description は、書記素数
  // (grapheme) で上限ちょうどまで受理し、1 文字でも超えると拒否する。エラーには
  // フィールド位置 (path) と文字数・上限・短縮の案内を含める。ツール入力と
  // sidecar 入力 (permit_request) の両方で同一挙動。
  test("an intent and a description read up to the limit, and one more is refused", () => {
    expect(LIMIT).toBe(40);
    expect(textOf(LIMIT).length).toBeGreaterThan(LIMIT);
    const atLimit = {
      ...REQUEST,
      intents: ["短い", textOf(LIMIT)],
      commands: [{ command: "ls" }, { command: "git push", description: textOf(LIMIT) }],
    };
    expect(toolIssues(atLimit)).toEqual({});
    expect(parseWith(PermitInputSchema, atLimit).ok).toBe(true);
    const over = {
      ...REQUEST,
      intents: ["短い", textOf(LIMIT + 1)],
      commands: [{ command: "ls" }, { command: "git push", description: textOf(LIMIT + 2) }],
    };
    const said = (n: number): string =>
      `${String(n)} characters, over the limit of ${String(LIMIT)}; write it shorter`;
    expect(toolIssues(over)).toEqual({
      "intents.1": said(LIMIT + 1),
      "commands.1.description": said(LIMIT + 2),
    });
    const sidecar = parseWith(PermitInputSchema, over);
    expect(sidecar.ok ? [] : sidecar.failure.issues.map((issue) => issue.path)).toEqual([
      "intents.1",
      "commands.1.description",
    ]);
  });

  // 何を保証するか: 項目リストの表示文だけに上限が掛かる。コマンド全文、
  // 添付パス、project_permissions のルール、blocked には掛からない。
  test("the command, the attachments, the rules and blocked have no such limit", () => {
    const long = textOf(LIMIT * 3);
    expect(
      toolIssues({
        ...REQUEST,
        blocked: long,
        attachments: [`/w/${long}`],
        commands: [{ command: long, description: "短い" }],
        project_permissions: [{ add: `Bash(${long})` }],
      }),
    ).toEqual({});
  });
});

describe("permit project_permissions", () => {
  // 何を保証するか: 各要素は add または remove のどちらか 1 つで、書いた通りに受理される。
  // 省略時も従来どおり受理される (任意フィールド)。
  test("an entry is an add or a remove, and the field is optional", () => {
    expect(toolIssues(REQUEST)).toEqual({});
    const permissions = [{ add: "Bash(just deploy)" }, { remove: "Edit(/w/a.toml)" }];
    const read = parseWith(PermitToolInputSchema, { ...REQUEST, project_permissions: permissions });
    expect(read.ok && read.value.project_permissions).toEqual(permissions);
    expect(parseWith(PermitInputSchema, { ...REQUEST, project_permissions: permissions }).ok).toBe(
      true,
    );
  });

  // 何を保証するか: add と remove を両方持つ要素・どちらも持たない要素は
  // 当該要素の位置で拒否し、どちらか一方を指定する旨を返す (暗黙に寄せない)。
  test("an entry with both, or neither, is refused at the entry", () => {
    for (const entry of [{ add: "Bash(a)", remove: "Bash(b)" }, {}, { allow: "Bash(a)" }]) {
      expect(toolIssues({ ...REQUEST, project_permissions: [entry] })).toEqual({
        "project_permissions.0": "each project permission is { add } or { remove }, one of the two",
      });
    }
  });

  // 何を保証するか: `*` を含むルールも受理する。ワイルドカードかコマンド文字列の
  // 一部 (`find -name \*.json`) かは構文から判別できないため、判断は人がバブル上で行う。
  test("a rule with a * reads, whatever the * means", () => {
    for (const entry of [{ add: "Bash(find . -name \\*.json)" }, { remove: "Bash(git push:*)" }]) {
      expect(toolIssues({ ...REQUEST, project_permissions: [entry] })).toEqual({});
    }
    expect(
      parseWith(PermitInputSchema, { ...REQUEST, project_permissions: [{ add: "Bash(*)" }] }).ok,
    ).toBe(true);
  });

  // 何を保証するか: エージェントが書いたファイルルールは形式を問わず受理する
  // (`Write(...)` や `/` 1 つ始まりのパスも、ツール入力・sidecar 入力ともに拒否しない)。
  // マッチする形式への正規化は daemon が行い、エージェントには知らせない (DR-0040 §12)。
  test("an add of a file rule of any form reads, as the agent wrote it", () => {
    const project_permissions = [
      { add: "Write(//w/a.toml)" },
      { add: "Edit(/Users/u/a.toml)" },
      { add: "Write(/w/a)" },
      { add: "Read(/etc/hosts)" },
    ];
    const read = parseWith(PermitToolInputSchema, { ...REQUEST, project_permissions });
    expect(read.ok && read.value.project_permissions).toEqual(project_permissions);
    expect(parseWith(PermitInputSchema, { ...REQUEST, project_permissions }).ok).toBe(true);
  });

  // 何を保証するか: daemon が追加するルールの正規化 (findings
  // 2026-11-18-permission-rule-path-spelling.md): Write は Edit に (Edit は Edit/Write
  // 両方に効く)、`/` 1 つ始まりのパスは `//` に (`/` 1 つは settings 配置先からの相対扱い)。
  // `//`・`~/`・相対パス、およびファイル以外のルールはそのまま保つ。
  test("a file rule is put in a form that matches: Write as Edit, a single / as //", () => {
    expect(
      [
        "Write(//w/a.toml)",
        "Write(src/**)",
        "Edit(/Users/u/a.toml)",
        "Read(/etc/hosts)",
        "Write(/w/a)",
        "Edit(//w/a)",
        "Read(~/.config/a.toml)",
        "Edit(./x)",
        "Bash(ls /etc)",
      ].map(fileRuleWrittenForm),
    ).toEqual([
      "Edit(//w/a.toml)",
      "Edit(src/**)",
      "Edit(//Users/u/a.toml)",
      "Read(//etc/hosts)",
      "Edit(//w/a)",
      "Edit(//w/a)",
      "Read(~/.config/a.toml)",
      "Edit(./x)",
      "Bash(ls /etc)",
    ]);
  });

  // 何を保証するか: あらゆる形式の add (`//`・`~/` 絶対パス、相対パス、ファイル以外の
  // ルール、Bash 内の `~/` と `/`) と remove (マッチしない形式で書かれた古いルールを削除できるように) を受理する。
  test("an add and a remove of any form read", () => {
    for (const entry of [
      { add: "Edit(//Users/u/a.toml)" },
      { add: "Read(~/.config/a.toml)" },
      { add: "Edit(src/**)" },
      { add: "Edit(./x)" },
      { add: "Edit(~a)" },
      { add: "Bash(ls ~/x /etc)" },
      { remove: "Write(//w/a)" },
      { remove: "Edit(/Users/u/a.toml)" },
      { remove: "Edit(~/a)" },
    ]) {
      expect(toolIssues({ ...REQUEST, project_permissions: [entry] })).toEqual({});
      expect(parseWith(PermitProjectPermissionSchema, entry).ok).toBe(true);
    }
  });

  // 何を保証するか: 空・空白のみのルールと、同一ルールの重複指定 (add と remove に
  // 分けても) は拒否する (1 ルールにつきボタンは 1 つ)。
  test("an empty rule and a rule named twice are refused", () => {
    expect(toolIssues({ ...REQUEST, project_permissions: [{ add: " " }] })).not.toEqual({});
    expect(
      toolIssues({
        ...REQUEST,
        project_permissions: [{ add: "Bash(a)" }, { remove: "Bash(a)" }],
      }),
    ).toEqual({ project_permissions: "each project permission rule is named once" });
  });

  // 何を保証するか: project_permissions のみの依頼も受理する (毎回止められる操作の
  // allow 追加だけを求める依頼)。何も求めない依頼は従来どおり拒否する。
  test("project permissions alone are a request, and nothing at all is not", () => {
    const alone = { blocked: "x", voice: VOICE, project_permissions: [{ add: "Bash(a)" }] };
    expect(parseWith(PermitToolInputSchema, alone).ok).toBe(true);
    expect(parseWith(PermitInputSchema, alone).ok).toBe(true);
    expect(toolIssues({ blocked: "x", voice: VOICE, project_permissions: [] })).toEqual({
      "": "ask for at least one of intents and commands, or project_permissions",
    });
  });
});

describe("a permit call as the transcript holds it", () => {
  // 何を保証するか: permit 呼び出しは省略されたリストを空配列に補完し、voice は落とす
  // (読み上げ専用のためバブルに出さない)。他ツールや blocked 欠落の入力は null。
  test("reads the call for what the person is shown, the lists it left out empty", () => {
    expect(
      ccmsgPermitCall(CCMSG_TOOLS.permit, {
        blocked: "x",
        commands: [{ command: "git push", description: "公開する" }, { command: "ls" }],
        project_permissions: [{ add: "Bash(ls)" }, { remove: "Bash(old)" }],
        voice: "聞いて",
      }),
    ).toEqual({
      blocked: "x",
      attachments: [],
      intents: [],
      commands: [{ command: "git push", description: "公開する" }, { command: "ls" }],
      project_permissions: [{ add: "Bash(ls)" }, { remove: "Bash(old)" }],
    });
    expect(ccmsgPermitCall(CCMSG_TOOLS.say, { blocked: "x", intents: ["y"] })).toBeNull();
    expect(ccmsgPermitCall(CCMSG_TOOLS.permit, { intents: ["y"] })).toBeNull();
  });

  // 何を保証するか: 依頼が発行されたとみなすのは、結果がエラーでなく PERMIT_REQUESTED_TEXT
  // の場合のみ (文字列でも text ブロック配列でも可)。拒否文やエラー結果は対象外。
  test("a call made a request when its result says so, and only then", () => {
    expect(permitRequested(PERMIT_REQUESTED_TEXT, false)).toBe(true);
    expect(permitRequested(PERMIT_REQUESTED_TEXT, true)).toBe(false);
    expect(permitRequested("permit は subagent からは使えない。", false)).toBe(false);
    const block = (content: string | { type: "text"; text: string }[], is_error?: boolean) => ({
      type: "tool_result" as const,
      tool_use_id: "toolu_01",
      content,
      ...(is_error !== undefined ? { is_error } : {}),
    });
    expect(permitRequestedBy(block(PERMIT_REQUESTED_TEXT))).toBe(true);
    expect(permitRequestedBy(block([{ type: "text", text: PERMIT_REQUESTED_TEXT }]))).toBe(true);
    expect(permitRequestedBy(block(PERMIT_REQUESTED_TEXT, true))).toBe(false);
    expect(permitRequestedBy(block("許可依頼を出せなかった: x"))).toBe(false);
  });
});

describe("absoluteFileRuleOf", () => {
  // 何を保証するか: `//` または `~/` で始まるファイルルールだけを絶対パス指定として
  // 解釈し、`~` は渡した home に展開する。`/` 1 つ・相対・ファイル以外のルールは対象外
  // (daemon が realpath を確認する対象を絞り込むため)。
  test("names the absolute path of a // or ~/ file rule only", () => {
    expect(absoluteFileRuleOf("Edit(//w/a b/日本語.toml)", "/h")).toEqual({
      tool: "Edit",
      path: "/w/a b/日本語.toml",
    });
    expect(absoluteFileRuleOf("Read(~/.config/**)", "/h")).toEqual({
      tool: "Read",
      path: "/h/.config/**",
    });
    for (const rule of ["Edit(/w/a)", "Edit(src/a)", "Edit(~a)", "Bash(ls ~/x)", "Edit"]) {
      expect(absoluteFileRuleOf(rule, "/h")).toBeUndefined();
    }
  });
});
