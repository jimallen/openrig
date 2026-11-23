// workspaces-pocg.6 review nit: `@openrig/daemon/session-status` is a narrow *-surface entry like the other public exports, not a path into
// dist/domain. Pins the package export, the exact names it carries, and that it reaches nothing but the pure owner module.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/session-status-surface.js";
import * as owner from "../src/domain/session-status.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/session-status surface", () => {
  it("the package export points at the surface file, not at dist/domain", () => {
    expect(pkg.exports["./session-status"]).toEqual({ types: "./dist/session-status-surface.d.ts", import: "./dist/session-status-surface.js" });
  });
  it("carries exactly the names the CLI reads, the owner's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["LIVE_SESSION_STATUSES", "SESSION_STATUSES", "isLiveSessionStatus"]);
    expect(surface.isLiveSessionStatus).toBe(owner.isLiveSessionStatus);
    expect(surface.LIVE_SESSION_STATUSES).toBe(owner.LIVE_SESSION_STATUSES);
    expect(surface.SESSION_STATUSES).toBe(owner.SESSION_STATUSES);
  });
  it("imports only the pure owner module", () => {
    const imports = [...readFileSync(new URL("../src/session-status-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/session-status.js"]);
  });
});
