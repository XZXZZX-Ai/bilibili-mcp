import fc from "fast-check";
import { expect, it, vi } from "vitest";

vi.mock("../src/security/pinned-https.js", async original => ({
  ...await original<typeof import("../src/security/pinned-https.js")>(),
  pinnedB23Fetch: vi.fn(),
}));
vi.mock("../src/bilibili/http.js", async original => ({
  ...await original<typeof import("../src/bilibili/http.js")>(),
  throttledFetch: (operation: (controller: AbortController) => Promise<unknown>) => operation(new AbortController()),
}));

import { withResolvedVideoInput } from "../src/bilibili/video-input.js";
import { pinnedB23Fetch } from "../src/security/pinned-https.js";
import { ValidationError } from "../src/utils/errors.js";

const suffix = fc.string({ unit: fc.constantFrom(..."0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"), minLength: 10, maxLength: 10 });
const target = "BV1dkmozoEai";

it("uses the redirected BV ID independently of BV-shaped query and fragment data", async () => {
  await fc.assert(fc.asyncProperty(suffix, fc.boolean(), async (value, fragment) => {
    vi.mocked(pinnedB23Fetch).mockClear();
    vi.mocked(pinnedB23Fetch).mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: `https://www.bilibili.com/video/${target}` },
    }));
    const useInput = vi.fn(async (input: string) => input);
    await expect(withResolvedVideoInput(`https://b23.tv/yivhXYz${fragment ? "#" : "?from="}BV${value}`, undefined, useInput)).resolves.toBe(target);
    expect(useInput).toHaveBeenCalledExactlyOnceWith(target);
    expect(pinnedB23Fetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(pinnedB23Fetch).mock.calls[0][0])).toBe("https://b23.tv/yivhXYz");
  }), { numRuns: 32, seed: 93 });
});

it("rejects unrelated redirect hosts and paths containing a BV ID", async () => {
  await fc.assert(fc.asyncProperty(suffix, fc.boolean(), async (value, useHost) => {
    const location = useHost ? `https://bilibili.com.fixture.test/video/BV${value}` : `https://www.bilibili.com/opus/BV${value}`;
    vi.mocked(pinnedB23Fetch).mockClear();
    vi.mocked(pinnedB23Fetch).mockResolvedValueOnce(new Response(null, { status: 302, headers: { location } }));
    const useInput = vi.fn(async (input: string) => input);
    await expect(withResolvedVideoInput("https://b23.tv/yivhXYz", undefined, useInput)).rejects.toThrow(ValidationError);
    expect(useInput).not.toHaveBeenCalled();
    expect(pinnedB23Fetch).toHaveBeenCalledTimes(1);
  }), { numRuns: 32, seed: 94 });
});
