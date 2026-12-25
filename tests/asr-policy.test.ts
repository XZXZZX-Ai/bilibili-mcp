import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  ASR_CPU_EXECUTION_PROFILE,
  ASR_CUDA_EXECUTION_PROFILE,
  deriveAsrPaths,
} from "../src/asr/state.js";
import { readPreset, savePreset } from "../src/asr/selection.js";
import * as policyModule from "../src/asr/policy.js";
import {
  buildBudgetExceededDetails,
  MAX_SUGGESTED_CHAPTERS,
  MAX_SUGGESTED_RANGES,
  permitsSmartBudget,
  recognitionPlan,
  SMART_CPU_WHISPER_CAP_SECONDS,
  SMART_FAST_CAP_SECONDS,
  smartPreDownloadCapSeconds,
} from "../src/asr/policy.js";
import type { AsrProvider } from "../src/asr/provider.js";
import { recognitionWindow } from "../src/asr/whisper.js";

it("removes volatile throughput calibration and enforces stable device-tier Smart caps", () => {
  expect("RecognitionBudget" in policyModule).toBe(false);
  expect(SMART_CPU_WHISPER_CAP_SECONDS).toBe(120);
  expect(SMART_FAST_CAP_SECONDS).toBe(600);

  const paths = deriveAsrPaths();
  const cpuWhisper: AsrProvider = {
    kind: "faster-whisper",
    paths,
    state: {
      kind: "ready",
      modelKey: "small",
      deviceReadiness: "ready",
      migrationStatus: "completed",
      executionProfile: ASR_CPU_EXECUTION_PROFILE,
    },
  };
  const cudaWhisper: AsrProvider = {
    kind: "faster-whisper",
    paths,
    state: {
      kind: "ready",
      modelKey: "small",
      deviceReadiness: "ready",
      migrationStatus: "completed",
      executionProfile: ASR_CUDA_EXECUTION_PROFILE,
    },
  };
  const legacyPendingWhisper: AsrProvider = {
    kind: "faster-whisper",
    paths,
    state: {
      kind: "ready",
      version: 1,
      modelKey: "small",
      deviceReadiness: "migration_pending",
      migrationStatus: "pending",
    },
  };
  const loopbackService: AsrProvider = {
    kind: "service",
    endpoint: "http://127.0.0.1:8080",
    model: "local-asr",
    useKey: false,
    format: "verbose_json",
  };

  expect(smartPreDownloadCapSeconds(cpuWhisper)).toBe(120);
  expect(smartPreDownloadCapSeconds(cudaWhisper)).toBe(600);
  expect(smartPreDownloadCapSeconds(legacyPendingWhisper)).toBe(120);
  expect(smartPreDownloadCapSeconds(legacyPendingWhisper, ASR_CUDA_EXECUTION_PROFILE)).toBe(600);
  expect(smartPreDownloadCapSeconds(loopbackService)).toBe(600);

  expect(permitsSmartBudget(120, 120)).toBe(true);
  expect(permitsSmartBudget(120, 120.01)).toBe(false);
  expect(permitsSmartBudget(600, 600)).toBe(true);
  expect(permitsSmartBudget(600, 600.01)).toBe(false);
  expect(permitsSmartBudget(120, Number.NaN)).toBe(false);
  expect(permitsSmartBudget(120, -1)).toBe(false);
});

it("never admits a larger interval when a smaller interval already exceeds the tier cap", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(SMART_CPU_WHISPER_CAP_SECONDS, SMART_FAST_CAP_SECONDS),
      fc.integer({ min: 1, max: 7200 }),
      (cap, length) => {
        if (!permitsSmartBudget(cap, length)) {
          expect(permitsSmartBudget(cap, length + 1)).toBe(false);
        }
      },
    ),
    { numRuns: 100 },
  );
});

it("builds Chapter-guided suggestions when Chapters exist and bounded executable slices when absent", () => {
  const chapters = Array.from({ length: 12 }, (_, index) => ({
    title: `Chapter ${index + 1}`,
    start_seconds: index * 100,
    end_seconds: index * 100 + (index % 2 === 0 ? 90 : 180),
  }));
  const withChapters = buildBudgetExceededDetails({
    budgetSeconds: 120,
    requestedSeconds: 1200,
    durationSeconds: 1200,
    chapters,
  });
  expect(withChapters.budget_seconds).toBe(120);
  expect(withChapters.requested_seconds).toBe(1200);
  expect(withChapters.suggested_ranges).toBeUndefined();
  expect(withChapters.suggested_chapters).toBeDefined();
  expect(withChapters.suggested_chapters!.length).toBe(MAX_SUGGESTED_CHAPTERS);
  const firstSix = withChapters.suggested_chapters!.slice(0, 6);
  expect(firstSix).toHaveLength(6);
  for (const ch of firstSix) {
    expect(recognitionWindow(ch, 1200).seconds).toBeLessThanOrEqual(120);
  }

  const withoutChapters = buildBudgetExceededDetails({
    budgetSeconds: 120,
    requestedSeconds: 1200,
    durationSeconds: 1200,
  });
  expect(withoutChapters.suggested_chapters).toBeUndefined();
  expect(withoutChapters.suggested_ranges).toBeDefined();
  expect(withoutChapters.suggested_ranges!.length).toBe(MAX_SUGGESTED_RANGES);
  let previousEnd = 0;
  for (const slice of withoutChapters.suggested_ranges!) {
    expect(slice.start_seconds).toBeGreaterThanOrEqual(previousEnd);
    expect(slice.end_seconds).toBeGreaterThan(slice.start_seconds);
    expect(slice.end_seconds).toBeLessThanOrEqual(1200);
    expect(recognitionWindow(slice, 1200).seconds).toBeLessThanOrEqual(120);
    previousEnd = slice.end_seconds;
  }

  fc.assert(
    fc.property(
      fc.constantFrom(SMART_CPU_WHISPER_CAP_SECONDS, SMART_FAST_CAP_SECONDS),
      fc.integer({ min: 130, max: 7200 }),
      (cap, duration) => {
        const details = buildBudgetExceededDetails({
          budgetSeconds: cap,
          requestedSeconds: duration,
          durationSeconds: duration,
        });
        expect(details.suggested_ranges).toBeDefined();
        const ranges = details.suggested_ranges!;
        expect(ranges.length).toBeGreaterThan(0);
        expect(ranges.length).toBeLessThanOrEqual(MAX_SUGGESTED_RANGES);
        for (let i = 0; i < ranges.length; i += 1) {
          const item = ranges[i];
          expect(item.start_seconds).toBeGreaterThanOrEqual(0);
          expect(item.end_seconds).toBeGreaterThan(item.start_seconds);
          expect(item.end_seconds).toBeLessThanOrEqual(duration);
          if (i > 0) {
            expect(item.start_seconds).toBeGreaterThanOrEqual(ranges[i - 1].end_seconds);
          }
          expect(recognitionWindow(item, duration).seconds).toBeLessThanOrEqual(cap);
        }
      },
    ),
    { numRuns: 50, seed: 2026_1225 },
  );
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
