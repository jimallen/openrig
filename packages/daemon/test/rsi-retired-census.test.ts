import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PHASE_D_POLICIES } from "../src/domain/watchdog-jobs-repository.js";
import { SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

describe("RSI retirement census (workspaces-oxsk)", () => {
  it("packages/daemon/src/domain/rsi does not exist and zero production files import domain/rsi or sqlite-rsi-*", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "packages/daemon/src/domain/rsi"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "packages/daemon/src/adapters/sqlite-rsi-a2a-facts.ts"))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, "packages/daemon/src/adapters/sqlite-rsi-event-facts.ts"))).toBe(false);

    const srcRoots = ["daemon", "cli", "tui", "ui"].map((pkg) => path.join(REPO_ROOT, "packages", pkg, "src"));
    const allSrc = srcRoots.flatMap((root) => (fs.existsSync(root) ? walkTs(root) : []));
    expect(allSrc.length).toBeGreaterThan(500); // positive control

    const offending: string[] = [];
    const importRe = /(?:(?:from|import)\s+["'][^"']*(?:domain\/rsi|sqlite-rsi-)|import\(\s*["'][^"']*(?:domain\/rsi|sqlite-rsi-))/;
    for (const file of allSrc) {
      const text = fs.readFileSync(file, "utf8");
      if (importRe.test(text)) offending.push(path.relative(REPO_ROOT, file));
    }
    expect(offending).toEqual([]);
  });

  it("retains live human-inbox-waiting health under domain/health and migration 113_rsi_wake_state", () => {
    const inboxHealthPath = path.join(REPO_ROOT, "packages/daemon/src/domain/health/human-inbox-waiting-health.ts");
    expect(fs.existsSync(inboxHealthPath)).toBe(true);
    const startupSrc = fs.readFileSync(path.join(REPO_ROOT, "packages/daemon/src/startup.ts"), "utf8");
    expect(startupSrc).toContain("./domain/health/human-inbox-waiting-health.js");
    // Migration history stays intact; dropping tables is a separate irreversible unit.
    expect(fs.existsSync(path.join(REPO_ROOT, "packages/daemon/src/db/migrations/113_rsi_wake_state.ts"))).toBe(true);
  });

  it("removes retired rsi.steward_session setting and health-finding-wake watchdog policy", () => {
    expect((SETTINGS_VALID_KEYS as readonly string[]).includes("rsi.steward_session")).toBe(false);
    expect((PHASE_D_POLICIES as readonly string[]).includes("health-finding-wake")).toBe(false);
  });
});
