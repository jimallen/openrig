// workspaces-o2ic U2: the ledger file of the worktree sweep (src/adapters/file-worktree-sweep-ledger.ts): what it records is what it reads back,
// an absent or unreadable file is null (file again, never lost), and a rig id can never name a path outside the ledger's folder.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WORKTREE_SWEEP_LEDGER_DIR, fileWorktreeSweepLedger, ledgerFileName } from "../src/adapters/file-worktree-sweep-ledger.js";
import { rigId } from "../src/domain/rig-id.js";

describe("file worktree sweep ledger", () => {
  it("records and reads back per rig; nothing recorded is null; no temp file is left", () => {
    const home = mkdtempSync(path.join(tmpdir(), "o2ic-ledger-"));
    try {
      const ledger = fileWorktreeSweepLedger(home);
      expect(ledger.lastFiled(rigId("r1"))).toBeNull();
      ledger.record(rigId("r1"), "row a\nrow b");
      ledger.record(rigId("r2"), "");
      expect(ledger.lastFiled(rigId("r1"))).toBe("row a\nrow b");
      expect(ledger.lastFiled(rigId("r2"))).toBe("");
      ledger.record(rigId("r1"), "row c");
      expect(ledger.lastFiled(rigId("r1"))).toBe("row c");
      expect(readdirSync(path.join(home, WORKTREE_SWEEP_LEDGER_DIR)).sort()).toEqual(["r1.last", "r2.last"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a rig id is a file name inside the folder, never a path", () => {
    expect(ledgerFileName(rigId("../../etc/passwd"))).toBe("__.._etc_passwd.last");
    expect(ledgerFileName(rigId(".."))).toBe("_.last");
    expect(ledgerFileName(rigId("01JABC-x_y.z"))).toBe("01JABC-x_y.z.last");
    const home = mkdtempSync(path.join(tmpdir(), "o2ic-ledger-"));
    try {
      fileWorktreeSweepLedger(home).record(rigId("../escape"), "x");
      expect(existsSync(path.join(home, "escape.last"))).toBe(false);
      expect(readdirSync(path.join(home, WORKTREE_SWEEP_LEDGER_DIR))).toEqual(["__escape.last"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
