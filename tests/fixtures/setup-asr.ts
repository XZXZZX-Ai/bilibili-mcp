import { vi } from "vitest";

vi.mock("../../src/asr/selection.js", async (original) => ({
  ...await original<typeof import("../../src/asr/selection.js")>(),
  readSelection: vi.fn(),
}));
vi.mock("../../src/asr/management.js", async (original) => ({
  ...await original<typeof import("../../src/asr/management.js")>(),
  discoverModels: vi.fn(async () => []),
}));
vi.mock("../../src/asr/installer.js", async (original) => ({
  ...await original<typeof import("../../src/asr/installer.js")>(),
  supportsMandarin: false,
  runAsrPreflight: vi.fn(async () => ({
    ok: true, modelDownloadBytes: 486212372, portable: false, availableBytes: 3e9, requiredBytes: 2e9,
  })),
}));
