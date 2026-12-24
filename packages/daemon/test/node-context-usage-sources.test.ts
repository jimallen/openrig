import Database from "better-sqlite3";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("the state file of Codex (workspaces-8d24v)", () => {
  /** Makes the directory a Codex home whose state file names one thread; its rollout is there. */
  function codexHome(root: string): { state: string; rollout: string; source: NodeContextUsageSources; point(path: string): void } {
    const state = join(root, "state_5.sqlite"), rollout = join(root, "rollout.jsonl");
    writeFileSync(rollout, "{}\n");
    const db = new Database(state);
    try { db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)"); } finally { db.close(); }
    const point = (path: string) => {
      const writer = new Database(state);
      try { writer.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)").run("thread", path); } finally { writer.close(); }
    };
    point(rollout);
    return { state, rollout, point, source: new NodeContextUsageSources({ host: fixedHostEnvironment(), stateDir: root, codexHome: root }) };
  }
  /** Runs `act` while another connection holds the file for itself. */
  function whileLocked<T>(state: string, act: () => T): T {
    const holder = new Database(state);
    try { holder.exec("BEGIN EXCLUSIVE"); return act(); } finally { holder.close(); }
  }
  const msOf = (act: () => unknown): number => { const from = performance.now(); act(); return performance.now() - from; };

  it("a locked file holds the thread for a moment, not for the five seconds a connection waits by itself", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      let found: unknown;
      expect(whileLocked(home.state, () => msOf(() => { found = home.source.readCodexThread("thread"); }))).toBeLessThan(2_000);
      expect(found).toBeNull();
      expect(home.source.readCodexThread("thread")).toEqual({ rolloutPath: home.rollout });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("a look says the file is held, which a file with no such thread and a file that is no database are not", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      expect(whileLocked(home.state, () => [home.source.lookForCodexThread("thread"), home.source.lookForCodexThread("thread")])).toEqual([{ kind: "held" }, { kind: "held" }]);
      expect(home.source.lookForCodexThread("thread")).toEqual({ kind: "found", rolloutPath: home.rollout });
      expect(home.source.lookForCodexThread("another")).toEqual({ kind: "absent" });
      const broken = join(root, "broken");
      mkdirSync(broken);
      writeFileSync(join(broken, "state_5.sqlite"), "no database");
      expect(home.source.lookForCodexThread("thread", broken)).toEqual({ kind: "absent" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("while the newest state file is held, what an older one names is good for a reader and no answer to a look", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      const newest = join(root, "state_6.sqlite");
      copyFileSync(home.state, newest);
      expect(whileLocked(newest, () => [home.source.readCodexThread("thread"), home.source.lookForCodexThread("thread")])).toEqual([{ rolloutPath: home.rollout }, { kind: "held" }]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("many seats that share a locked file wait for it once, and it is waited for again after it answered", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      const looks = () => { for (let seat = 0; seat < 40; seat++) home.source.readCodexThread(`thread-${String(seat)}`); };
      expect(whileLocked(home.state, () => msOf(looks))).toBeLessThan(2_000);
      expect(home.source.readCodexThread("thread")).toEqual({ rolloutPath: home.rollout });
      expect(whileLocked(home.state, () => msOf(() => home.source.readCodexThread("another")))).toBeGreaterThan(50);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("a thread found once is answered without the file, locked or not", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      home.source.readCodexThread("thread");
      expect(whileLocked(home.state, () => home.source.readCodexThread("thread"))).toEqual({ rolloutPath: home.rollout });
      expect(whileLocked(home.state, () => home.source.readCodexThread("another"))).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("the thousand threads found last are remembered, and none before them", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      const writer = new Database(home.state);
      try { writer.exec("INSERT INTO threads WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT 'thread-' || i, (SELECT rollout_path FROM threads) FROM n"); } finally { writer.close(); }
      for (let i = 0; i <= 1_000; i++) home.source.readCodexThread(["thread", String(i)].join("-"));
      expect(whileLocked(home.state, () => ["thread-0", "thread-1", "thread-1000"].map((thread) => home.source.readCodexThread(thread) !== null))).toEqual([false, true, true]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("what is remembered ends when the file changes, and when the rollout is no longer there", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    try {
      const home = codexHome(root);
      home.source.readCodexThread("thread");
      const moved = join(root, "moved.jsonl");
      writeFileSync(moved, "{}\n");
      home.point(moved);
      expect(home.source.readCodexThread("thread")).toEqual({ rolloutPath: moved });
      // A log is kept beside the file by a process that has it open, and the file itself does not change.
      const codex = new Database(home.state);
      try {
        codex.pragma("journal_mode = WAL");
        home.source.readCodexThread("thread");
        expect(home.source.readCodexThread("thread")).toEqual({ rolloutPath: moved });
        codex.prepare("UPDATE threads SET rollout_path = ?").run(home.rollout);
        expect(home.source.readCodexThread("thread")).toEqual({ rolloutPath: home.rollout });
        codex.prepare("UPDATE threads SET rollout_path = ?").run(moved);
        codex.pragma("journal_mode = DELETE");
      } finally { codex.close(); }
      home.source.readCodexThread("thread");
      rmSync(moved);
      expect(whileLocked(home.state, () => home.source.readCodexThread("thread"))).toBeNull();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
