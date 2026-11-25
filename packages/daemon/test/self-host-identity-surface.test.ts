// workspaces-c09x: `@openrig/daemon/self-host-identity` is a narrow *-surface entry. Pins the package export, the one name it
// carries (the read; no writer leaves the daemon), what it imports, and that it reads the record the daemon's own adapter wrote.
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as surface from "../src/self-host-identity-surface.js";
import { readSelfHostIdentity, SqliteSelfHostIdentityRecords } from "../src/adapters/sqlite-self-host-identity-records.js";
import { parseInstant } from "../src/domain/time-values.js";
import { createFullTestDb } from "./helpers/test-app.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };
const T0 = parseInstant("2026-11-25T00:00:00.000Z");

describe("@openrig/daemon/self-host-identity surface", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  it("the package export points at the surface file, not at dist/adapters", () => {
    expect(pkg.exports["./self-host-identity"]).toEqual({ types: "./dist/self-host-identity-surface.d.ts", import: "./dist/self-host-identity-surface.js" });
  });

  it("carries exactly the read, the adapter's own function; no writer", () => {
    expect(Object.keys(surface).sort()).toEqual(["readSelfHostIdentity"]);
    expect(surface.readSelfHostIdentity).toBe(readSelfHostIdentity);
  });

  it("imports only the adapter and the domain type", () => {
    const imports = [...readFileSync(new URL("../src/self-host-identity-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./adapters/sqlite-self-host-identity-records.js", "./domain/self-host-identity-records.js"]);
  });

  it("reads the record the daemon minted, and null with none or with no table", () => {
    expect(surface.readSelfHostIdentity(db)).toBeNull();
    new SqliteSelfHostIdentityRecords(db).mint("mars-01", T0);
    expect(surface.readSelfHostIdentity(db)).toEqual({ hostId: "mars-01", mintedAt: { at: T0, text: T0 }, reconciledAt: { at: T0, text: T0 } });
    const bare = new Database(":memory:");
    try {
      expect(surface.readSelfHostIdentity(bare)).toBeNull();
    } finally {
      bare.close();
    }
  });
});
