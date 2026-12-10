import { describe, expect, it } from "vitest";
import { parseCredentialPaste } from "../src/utils/credential-paste.js";

const fields = { sessdata: "synthetic-%2C-Session", bili_jct: "synthetic-Csrf", dedeuserid: "43210" };
const cookie = `SESSDATA=${fields.sessdata}; bili_jct=${fields.bili_jct}; DedeUserID=${fields.dedeuserid}`;
const url = "https://example.invalid/";

describe("parseCredentialPaste", () => {
  it.each([
    ["quoted Cookie header", `"cOoKiE : buvid3=ignored; SeSsDaTa = ${fields.sessdata}\n BILI_JCT = ${fields.bili_jct}; dedeuserid = ${fields.dedeuserid}"`],
    ["individually quoted cookies", `SESSDATA="${fields.sessdata}"; bili_jct='${fields.bili_jct}'; DedeUserID="${fields.dedeuserid}"`],
    ["Cookie header with quoted body", `Cookie: '${cookie}'`],
    ["tab-indented Cookie header", `\tCookie: ${cookie}`],
    ["single-line cURL header", `curl '${url}' -H 'cookie: ${cookie}'`],
    ["cURL long cookie option", `curl '${url}' --cookie='${cookie}'`],
    ["bash cURL cookies", ["curl '" + url + "' \\", `  -b '${cookie}' \\`, "  -H 'accept: */*'"].join("\n")],
    ["cmd cURL", [`curl ^"${url}^" ^`, `  -H ^"Cookie: ${cookie}^" ^`, '  -H ^"accept: */*^"'].join("\r\n")],
    ["PowerShell cURL", [`curl.exe "${url}" \``, `  -H "cookie: ${cookie}"`].join("\r\n")],
    ["PowerShell headers", [`Invoke-WebRequest -Uri "${url}" \``, "  -Headers @{", '    "Accept" = "*/*"', `    "Cookie" = "${cookie}"`, "  }"].join("\r\n")],
    ["JSON object", JSON.stringify({ SessData: fields.sessdata, BILI_JCT: fields.bili_jct, DedeUserID: fields.dedeuserid, buvid3: "ignored" })],
    ["extension array", JSON.stringify(Object.entries(fields).map(([name, value]) => ({ name: name.toUpperCase(), value, domain: ".example.invalid" })))],
  ])("extracts the required fields from %s", (_format, input) => {
    expect(parseCredentialPaste(input)).toEqual({
      kind: "complete",
      fields,
      recognized: ["sessdata", "bili_jct", "dedeuserid"],
      missing: [],
    });
  });

  it("maps a bare value to the current prompt and preserves case", () => {
    expect(parseCredentialPaste("  Synthetic-Base64==  ")).toEqual({
      kind: "partial",
      format: "bare",
      fields: { sessdata: "Synthetic-Base64==" },
      recognized: ["sessdata"],
      missing: ["bili_jct", "dedeuserid"],
    });
    expect(parseCredentialPaste("  43210  ", "dedeuserid")).toMatchObject({
      kind: "partial", fields: { dedeuserid: "43210" }, recognized: ["dedeuserid"],
    });
  });

  it.each([
    ["leading zero", "DedeUserID=01234", ["dedeuserid"]],
    ["zero", "DedeUserID=0", ["dedeuserid"]],
    ["non-numeric ID", "DedeUserID=synthetic-invalid-id", ["dedeuserid"]],
    ["control character in a header", "SESSDATA=synthetic-invalid\u0000value", ["sessdata"]],
    ["trailing control character in a header", "SESSDATA=synthetic-invalid\t", ["sessdata"]],
    ["trailing control character in JSON", JSON.stringify({ bili_jct: "synthetic-invalid\n" }), ["bili_jct"]],
    ["non-string token", JSON.stringify([{ name: "SESSDATA", value: 123 }]), ["sessdata"]],
    ["invalid duplicate", `SESSDATA=${fields.sessdata}; SESSDATA=synthetic-invalid\u0000`, ["sessdata"]],
  ])("rejects %s with field names only", (_case, input, invalid) => {
    const result = parseCredentialPaste(input);
    expect(result).toMatchObject({ kind: "error", reason: "invalid-fields", fields: {}, invalid });
    expect(JSON.stringify(result)).not.toMatch(/synthetic-|01234/);
  });

  it("retains validated fields when another field is invalid", () => {
    expect(parseCredentialPaste(`bili_jct=${fields.bili_jct}; DedeUserID=-1`)).toEqual({
      kind: "error",
      reason: "invalid-fields",
      fields: { bili_jct: fields.bili_jct },
      recognized: ["bili_jct", "dedeuserid"],
      missing: ["sessdata"],
      invalid: ["dedeuserid"],
    });
  });

  it.each([
    ["non-text input", null, "not-text"],
    ["empty input", " ", "empty"],
    ["malformed JSON", '{"SESSDATA":"synthetic-private-json"', "invalid-json"],
    ["unrelated cookie", "buvid3=synthetic-private-unrelated", "unrecognized"],
    ["cURL body resembling an option", `curl '${url}' --data-raw "-H 'cookie: ${cookie}'"`, "unrecognized"],
    ["unrelated PowerShell header containing Cookie text", `Invoke-WebRequest -Headers @{ 'Ignored' = 'prefix; Cookie="${cookie}"' }`, "unrecognized"],
    ["multibyte input exceeding 64 KiB", "密".repeat(21_846), "too-large"],
  ])("returns a redacted format error for %s", (_case, input, reason) => {
    expect(parseCredentialPaste(input)).toEqual({
      kind: "error", reason, fields: {}, recognized: [], missing: ["sessdata", "bili_jct", "dedeuserid"], invalid: [],
    });
  });
});
