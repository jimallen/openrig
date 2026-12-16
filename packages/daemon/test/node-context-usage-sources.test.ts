import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { sessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

describe("context source sidecar invalidation", () => {
  it("removes only the canonical sidecar and tolerates a missing file", () => {
    const root = mkdtempSync(join(tmpdir(), "context-source-"));
    try {
      const source = new NodeContextUsageSources({ host: fixedHostEnvironment(), stateDir: root });
      const seat = sessionName("owner@rig"); const canonical = source.getSidecarPath(seat);
      const legacy = join(root, "context", `${seat}.json`);
      mkdirSync(join(root, "state", "context-usage"), { recursive: true }); mkdirSync(join(root, "context"), { recursive: true });
      writeFileSync(canonical, "canonical"); writeFileSync(legacy, "legacy");
      source.invalidateOccupantSidecar(seat);
      expect(existsSync(canonical)).toBe(false); expect(existsSync(legacy)).toBe(true);
      expect(() => { source.invalidateOccupantSidecar(seat); }).not.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps invalidation best-effort when the existing path cannot be unlinked", () => {
    const root = mkdtempSync(join(tmpdir(), "context-source-"));
    try {
      const source = new NodeContextUsageSources({ host: fixedHostEnvironment(), stateDir: root });
      const seat = sessionName("owner@rig"); const path = source.getSidecarPath(seat);
      mkdirSync(path, { recursive: true });
      expect(() => { source.invalidateOccupantSidecar(seat); }).not.toThrow();
      expect(existsSync(path)).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("context source configuration snapshot", () => {
  it("keeps the original sidecar root when caller options change", () => {
    const root = mkdtempSync(join(tmpdir(), "context-source-config-"));
    try {
      const first = join(root, "first"), second = join(root, "second");
      for (const dir of [first, second]) mkdirSync(join(dir, "state", "context-usage"), { recursive: true });
      const seat = sessionName("owner@rig");
      writeFileSync(join(first, "state", "context-usage", `${seat}.json`), '{"session_id":"first"}');
      writeFileSync(join(second, "state", "context-usage", `${seat}.json`), '{"session_id":"second"}');
      const opts = { host: fixedHostEnvironment(), stateDir: first }; const source = new NodeContextUsageSources(opts);
      opts.stateDir = second;
      expect(source.getSidecarPath(seat)).toBe(join(first, "state", "context-usage", `${seat}.json`));
      expect(source.readSidecar(seat)).toMatchObject({ ok: true, data: { session_id: "first" } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps the original Codex home when caller options change", () => {
    const root = mkdtempSync(join(tmpdir(), "context-source-config-"));
    try {
      const first = join(root, "first"), second = join(root, "second");
      for (const dir of [first, second]) {
        mkdirSync(dir, { recursive: true }); const db = new Database(join(dir, "state_5.sqlite"));
        try { db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)"); db.prepare("INSERT INTO threads VALUES (?, ?)").run("thread", join(dir, "rollout.jsonl")); }
        finally { db.close(); }
      }
      const opts = { host: fixedHostEnvironment(), stateDir: root, codexHome: first }; const source = new NodeContextUsageSources(opts);
      opts.codexHome = second;
      expect(source.readCodexThread("thread")).toEqual({ rolloutPath: join(first, "rollout.jsonl") });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
