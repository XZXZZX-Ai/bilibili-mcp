import { vi } from "vitest";

vi.mock("../../src/asr/selection.js", async original => ({
  ...await original<typeof import("../../src/asr/selection.js")>(),
  readSelection: () => undefined,
  readPreset: () => "on-demand",
}));
