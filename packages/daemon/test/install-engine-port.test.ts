import { expect, it } from "vitest";
import { timeTextOf } from "../src/domain/time-values.js";
import { InstallEngine, type EngineFsOps } from "../src/domain/install-engine.js";
import type { Install, InstallRepository, JournalEntry } from "../src/domain/install-repository.js";
import type { InstallPlanEntry } from "../src/domain/install-planner.js";

it("applies and rolls back through an in-memory InstallRepository", () => {
  const files = new Map([["/pkg/item", "new"], ["/target/item", "old"]]);
  const fs: EngineFsOps = {
    readFile: (p) => { const value = files.get(p); if (value === undefined) throw new Error(`missing ${p}`); return value; },
    writeFile: (p, value) => { files.set(p, value); },
    exists: (p) => files.has(p), mkdirp: () => {},
    copyFile: (src, dest) => { const value = files.get(src); if (value === undefined) throw new Error(`missing ${src}`); files.set(dest, value); },
    deleteFile: (p) => { files.delete(p); },
  };
  const install: Install = { id: "install", packageId: "package", targetRoot: "/target", scope: "project_shared", status: "pending", riskTier: null, createdAt: timeTextOf(""), appliedAt: null, rolledBackAt: null };
  const entries: JournalEntry[] = [];
  const repo: InstallRepository = {
    sharesConnectionWith: () => true, isConnectionSharedBy: () => true,
    createInstall: () => install,
    updateInstallStatus: (_id, status) => { install.status = status; },
    getInstall: (id) => id === install.id ? install : null,
    listInstallSummaries: () => [], listInstalls: () => [install],
    createJournalEntry: (input) => { const entry: JournalEntry = { id: `entry-${entries.length}`, seq: entries.length + 1, installId: input.installId, action: input.action, exportType: input.exportType, classification: input.classification, targetPath: input.targetPath, backupPath: input.backupPath ?? null, beforeHash: input.beforeHash ?? null, afterHash: input.afterHash ?? null, status: input.status ?? "applied", createdAt: timeTextOf("") }; entries.push(entry); return entry; },
    getJournalEntries: () => entries,
  };
  const entry: InstallPlanEntry = { exportType: "skill", exportName: "item", classification: "safe_projection", sourcePath: "/pkg/item", targetPath: "/target/item", scope: "project_shared", deferred: false };
  const plan = { packageName: "package", packageVersion: "1", sourceRef: "/pkg", entries: [entry], actionable: [entry], deferred: [], conflicts: [], noOps: [] };
  const engine = new InstallEngine(repo, fs);
  expect(engine.apply({ approved: [entry], rejected: [] }, plan, "package", "/target").applied).toHaveLength(1);
  expect([files.get("/target/item"), install.status, entries[0]?.action]).toEqual(["new", "applied", "copy"]);
  expect(engine.rollback(install.id).restored).toEqual(["/target/item"]);
  expect([files.get("/target/item"), install.status, entries[1]?.action]).toEqual(["old", "rolled_back", "rollback"]);
});
