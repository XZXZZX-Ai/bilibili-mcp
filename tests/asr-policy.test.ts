import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { deriveAsrPaths } from "../src/asr/state.js";
import { readPreset, savePreset } from "../src/asr/selection.js";
import { recognitionPlan, RecognitionBudget } from "../src/asr/policy.js";

it("uses the duration cap until three reliable observations and then the slowest of five", () => {
  const budget = new RecognitionBudget();
  for (const seconds of [1, 9, NaN, -100, Infinity]) budget.record("cpu", seconds, 120_000);
  for (const ms of [0, -20, NaN, Infinity]) budget.record("cpu", 100, ms);
  budget.record("cpu", 10, 20_000);
  budget.record("cpu", 20, 4_000);
  expect(budget.permits("cpu", 120)).toBe(true);
  expect(budget.permits("cpu", 120.01)).toBe(false);
  budget.record("cpu", 20, 12_000);
  expect(budget.permits("cpu", 60)).toBe(true);
  expect(budget.permits("cpu", 60.01)).toBe(false);
  expect(budget.permits("gpu", 120)).toBe(true);
  for (let i = 0; i < 3; i++) budget.record("cpu", 20, 10_000);
  expect(budget.permits("cpu", 200)).toBe(true);
  expect(budget.permits("cpu", 200.01)).toBe(false);
  for (let i = 0; i < 8; i++) budget.record(String(i), 30, 12_000);
  expect(budget.permits("cpu", 200)).toBe(false);
});

it("never admits a larger interval when the smaller interval already exceeds the estimate", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 7200 }), fc.integer({ min: 1, max: 100_000 }),
    (length, ms) => {
      const budget = new RecognitionBudget();
      for (let i = 0; i < 3; i++) budget.record("sample", 30, ms);
      if (!budget.permits("sample", length)) expect(budget.permits("sample", length + 1)).toBe(false);
    }), { numRuns: 100 });
});

it.each(["on-demand", "smart"] as const)("honors explicit choices under %s", preset => {
  expect(recognitionPlan(preset)).toBe(preset);
  expect(recognitionPlan(preset, false)).toBe("on-demand");
  expect(recognitionPlan(preset, true)).toBe("fallback");
  expect(recognitionPlan(preset, false, true)).toBe("force");
  expect(recognitionPlan(preset, true, false)).toBe("fallback");
  expect(recognitionPlan(preset, undefined, false)).toBe(preset);
});

it("safely downgrades legacy local-first to smart on read and refuses saving local-first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-legacy-preset-"));
  const paths = deriveAsrPaths(path.join(dir, "asr"));
  const file = paths.root + ".policy.json";
  try {
    fs.writeFileSync(file, '"local-first"', { mode: 0o600 });
    expect(readPreset(paths)).toBe("smart");
    expect(() => savePreset("local-first" as never, paths)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe('"local-first"');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("fails closed on malformed, oversized, shared or untrusted local permissions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-presets-"));
  const paths = deriveAsrPaths(path.join(dir, "asr"));
  const file = paths.root + ".policy.json";
  try {
    expect(readPreset(paths)).toBe("on-demand");
    expect(fs.readdirSync(dir)).toEqual([]);
    for (const input of ["", "true", '"enabled"', '{"mode":"smart"}', " ".repeat(17_000) + '"smart"']) {
      fs.writeFileSync(file, input);
      expect(readPreset(paths)).toBe("on-demand");
    }
    fs.unlinkSync(file);
    savePreset("smart", paths);
    expect(readPreset(paths)).toBe("smart");
    fs.linkSync(file, path.join(dir, "alias"));
    expect(readPreset(paths)).toBe("on-demand");
    expect(() => savePreset("on-demand", paths)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe('"smart"');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
