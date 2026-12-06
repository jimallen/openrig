import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { EffectiveModelFileHandle, EffectiveModelFileReader } from "../domain/model-divergence/effective-model-readers.js";

export const nodeEffectiveModelFileReader: EffectiveModelFileReader = {
  open(filePath: string): EffectiveModelFileHandle | null {
    let fd: number;
    try {
      fd = openSync(filePath, "r");
    } catch {
      return null;
    }
    return {
      size(): number {
        return fstatSync(fd).size;
      },
      readRange(start: number, length: number): Buffer {
        const buf = Buffer.alloc(length);
        readSync(fd, buf, 0, length, start);
        return buf;
      },
      close(): void {
        closeSync(fd);
      },
    };
  },
};
