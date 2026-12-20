import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createDaemon } from "../src/startup.js";
import { PluginVendorService } from "../src/domain/plugin-vendor-service.js";

// workspaces-vj3vg: OpenRig's global skill seeds (the openrig-core router openrig-skills, refocusing, and the rigs guide)
// must reach every Claude home a seat launches with, not only the user's default ~/.claude. A seat on its own
// claude_config_dir (Code Mode needs one) reads its user skills from <that home>/skills.
const SEEDS = ["openrig-skills", "refocusing", "rigs"] as const;
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(os.tmpdir(), "vj3vg-seed-"));
  roots.push(root);
  vi.stubEnv("OPENRIG_HOME", join(root, "openrig"));
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.spyOn(os, "homedir").mockReturnValue(root);
  vi.spyOn(PluginVendorService.prototype, "attemptAutoFetch").mockResolvedValue();
  return root;
}

function seeded(home: string): string[] {
  return SEEDS.filter((skill) => existsSync(join(home, "skills", skill, "SKILL.md")));
}

describe("global skill seeds reach every Claude home a seat launches with (workspaces-vj3vg)", () => {
  it("control: the user's default Claude home gets every seed", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const { db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      expect(seeded(join(root, ".claude"))).toEqual([...SEEDS]);
    } finally { db.close(); }
  });

  it("the daemon's own selected Claude home (CLAUDE_CONFIG_DIR) gets every seed", async () => {
    const root = fixture();
    const daemonHome = join(root, "claude-daemon");
    mkdirSync(daemonHome);
    vi.stubEnv("CLAUDE_CONFIG_DIR", daemonHome);
    const { db } = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    try {
      expect(seeded(daemonHome)).toEqual([...SEEDS]);
    } finally { db.close(); }
  });

  it("a seat's own claude_config_dir, known at daemon start, gets every seed", async () => {
    const root = fixture();
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const dbPath = join(root, "openrig.sqlite");
    const first = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    first.db.close();
    const seatHome = join(root, "claude-seat");
    mkdirSync(seatHome);
    const raw = new Database(dbPath);
    raw.prepare("INSERT INTO rigs (id, name) VALUES ('rig-vj3vg', 'vj3vg')").run();
    raw.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, claude_config_dir) VALUES ('node-vj3vg', 'rig-vj3vg', 'build.impl', 'claude-code', ?)").run(seatHome);
    const seatRows = raw.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE claude_config_dir IS NOT NULL").all();
    raw.close();
    expect(seatRows).toEqual([{ dir: seatHome }]);
    const { db } = await createDaemon({ dbPath, tmuxExec: () => Promise.resolve("") });
    try {
      expect(readFileSync(join(root, ".claude", "skills", "openrig-skills", "SKILL.md"), "utf8")).toContain("openrig-skills");
      expect(seeded(seatHome)).toEqual([...SEEDS]);
    } finally { db.close(); }
  });
});
