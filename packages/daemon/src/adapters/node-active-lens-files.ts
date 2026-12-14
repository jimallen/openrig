import * as fs from "node:fs";
import * as path from "node:path";
import type { ActiveLensFiles } from "../domain/active-lens-store.js";

export const nodeActiveLensFiles: ActiveLensFiles = {
  readUtf8(filePath: string): string | null {
    try {
      return fs.readFileSync(filePath, "utf-8");
    } catch {
      return null;
    }
  },
  writeAtomically(filePath: string, content: string): void {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    // Atomic-ish: write to temp + rename. v0 doesn't fsync (the lens
    // is operator UX state, not an audit-record-keeping invariant —
    // losing it across a hard crash is acceptable; the operator
    // re-clicks Activate).
    const tmp = `${filePath}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best-effort */
      }
      throw err;
    }
  },
  remove(filePath: string): void {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Already absent — no-op.
    }
  },
};
