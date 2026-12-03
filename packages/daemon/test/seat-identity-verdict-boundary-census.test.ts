import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("seat identity verdict persistence boundary", () => {
  it("keeps database access out of the domain verdict reader", () => {
    const source = readFileSync(new URL("../src/domain/seat-identity-store.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
  });
  it("retains the identity verdict model", () => {
    const source = readFileSync(new URL("../src/domain/types.ts", import.meta.url), "utf8");
    expect(source).toContain("SeatIdentityVerdict");
  });
  it("wires attention and startup to the verdict port", () => {
    const attention = readFileSync(new URL("../src/domain/seat-attention-reconciler.ts", import.meta.url), "utf8");
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(attention).not.toContain("new SeatIdentityStore");
    expect(attention).toContain("this.deps.identityVerdicts.getForNode");
    expect(startup).toContain("identityVerdicts: new SqliteSeatIdentityVerdicts(db)");
    expect(startup).toContain("const seatIdentityStore = new SqliteSeatIdentityVerdicts(db)");
  });
});
