// The series the tool `agy` names agy's models by (DR-0066 §3, K2): made of
// `agy models`' ids, each of its newest version.
import { describe, expect, test } from "bun:test";
import {
  AGY_OFFERED_SERIES,
  agyEffortsOf,
  agyIdParts,
  agyModelFor,
  agyModelIds,
  agyModelView,
  agyOfferedSeriesOf,
  type AgySeries,
  agySeriesOf,
} from "../src/agy-models.ts";
import type { AgyEffort } from "@ccmsg/protocol/agy";
import { AGY_MODEL_IDS } from "./agy-model-ids.ts";

/** Each series with its efforts, as the tool offers them. */
function offered(ids: readonly string[]) {
  return [...agySeriesOf(ids)].map(([name, s]) => [name, agyEffortsOf(s), s.bare ?? null]);
}

describe("agyModelIds: the ids of agy models' output", () => {
  test("the first field of each tabbed line; the line before them is not an id", () => {
    expect(
      agyModelIds(
        "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n",
      ),
    ).toEqual(["gemini-4-neon-high", "gpt-oss-120b-medium"]);
  });
});

describe("agyIdParts: series, version and effort of an id", () => {
  test("the effort is the last word when it is one of agy's; the provider and the version words are left out", () => {
    expect(agyIdParts("gemini-4-carbon-high")).toEqual({
      series: "carbon",
      version: [4],
      effort: "high",
    });
    expect(agyIdParts("gemini-3.8-flash-low")).toEqual({
      series: "flash",
      version: [3, 8],
      effort: "low",
    });
    expect(agyIdParts("claude-opus-5-5-medium")).toEqual({
      series: "opus",
      version: [5, 5],
      effort: "medium",
    });
    expect(agyIdParts("gpt-oss-120b-medium")).toEqual({
      series: "oss-120b",
      version: [],
      effort: "medium",
    });
    expect(agyIdParts("gemini-pro-orchestrator-neon")).toEqual({
      series: "pro-orchestrator-neon",
      version: [],
    });
  });

  test("an id with no word left for a series says none", () => {
    expect(agyIdParts("gemini-4")).toBeUndefined();
    expect(agyIdParts("high")).toBeUndefined();
  });
});

describe("agySeriesOf: the series of agy's list", () => {
  test("the list of 2026-11-29: every series, with the efforts it has", () => {
    expect(offered(AGY_MODEL_IDS)).toEqual([
      ["neon", ["low", "medium", "high", "xhigh"], null],
      ["carbon", ["low", "medium", "high"], null],
      ["argon", ["low", "medium", "high"], null],
      ["hydrogen", ["low", "medium", "high", "xhigh"], null],
      ["pro-orchestrator-neon", [], "gemini-pro-orchestrator-neon"],
      ["pro-orchestrator", [], "gemini-pro-orchestrator"],
      ["pro-orchestrator-argon", [], "gemini-pro-orchestrator-argon"],
      ["flash", ["low", "medium", "high"], null],
      ["opus", ["low", "medium", "high"], null],
      ["sonnet", ["low", "medium", "high"], null],
      ["oss-120b", ["medium"], null],
    ]);
  });

  test("the tool offers hydrogen, neon and carbon of them, in that order (kawaz 2026-11-29)", () => {
    const shown = (names: readonly string[] | "all") =>
      [...agyOfferedSeriesOf(AGY_MODEL_IDS, names)].map(([name, s]) => [name, agyEffortsOf(s)]);
    expect(shown(AGY_OFFERED_SERIES)).toEqual([
      ["hydrogen", ["low", "medium", "high", "xhigh"]],
      ["neon", ["low", "medium", "high", "xhigh"]],
      ["carbon", ["low", "medium", "high"]],
    ]);
    expect(shown(["neon", "nonexistent"])).toEqual([["neon", ["low", "medium", "high", "xhigh"]]]);
    expect(shown("all").map(([name]) => name)).toEqual([...agySeriesOf(AGY_MODEL_IDS).keys()]);
  });

  test("of two versions of a series, only the newer's ids, whichever comes first", () => {
    const neon = ["gemini-4-neon-low", "gemini-4-neon-xhigh", "gemini-5-neon-high"];
    for (const ids of [neon, [...neon].reverse()]) {
      const s = agySeriesOf(ids).get("neon");
      expect(s === undefined ? null : [...s.byEffort]).toEqual([["high", "gemini-5-neon-high"]]);
    }
    const opus = agySeriesOf(["claude-opus-5-5-high", "claude-opus-6-high", "claude-opus-5-6-low"]);
    expect([...(opus.get("opus")?.byEffort ?? [])]).toEqual([["high", "claude-opus-6-high"]]);
    // 3.10 is newer than 3.8: the numbers are compared, not the text.
    const flash = agySeriesOf(["gemini-3.10-flash-low", "gemini-3.8-flash-low"]);
    expect(flash.get("flash")?.byEffort.get("low")).toBe("gemini-3.10-flash-low");
    // A version that goes further than another it agrees with is newer.
    const sonnet = agySeriesOf(["claude-sonnet-5-high", "claude-sonnet-5-5-high"]);
    expect(sonnet.get("sonnet")?.byEffort.get("high")).toBe("claude-sonnet-5-5-high");
  });

  test("two providers giving one series name at one version: the first id of each effort", () => {
    const s = agySeriesOf(["gemini-4-mix-low", "claude-4-mix-low", "claude-4-mix-high"]).get("mix");
    expect([...(s?.byEffort ?? [])]).toEqual([
      ["low", "gemini-4-mix-low"],
      ["high", "claude-4-mix-high"],
    ]);
  });
});

describe("agyModelFor: the id a series and an effort go to agy as", () => {
  const series = agySeriesOf(AGY_MODEL_IDS);

  test("the series' id at the effort", () => {
    expect(agyModelFor(series, "carbon", "high")).toEqual({ ok: true, id: "gemini-4-carbon-high" });
    expect(agyModelFor(series, "neon", "xhigh")).toEqual({ ok: true, id: "gemini-4-neon-xhigh" });
  });

  test("without an effort: medium, the one effort, or the id without one", () => {
    expect(agyModelFor(series, "opus", undefined)).toEqual({
      ok: true,
      id: "claude-opus-5-5-medium",
    });
    expect(agyModelFor(agySeriesOf(["gemini-4-carbon-high"]), "carbon", undefined)).toEqual({
      ok: true,
      id: "gemini-4-carbon-high",
    });
    expect(agyModelFor(series, "pro-orchestrator", undefined)).toEqual({
      ok: true,
      id: "gemini-pro-orchestrator",
    });
  });

  test("an effort the series has not goes as its nearest, the one below first (kawaz 2026-11-29)", () => {
    const id = (s: ReadonlyMap<string, AgySeries>, model: string, effort?: AgyEffort) => {
      const found = agyModelFor(s, model, effort);
      return found.ok ? found.id : found.msg;
    };
    expect(id(series, "carbon", "xhigh")).toBe("gemini-4-carbon-high");
    expect(id(series, "carbon", "max")).toBe("gemini-4-carbon-high");
    expect(id(series, "neon", "max")).toBe("gemini-4-neon-xhigh");
    const gap = agySeriesOf(["gemini-4-neon-low", "gemini-4-neon-high"]);
    expect(id(gap, "neon", "medium")).toBe("gemini-4-neon-low");
    expect(id(gap, "neon")).toBe("gemini-4-neon-low");
    const high = agySeriesOf(["gemini-4-neon-high", "gemini-4-neon-xhigh"]);
    expect(id(high, "neon", "low")).toBe("gemini-4-neon-high");
    expect(id(series, "pro-orchestrator", "high")).toBe("gemini-pro-orchestrator");
  });

  test("a series not in the list is refused, naming the ones it has", () => {
    expect(agyModelFor(agySeriesOf(["gemini-4-carbon-high"]), "neon", "low")).toEqual({
      ok: false,
      msg: "model neon は agy の一覧に無い。carbon のどれかにする",
    });
  });
});

describe("agyModelView: a recorded id as status says it", () => {
  test("the series and the effort of the id, or the effort recorded beside it", () => {
    expect(agyModelView("gemini-4-carbon-high", undefined)).toEqual({
      model: "carbon",
      effort: "high",
    });
    expect(agyModelView("gemini-3.8-flash", "low")).toEqual({ model: "flash", effort: "low" });
    expect(agyModelView("gemini-pro-orchestrator", undefined)).toEqual({
      model: "pro-orchestrator",
    });
    expect(agyModelView("m", undefined)).toEqual({ model: "m" });
  });
});
