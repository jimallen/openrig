// workspaces-o2ic U2: the ledger file of the worktree sweep (src/adapters/file-worktree-sweep-ledger.ts): what it records is what it reads back,
// an absent or unreadable file is null (file again, never lost), and a rig id can never name a path outside the ledger's folder.
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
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

  // workspaces-5bkq: the live daemon runs under umask 002; sweep ledgers hold paths, pids and command names and must stay owner-only (0600).
  it.each([
    ["002", 0o002],
    ["000", 0o000],
    ["022", 0o022],
    ["077", 0o077],
  ])("writes ledgers owner-only (0600) and folder 0700 under umask %s, including when replacing a 0664 file", (_label, mask) => {
    const home = mkdtempSync(path.join(tmpdir(), "5bkq-ledger-"));
    const previousUmask = process.umask(mask);
    try {
      const ledger = fileWorktreeSweepLedger(home);
      const ledgerDir = path.join(home, WORKTREE_SWEEP_LEDGER_DIR);
      const ledgerPath = path.join(ledgerDir, ledgerFileName(rigId("r1")));

      ledger.record(rigId("r1"), "first");
      expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);
      expect(statSync(ledgerDir).mode & 0o777).toBe(0o700);
      expect(ledger.lastFiled(rigId("r1"))).toBe("first");

      // Simulate a pre-existing loose ledger file (e.g. 0664 written before 5bkq): atomic replace must yield 0600.
      writeFileSync(ledgerPath, "stale", "utf8");
      chmodSync(ledgerPath, 0o664);
      expect(statSync(ledgerPath).mode & 0o777).toBe(0o664);

      ledger.record(rigId("r1"), "second");
      expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);
      expect(ledger.lastFiled(rigId("r1"))).toBe("second");
      expect(readdirSync(ledgerDir)).toEqual(["r1.last"]);
    } finally {
      process.umask(previousUmask);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
