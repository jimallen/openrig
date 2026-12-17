import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { PHASE_D_POLICIES } from "../src/domain/watchdog-jobs-repository.js";
import { SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";
import {
  DEFAULT_HEALTH_POLICY,
  HealthPolicyStore,
  RETIRED_RSI_DETECTORS,
  validateHealthPolicy,
} from "../src/domain/health/health-policy.js";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { HumanInboxWaitingHealthSource } from "../src/domain/health/human-inbox-waiting-health.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";
import { parseInstant } from "../src/domain/time-values.js";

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

  it("tolerates retired RSI detector ids on health-policy read/write by dropping them while still rejecting unknown ids (workspaces-oxsk F1)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-oxsk-f1-"));
    try {
      const healthDir = path.join(tmp, "health");
      fs.mkdirSync(healthDir, { recursive: true });
      const persisted = {
        ...DEFAULT_HEALTH_POLICY,
        disabledDetectors: ["rsi.context-high-water", "seat.lost", must(RETIRED_RSI_DETECTORS[0])],
      };
      fs.writeFileSync(path.join(healthDir, "policy.json"), JSON.stringify(persisted, null, 2));

      const clock = { now: () => parseInstant("2031-03-04T00:00:00.000Z") };
      const store = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(tmp), clock);
      // Stored policy with retired RSI ids loads cleanly with retired ids dropped from the effective set.
      const loaded = store.read();
      expect(loaded.policy.disabledDetectors).toEqual(["seat.lost"]);

      // Health queries (including retained human-inbox coverage) succeed over the persisted policy.
      const inbox = new HumanInboxWaitingHealthSource(
        () => [{ qitemId: qitemId("qitem-20310301000000-0123456789abcdef"), since: "2031-03-01T00:00:00.000Z" }],
        () => new Date("2031-03-04T00:00:00.000Z"),
      );
      const projection = new HealthProjectionService([inbox], () => store.read(), undefined, clock);
      expect(projection.records()).toEqual([]);
      expect(projection.coverage()).toHaveLength(1);
      expect(projection.coverage()[0]?.source).toBe("human-inbox-waiting");

      // Policy API apply tolerates writes containing retired RSI ids (dropping them) and repairs the file.
      const applied = store.apply(
        { ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["rsi.compaction-storm", "context.pressure"] },
        "operator@kernel",
      );
      expect(applied.policy.disabledDetectors).toEqual(["context.pressure"]);
      expect(store.read().policy.disabledDetectors).toEqual(["context.pressure"]);

      // Unknown non-RSI ids and made-up rsi.* ids are still refused on both validate and apply.
      expect(() => validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["bogus.detector"] }))
        .toThrow("Unknown or duplicate detector");
      expect(() => validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["rsi.not-a-retired-id"] }))
        .toThrow("Unknown or duplicate detector");
      expect(() => validateHealthPolicy({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["seat.lost", "seat.lost"] }))
        .toThrow("Unknown or duplicate detector");
      expect(() => store.apply({ ...DEFAULT_HEALTH_POLICY, disabledDetectors: ["bogus.detector"] }, "operator@kernel"))
        .toThrow("Unknown or duplicate detector");
    } finally {
      // Remove only the files and directories created inside tmp (non-recursive cleanup).
      const historyDir = path.join(tmp, "health", "policy-history");
      if (fs.existsSync(historyDir)) {
        for (const name of fs.readdirSync(historyDir)) fs.unlinkSync(path.join(historyDir, name));
        fs.rmdirSync(historyDir);
      }
      const healthPath = path.join(tmp, "health");
      if (fs.existsSync(healthPath)) {
        for (const name of fs.readdirSync(healthPath)) fs.unlinkSync(path.join(healthPath, name));
        fs.rmdirSync(healthPath);
      }
      fs.rmdirSync(tmp);
    }
  });
});
