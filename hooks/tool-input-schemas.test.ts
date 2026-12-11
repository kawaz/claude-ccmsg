// The tools' input schemas as the model is shown them (DR-0039 §3, "mods の
// tool の作り方"; DR-0018 §3.7): derived from the schemas the handlers read
// the inputs with, each field its type (and an enum's values) alone, a few
// words only where a field's name does not say what it holds. It runs when
// the module is bundled, so a description of no field fails the bundle.
import { describe, expect, test } from "bun:test";
import * as v from "valibot";
import { toolInputSchemaOf, toolInputSchemas } from "./tool-input-schemas.ts";

describe("toolInputSchemaOf", () => {
  const S = v.strictObject({
    id: v.pipe(v.string(), v.regex(/^[0-9a-f]+$/), v.minLength(8)),
    on: v.optional(v.boolean()),
    level: v.optional(v.picklist(["low", "high"])),
    count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  });

  // The finer rules stay in the valibot schema the handler reads with.
  test("keeps each field's type and enum, and drops every finer rule", () => {
    expect(toolInputSchemaOf(S)).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        on: { type: "boolean" },
        level: { enum: ["low", "high"], type: "string" },
        count: { type: "integer" },
      },
      required: ["id"],
    });
  });

  test("puts a description on the fields named, and none elsewhere", () => {
    expect(toolInputSchemaOf(S, { id: "Record id" }).properties).toMatchObject({
      id: { type: "string", description: "Record id" },
      on: { type: "boolean" },
    });
    expect(toolInputSchemaOf(S, { id: "Record id" }).properties?.on).not.toHaveProperty(
      "description",
    );
  });

  test("a description of no field fails", () => {
    expect(() => toolInputSchemaOf(S, { nothing: "x" })).toThrow(
      "descriptions of no field: nothing",
    );
  });

  // The type of a list is what it holds; the list's own rules (a length, a
  // check) stay in the valibot schema, as each item's do.
  test("shows a list field with its items' type, and drops the list's rules", () => {
    const L = v.object({
      paths: v.optional(
        v.pipe(
          v.array(v.pipe(v.string(), v.minLength(1))),
          v.maxLength(3),
          v.check((list) => new Set(list).size === list.length),
        ),
      ),
      levels: v.array(v.picklist(["low", "high"])),
    });
    expect(toolInputSchemaOf(L)).toEqual({
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" } },
        levels: { type: "array", items: { enum: ["low", "high"], type: "string" } },
      },
      required: ["levels"],
    });
  });

  // An object a list holds is shown with its fields, each shaped the same
  // way, and which of them are required; its rules stay in valibot.
  test("shows the fields of an object a list holds, and which are required", () => {
    const L = v.object({
      steps: v.array(
        v.strictObject({
          run: v.pipe(v.string(), v.minLength(1)),
          note: v.optional(v.string()),
          level: v.optional(v.picklist(["low", "high"])),
        }),
      ),
    });
    expect(toolInputSchemaOf(L)).toEqual({
      type: "object",
      properties: {
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              run: { type: "string" },
              note: { type: "string" },
              level: { enum: ["low", "high"], type: "string" },
            },
            required: ["run"],
          },
        },
      },
      required: ["steps"],
    });
  });

  // A schema with no required field says nothing of it.
  test("no required field leaves required out", () => {
    expect(toolInputSchemaOf(v.object({ a: v.optional(v.string()) }))).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
    });
  });

  // 何を保証するか: object のどれか 1 つ (valibot の union) の field は、各候補の
  // field を並べた 1 つの object で見せ、全候補が要るものだけを required にする。
  // どれを組み合わせるかは handler のスキーマの細則で、model には anyOf を見せない。
  test("shows one of several objects as one object with every option's fields", () => {
    const S = v.object({
      changes: v.array(
        v.union([
          v.strictObject({ add: v.string(), why: v.string() }),
          v.strictObject({ remove: v.string(), why: v.string() }),
        ]),
      ),
    });
    expect(toolInputSchemaOf(S).properties?.changes).toEqual({
      type: "array",
      items: {
        type: "object",
        properties: {
          add: { type: "string" },
          why: { type: "string" },
          remove: { type: "string" },
        },
        required: ["why"],
      },
    });
  });

  // 何を保証するか: object でない値のどれか 1 つ (valibot の union) の field は、各候補を同じ形に
  // 削って field の中の anyOf で見せる。picklist と任意の文字列の union は、picklist を候補として
  // 見せつつ他の文字列も書けることを示す (launch の model)。細則 (最小長) は落とす。
  test("shows one of several values as each option, inside the field", () => {
    const S = v.object({
      level: v.optional(v.union([v.picklist(["low", "high"]), v.pipe(v.string(), v.minLength(1))])),
    });
    expect(toolInputSchemaOf(S).properties?.level).toEqual({
      anyOf: [{ type: "string", enum: ["low", "high"] }, { type: "string" }],
    });
  });
});

describe("toolInputSchemas", () => {
  // Claude Code drops a tool whose schema has a top-level oneOf / anyOf
  // (docs/findings/2026-10-25-launch-tool-input-schema.md), and a model
  // reading the schema has no use for its metadata.
  test("every tool's schema is one object, with no oneOf, anyOf or metadata", () => {
    for (const schema of Object.values(toolInputSchemas())) {
      expect(schema.type).toBe("object");
      for (const key of ["oneOf", "anyOf", "$schema", "$id", "title", "additionalProperties"]) {
        expect(schema).not.toHaveProperty(key);
      }
    }
  });

  // DR-0078: the ops' fields together, op required; which go with which op is
  // the handler's to read.
  test("session: the ops' fields together, op required", () => {
    const schema = toolInputSchemas().session;
    expect(Object.keys(schema.properties ?? {})).toEqual([
      "op",
      "cwd",
      "model",
      "effort",
      "name",
      "prompt",
      "session_id",
    ]);
    expect(schema.required).toEqual(["op"]);
  });

  // 何を保証するか: session の model の候補は簡易名の 5 つで、それ以外の文字列 (フルのモデル名)
  // も書ける形で見せる (kawaz 2026-12-01「値候補を schema に書くところは簡易名のみで良い」)。
  test("session: model offers the short names as its choices, and any other text", () => {
    expect(toolInputSchemas().session.properties?.model).toEqual({
      anyOf: [
        { type: "string", enum: ["mythos", "fable", "opus", "sonnet", "haiku"] },
        { type: "string" },
      ],
    });
  });
});
