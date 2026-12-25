import { createHash } from "node:crypto";
import type { AsrModelKey } from "../../src/asr/state.js";

const files = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"];

export function modelFixtureManifest(key: AsrModelKey) {
  return files.map((name) => {
    const body = modelFixtureBody(key, name);
    return { name, size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") };
  });
}

export function modelFixtureBody(key: string, name: string): string {
  if (name === "config.json") {
    return `{"m":"${key}","p":111}`;
  }
  return `new-${key}-${name}`;
}

export const fetchModelFixture: typeof fetch = async (input) => {
  const url = new URL(String(input));
  const key = url.pathname.match(/\/faster-whisper-(tiny|base|small)\/resolve\//)?.[1];
  const name = url.pathname.split("/").at(-1);
  if (!key || !name || !files.includes(name)) throw new Error("Unexpected fixture URL");
  return new Response(modelFixtureBody(key, name));
};
