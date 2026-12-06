import * as fs from "node:fs";
import type { BuiltinPolicyReferenceFiles } from "../domain/builtin-policy-reference.js";

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export const nodeBuiltinPolicyReferenceFiles: BuiltinPolicyReferenceFiles = {
  ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
  },
  readBytes(file: string): Buffer | null {
    try {
      return fs.readFileSync(file);
    } catch {
      return null;
    }
  },
  setReadOnlyMode(file: string, mode: number): void {
    fs.chmodSync(file, mode);
  },
  replaceReadOnlyFile(file: string, bytes: Buffer, mode: number): void {
    // refresh over a possibly read-only copy: unlink-then-write (no chmod race)
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    fs.writeFileSync(file, bytes, { mode });
    fs.chmodSync(file, mode); // umask-proof: the mode is the contract
  },
};
