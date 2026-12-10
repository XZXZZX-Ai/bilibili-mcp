import type { AsrModelKey } from "./state.js";

export interface AsrModelFile {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

const sharedFiles = [
  { name: "tokenizer.json", size: 2203239, sha256: "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab" },
  { name: "vocabulary.txt", size: 459861, sha256: "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913" },
] as const;

const modelFiles = {
  tiny: [
    { name: "config.json", size: 2249, sha256: "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8" },
    { name: "model.bin", size: 75538270, sha256: "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1" },
    ...sharedFiles,
  ],
  base: [
    { name: "config.json", size: 2309, sha256: "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a" },
    { name: "model.bin", size: 145217532, sha256: "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9" },
    ...sharedFiles,
  ],
  small: [
    { name: "config.json", size: 2370, sha256: "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828" },
    { name: "model.bin", size: 483546902, sha256: "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671" },
    ...sharedFiles,
  ],
} as const satisfies Record<AsrModelKey, readonly AsrModelFile[]>;

export function modelFileManifest(key: AsrModelKey): readonly AsrModelFile[] {
  return modelFiles[key];
}
