import { describe, expect, it } from "vitest";
import {
  avIdToBVId,
  containsBVId,
  createVideoUrl,
  extractBVId,
  isValidBVId,
  normalizeBVId,
  validateBVId,
} from "../src/utils/bvid.js";
import { BVIdError, ValidationError } from "../src/utils/errors.js";

describe("extractBVId", () => {
  it("extracts from a plain BV id", () => {
    expect(extractBVId("BV1T6PQzQErF")).toBe("BV1T6PQzQErF");
  });

  it("extracts BV id from a Bilibili URL", () => {
    expect(extractBVId("https://www.bilibili.com/video/BV1T6PQzQErF/")).toBe(
      "BV1T6PQzQErF",
    );
  });

  it("throws on empty input", () => {
    expect(() => extractBVId("")).toThrow("Input cannot be empty");
  });

  it("throws on invalid input with no BV pattern", () => {
    expect(() => extractBVId("not-a-video")).toThrow(
      "Invalid Bilibili video ID or URL",
    );
  });

  it("extracts BV id embedded in longer text", () => {
    expect(extractBVId("watch BV1xx2yy3zz4 now")).toBe("BV1xx2yy3zz4");
  });

  it("extracts and converts AV URLs and bare AV IDs including 15-digit aids", () => {
    expect(
      extractBVId("https://www.bilibili.com/video/av117846386416230"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://m.bilibili.com/video/AV170001/?p=2&from=search"),
    ).toBe("BV17x411w7KC");
    expect(
      extractBVId("https://www.bilibili.com/s/video/av117846386416230"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/s/video/BV1gMSgzHEcJ"),
    ).toBe("BV1gMSgzHEcJ");
    expect(extractBVId("www.bilibili.com/video/av2")).toBe("BV1xx411c7mD");
    expect(extractBVId("www.bilibili.com/s/video/av2")).toBe("BV1xx411c7mD");
    expect(extractBVId("watch https://www.bilibili.com/video/av2 now")).toBe(
      "BV1xx411c7mD",
    );
    expect(extractBVId("av117846386416230")).toBe("BV1gMSgzHEcJ");
    expect(extractBVId("AV455017605")).toBe("BV1Q541167Qg");
  });

  it("prefers the video ID in the URL path over unrelated query params", () => {
    expect(
      extractBVId(
        "https://www.bilibili.com/video/av117846386416230?from=BV1aaaaaaaaa",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId(
        "https://www.bilibili.com/s/video/av117846386416230?from=BV1aaaaaaaaa",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/BV1gMSgzHEcJ/?from=av2"),
    ).toBe("BV1gMSgzHEcJ");
  });

  it("extracts video IDs from Chinese share text with embedded URL path priority", () => {
    expect(
      extractBVId(
        "【2026年AI就已经觉醒了? 如果AI失控会有多恐怖?-哔哩哔哩】 https://www.bilibili.com/video/av117846386416230",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId(
        "【标题】 https://www.bilibili.com/video/av117846386416230?from=BV1aaaaaaaaa",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId(
        "【标题】 https://www.bilibili.com/s/video/av117846386416230?from=BV1aaaaaaaaa",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId(
        "【标题 BV1aaaaaaaaa】 https://www.bilibili.com/video/av117846386416230",
      ),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("【标题】https://www.bilibili.com/video/BV1gMSgzHEcJ，推荐"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("www.bilibili.com/video/av117846386416230?from=BV1aaaaaaaaa"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/av117846386416230 推荐看这个"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/BV1gMSgzHEcJ 推荐看这个"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/av117846386416230，推荐看这个"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/BV1gMSgzHEcJ check this out"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("https://www.bilibili.com/video/av117846386416230 check this out"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("【标题】www.bilibili.com/video/av117846386416230，推荐"),
    ).toBe("BV1gMSgzHEcJ");
    expect(
      extractBVId("【标题】😀https://www.bilibili.com/video/av117846386416230😀"),
    ).toBe("BV1gMSgzHEcJ");
  });

  it("throws BVIdError (a ValidationError) for invalid URLs, out-of-range AV IDs, and partial word matches", () => {
    for (const bad of [
      "https://www.bilibili.com/read/cv12345",
      "https://www.bilibili.com/video/av0?from=BV1aaaaaaaaa",
      "【标题】 https://www.bilibili.com/video/av0?from=BV1aaaaaaaaa",
      "www.bilibili.com/video/av0?from=BV1aaaaaaaaa",
      "https://www.bilibili.com/video/BV1gMSgzHEcJEXTRA",
      "【标题】 https://www.bilibili.com/video/BV1gMSgzHEcJEXTRA",
      "BV1gMSgzHEcJEXTRA",
      "https://www.bilibili.com/video/BV1gMSgzHEcJ/\nhttps://evil.com",
      "【标题】 https://www.bilibili.com/video/av1178\u200b46386416230",
      "【标题】 https://www.bilibili.com/video/av1178\ud80046386416230",
      "https://example.com/?x=av123",
      "example.com/bilibili.com/video/av170001",
      "example.com//bilibili.com/video/av170001",
      "watch https://evil.com/path?url=https://www.bilibili.com/video/av117846386416230",
      "watch https://evil.com/path?url=//www.bilibili.com/video/av117846386416230",
      "nav123",
      "av0",
      "av00123",
      "av2251799813685248",
    ]) {
      expect(() => extractBVId(bad)).toThrow(BVIdError);
      expect(() => extractBVId(bad)).toThrow(ValidationError);
    }
  });
});

describe("avIdToBVId", () => {
  it.each([
    [2n, "BV1xx411c7mD"],
    [7n, "BV1xx411c7m9"],
    [170001, "BV17x411w7KC"],
    ["455017605", "BV1Q541167Qg"],
    ["117846386416230", "BV1gMSgzHEcJ"],
  ])("converts av%s to %s", (aid, expected) => {
    expect(avIdToBVId(aid)).toBe(expected);
  });

  it.each([0, -1, 1.5, "0", "0123", "abc", 1n << 51n, -5n])(
    "rejects invalid aid %s with BVIdError",
    (badAid) => {
      expect(() => avIdToBVId(badAid as never)).toThrow(BVIdError);
    },
  );
});

describe("isValidBVId", () => {
  it("accepts mixed-case BV id", () => {
    expect(isValidBVId("BV1T6PQzQErF")).toBe(true);
  });

  it("rejects lowercase BV prefix", () => {
    expect(isValidBVId("bv1t6pqzqerf")).toBe(false);
  });

  it("rejects empty string", () => {
    expect(isValidBVId("")).toBe(false);
  });

  it("rejects too-short BV id", () => {
    expect(isValidBVId("BV123")).toBe(false);
  });

  it("rejects non-BV prefix", () => {
    expect(isValidBVId("AV1234567890")).toBe(false);
  });
});

describe("validateBVId", () => {
  it("passes for valid BV id", () => {
    expect(() => validateBVId("BV1T6PQzQErF")).not.toThrow();
  });

  it("throws on empty input", () => {
    expect(() => validateBVId("")).toThrow("BV ID cannot be empty");
  });

  it("throws on wrong length", () => {
    expect(() => validateBVId("BV123")).toThrow("Invalid BV ID length");
  });

  it("throws on invalid format", () => {
    expect(() => validateBVId("BV123456789!")).toThrow(
      "Invalid BV ID format",
    );
  });
});

describe("normalizeBVId", () => {
  it("preserves exact Base58 case for mixed-case BV ids", () => {
    expect(normalizeBVId("BV1gMSgzHEcJ")).toBe("BV1gMSgzHEcJ");
    expect(normalizeBVId("BV1t6PqzQeRF")).toBe("BV1t6PqzQeRF");
  });

  it("trims whitespace without folding case", () => {
    expect(normalizeBVId("  BV1T6PQzQErF  ")).toBe("BV1T6PQzQErF");
  });

  it("converts AV IDs and AV URLs to canonical mixed-case BV ids", () => {
    expect(normalizeBVId("av117846386416230")).toBe("BV1gMSgzHEcJ");
    expect(
      normalizeBVId("https://www.bilibili.com/video/av117846386416230"),
    ).toBe("BV1gMSgzHEcJ");
  });

  it("throws on empty input", () => {
    expect(() => normalizeBVId("")).toThrow("Input cannot be empty");
  });
});

describe("containsBVId", () => {
  it("detects BV id in text", () => {
    expect(containsBVId("watch BV1T6PQzQErF now")).toBe(true);
  });

  it("returns false when no BV pattern", () => {
    expect(containsBVId("watch av123 now")).toBe(false);
  });

  it("returns false for empty input", () => {
    expect(containsBVId("")).toBe(false);
  });
});

describe("createVideoUrl", () => {
  it("creates standard bilibili video URL preserving exact Base58 BV case", () => {
    expect(createVideoUrl("BV1gMSgzHEcJ")).toBe(
      "https://www.bilibili.com/video/BV1gMSgzHEcJ",
    );
    expect(createVideoUrl("BV1t6PqzQeRF")).toBe(
      "https://www.bilibili.com/video/BV1t6PqzQeRF",
    );
  });

  it("creates standard bilibili video URL from AV ID and AV URL inputs", () => {
    expect(createVideoUrl("av117846386416230")).toBe(
      "https://www.bilibili.com/video/BV1gMSgzHEcJ",
    );
    expect(
      createVideoUrl("https://www.bilibili.com/video/av117846386416230"),
    ).toBe("https://www.bilibili.com/video/BV1gMSgzHEcJ");
  });
});
