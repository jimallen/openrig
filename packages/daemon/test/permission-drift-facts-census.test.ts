import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

describe("permission drift persistence boundary", () => {
  it("keeps database access out of the observer", () => {
    const source = read("domain/permission-drift-observer.ts");
    expect(source).not.toMatch(/better-sqlite3|AppliedLaunchObservationStore|\.prepare\s*\(/);
    expect(source).toContain("facts.of");
  });
  it("retains posture diagnosis and the injected filesystem port", () => {
    const source = read("domain/permission-drift-observer.ts");
    expect(source).toContain("diagnoseRuntimePosture");
    expect(source).toContain("PermissionDriftFs");
  });
  it("wires both production entry points to their local database", () => {
    expect(read("startup.ts")).toContain("facts: new SqlitePermissionDriftFacts(db)");
    expect(read("server.ts")).toContain("facts: new SqlitePermissionDriftFacts(rigDb)");
  });
});
