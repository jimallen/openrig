import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

describe("projection manifest port boundary", () => {
  it("keeps SQLite and its row shape outside the domain port", () => {
    const port = source("domain/projection-manifest-store.ts");
    expect(port).not.toMatch(/better-sqlite3|\bprojection_manifest\b/);
    expect(port).toMatch(/export interface ProjectionManifest\b/);
  });

  it("uses the composed port in the instantiator and startup", () => {
    const instantiator = source("domain/rigspec-instantiator.ts");
    const startup = source("startup.ts");
    const composition = source("adapters/sqlite-running-name-composition.ts");
    expect(instantiator).not.toMatch(/new ProjectionManifestStore\(this\.db\)/);
    expect(instantiator).toMatch(/this\.deps\.projectionManifest\.lastHash\(targetPath\)/);
    expect(composition).toMatch(/sqliteConnectionOf\(deps\.projectionManifest\)\.sharesConnectionWith\(deps\.db\)/);
    expect(instantiator).not.toMatch(/projectionManifest\.sharesConnectionWith\(deps\.db\)/);
    expect(startup).toMatch(/new SqliteProjectionManifest\(db\)/);
    expect(startup).toMatch(/projectionManifest:\s*projectionManifestStore/);
  });
});
