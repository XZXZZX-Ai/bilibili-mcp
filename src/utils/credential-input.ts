import { StringDecoder } from "node:string_decoder";
import { createAbortError, throwIfAborted } from "../security/operation-context.js";
import {
  credentialPasteFormatError,
  hasCredentialPasteContinuation,
  MAX_CREDENTIAL_PASTE_BYTES,
  parseCredentialPaste,
  type CredentialField,
  type CredentialPasteResult,
} from "./credential-paste.js";

export async function readHiddenCredentialPaste(
  question: string,
  field: CredentialField,
  signal?: AbortSignal,
): Promise<CredentialPasteResult> {
  throwIfAborted(signal);
  const input = process.stdin;
  const output = process.stdout;
  const restoreRawMode = input.isTTY && !input.isRaw;
  const bracketedPaste = input.isTTY && output.isTTY;
  const decoder = new StringDecoder("utf8");
  let text = "";
  let byteLength = 0;
  let escapeTail = "";
  let insidePaste = false;
  let pasted = false;
  let previousCR = false;

  const append = (fragment: string) => {
    byteLength += Buffer.byteLength(fragment);
    text = byteLength > MAX_CREDENTIAL_PASTE_BYTES ? (text.slice(-4) + fragment.slice(-4)).slice(-4) : text + fragment;
  };
  const pastedText = () => text.replace(/(?<!\n)\n+$/, "");

  return new Promise<CredentialPasteResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      process.removeListener("SIGINT", abort);
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("close", abort);
      input.removeListener("error", fail);
      input.pause();
      if (restoreRawMode) input.setRawMode(false);
      if (bracketedPaste) output.write("\x1b[?2004l");
      output.write("\n");
    };
    const done = (result: CredentialPasteResult) => {
      cleanup();
      resolve(result);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const abort = () => fail(createAbortError());
    const finish = () => done(byteLength > MAX_CREDENTIAL_PASTE_BYTES
      ? credentialPasteFormatError("too-large")
      : parseCredentialPaste(pastedText(), field));
    const onEnd = () => {
      if (insidePaste || escapeTail) {
        abort();
        return;
      }
      append(decoder.end());
      finish();
    };
    const appendInput = (fragment: string) => {
      if (!insidePaste && /[\x03\x04]/.test(fragment)) return false;
      append(fragment);
      return true;
    };
    const onData = (data: Buffer | string) => {
      let chunk = typeof data === "string" ? data : decoder.write(data);
      if (chunk === "\x03" || chunk === "\x04") {
        abort();
        return;
      }
      if ((chunk === "\x7f" || chunk === "\b") && !insidePaste && byteLength <= MAX_CREDENTIAL_PASTE_BYTES) {
        text = text.replace(/[^\n]$/u, "");
        byteLength = Buffer.byteLength(text);
        return;
      }
      if (previousCR && chunk.startsWith("\n")) chunk = chunk.slice(1);
      previousCR = chunk.endsWith("\r");
      const framed = escapeTail + chunk.replace(/\r\n?/g, "\n");
      escapeTail = /\x1b(?:\[(?:2(?:0[01]?)?)?)?$/.exec(framed)?.[0] ?? "";
      const content = framed.slice(0, framed.length - escapeTail.length);
      let offset = 0;
      for (const marker of content.matchAll(/\x1b\[(200|201)~/g)) {
        if (!appendInput(content.slice(offset, marker.index))) {
          abort();
          return;
        }
        insidePaste = marker[1] === "200";
        pasted = !insidePaste;
        offset = marker.index + marker[0].length;
      }
      if (!appendInput(content.slice(offset))) {
        abort();
        return;
      }
      if (insidePaste || escapeTail) return;

      const blankLine = /(?:^|\n)[ \t]*\n$/.test(text);
      if (byteLength > MAX_CREDENTIAL_PASTE_BYTES) {
        if (pasted || blankLine || chunk === "\r" || chunk === "\n") finish();
        return;
      }
      if (blankLine) {
        finish();
        return;
      }
      if (!text.endsWith("\n") && !(pasted && text.includes("\n"))) return;
      const candidate = pastedText();
      if (!pasted && hasCredentialPasteContinuation(candidate)) return;
      const result = parseCredentialPaste(candidate, field);
      if (!pasted && (result.kind === "partial" && result.format === "structured" ||
          result.kind === "error" && (result.reason === "invalid-json" || result.reason === "unrecognized"))) return;
      done(result);
    };

    if (restoreRawMode) input.setRawMode(true);
    if (bracketedPaste) output.write("\x1b[?2004h");
    output.write(question);
    signal?.addEventListener("abort", abort, { once: true });
    process.once("SIGINT", abort);
    input.once("end", onEnd);
    input.once("close", abort);
    input.once("error", fail);
    input.on("data", onData);
    if (input.readableEnded) onEnd();
    else input.resume();
  });
}
