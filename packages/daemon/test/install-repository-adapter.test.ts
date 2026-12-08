import { expect, it } from "vitest";
import { SqliteInstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { SqlitePackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { createFullTestDb } from "./helpers/test-app.js";

it("stores installs and ordered journal entries on the adapter's connection", () => {
  const db = createFullTestDb();
  const other = createFullTestDb();
  try {
    const packages = new SqlitePackageRepository(db);
    const pkg = packages.createPackage({ name: "example", version: "1", sourceKind: "local_path", sourceRef: "/pkg", manifestHash: "hash", summary: "example" });
    const repo = new SqliteInstallRepository(db);
    expect(sqliteConnectionOf(repo).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(repo).sharesConnectionWith(other)).toBe(false);
    expect(sqliteConnectionOf(repo).isConnectionSharedBy(sqliteConnectionOf(packages))).toBe(true);
    expect(sqliteConnectionOf(repo).isConnectionSharedBy(sqliteConnectionOf(new SqlitePackageRepository(other)))).toBe(false);
    const install = repo.createInstall(pkg.id, "/target", "project_shared");
    const first = repo.createJournalEntry({ installId: install.id, action: "copy", exportType: "skill", classification: "safe_projection", targetPath: "/target/item" });
    const second = repo.createJournalEntry({ installId: install.id, action: "copy", exportType: "skill", classification: "safe_projection", targetPath: "/target/other" });
    const third = repo.createJournalEntry({ installId: install.id, action: "rollback", exportType: "skill", classification: "safe_projection", targetPath: "/target/item", status: "rolled_back" });
    repo.updateInstallStatus(install.id, "rolled_back");
    expect(repo.getInstall(install.id)?.status).toBe("rolled_back");
    expect(repo.getJournalEntries(install.id).map((entry) => [entry.id, entry.seq, entry.action])).toEqual([[first.id, 1, "copy"], [second.id, 2, "copy"], [third.id, 3, "rollback"]]);
    expect(repo.listInstalls(pkg.id).map((entry) => entry.id)).toEqual([install.id]);
    expect(repo.listInstallSummaries(pkg.id)).toMatchObject([{ id: install.id, appliedCount: 2, deferredCount: null }]);
  } finally { db.close(); other.close(); }
});
