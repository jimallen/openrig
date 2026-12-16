// workspaces-9asy: the guards of the harness's project fixture options (projectFixture, sliceQitem, breakReads), without starting a daemon.
// workspaces-shud adds boundWorkflow: one constant active workflow instance whose frontier is the fixture's slice qitem.
// threat (the unit's bead): in scope, an honest test misusing the options (a wrong name, a path, a symlink, an unknown table), and the
// harness never opening a database or path outside its own scaffold; out of scope, same-uid races on the scaffold, and a hostile fixture
// committed in the repo.
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyReadBreaks, assertPrivateDaemonEnv, BOUND_WORKFLOW_INSTANCE, BREAKABLE_READS, checkBreakReads, CLAIMED_SLICE_QITEM_AT, claimHarnessSliceQitem, checkProjectFixture, harnessDbPath, PROJECT_FIXTURE_MAX_BYTES,
  HARNESS_QITEM_SUMMARY, insideScaffold, PROJECT_FIXTURE_MAX_ENTRIES, PROJECT_FIXTURE_ROOT, seedBoundWorkflow, startTuiHarness, startTuiHarnessUnchecked, stageProjectFixture, TuiHarnessRefused,
} from "./helpers/tui-harness.js";

describe("projectFixture: the name and the tree are checked before anything is read or written", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "9asy-fixture-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const project = (name: string, files: Record<string, string> = { "project.yaml": "id: x\n" }): string => {
    for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, name, rel, ".."), { recursive: true }); writeFileSync(join(root, name, rel), body); }
    return join(root, name);
  };

  it("the shipped fixture passes, and is a real project root", () => {
    const dir = checkProjectFixture("harness-project");
    expect(dir).toBe(join(PROJECT_FIXTURE_ROOT, "harness-project"));
    expect(existsSync(join(dir, "missions", "harness-mission", "slices", "harness-slice", "README.md"))).toBe(true);
  });

  it.each(["../x", "a/b", "/etc", ".hidden", "UPPER", "", "a b", "a..b/c"])("refuses %j as a name, before any file is read", (name) => {
    expect(() => checkProjectFixture(name, root)).toThrow(TuiHarnessRefused);
  });

  it("refuses a bad name even when a real project sits at that path (the name rule, not the missing folder, refuses)", () => {
    project("Upper_Case");
    project("nest/inner");
    expect(() => checkProjectFixture("Upper_Case", root)).toThrow(/is not a fixture name/);
    expect(() => checkProjectFixture("nest/inner", root)).toThrow(/is not a fixture name/);
    expect(() => checkProjectFixture(`../${basename(root)}/nest/inner`, root)).toThrow(/is not a fixture name/);
  });

  it("refuses a name that is not there, a file where a folder belongs, and a folder without project.yaml", () => {
    expect(() => checkProjectFixture("nope", root)).toThrow(/does not exist/);
    writeFileSync(join(root, "afile"), "x");
    expect(() => checkProjectFixture("afile", root)).toThrow(/not a folder/);
    project("no-manifest", { "README.md": "x" });
    expect(() => checkProjectFixture("no-manifest", root)).toThrow(/no project\.yaml/);
  });

  it("refuses a symlinked fixture folder, and a symlink anywhere inside one", () => {
    project("real");
    symlinkSync(join(root, "real"), join(root, "linked"));
    expect(() => checkProjectFixture("linked", root)).toThrow(/not a folder/);
    project("inner");
    symlinkSync("/etc/hostname", join(root, "inner", "leak"));
    expect(() => checkProjectFixture("inner", root)).toThrow(/is a symlink/);
  });

  it("refuses a fixture over the entry cap and one over the byte cap", () => {
    const many: Record<string, string> = { "project.yaml": "id: x\n" };
    for (let i = 0; i <= PROJECT_FIXTURE_MAX_ENTRIES; i++) many[`f${String(i)}`] = "";
    project("many", many);
    expect(() => checkProjectFixture("many", root)).toThrow(/entries/);
    project("big", { "project.yaml": "id: x\n", "blob": "x".repeat(PROJECT_FIXTURE_MAX_BYTES + 1) });
    expect(() => checkProjectFixture("big", root)).toThrow(/bytes/);
  });

  it("stages a copy of the shipped fixture, refuses an existing destination and a relative one, and never writes for a refused name", () => {
    const dest = join(root, "staged");
    expect(stageProjectFixture("harness-project", dest, root)).toBe(dest);
    expect(readFileSync(join(dest, "project.yaml"), "utf8")).toBe(readFileSync(join(PROJECT_FIXTURE_ROOT, "harness-project", "project.yaml"), "utf8"));
    expect(() => stageProjectFixture("harness-project", dest, root)).toThrow(/already exists/);
    expect(() => stageProjectFixture("harness-project", "relative/dest", root)).toThrow(/not an absolute path/);
    const never = join(root, "never");
    expect(() => stageProjectFixture("../etc", never, root, root)).toThrow(TuiHarnessRefused);
    expect(existsSync(never)).toBe(false);
  });

  // verify-sec F1 (workspaces-9asy): the exported helper itself keeps the destination inside the scaffold, by realpath.
  it("refuses a destination outside the scaffold, one that reaches out through a linked folder, and writes nothing there", () => {
    const scaffold = join(root, "scaffold");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(scaffold); mkdirSync(elsewhere);
    const outside = join(elsewhere, "staged");
    expect(() => stageProjectFixture("harness-project", outside, scaffold)).toThrow(/lies outside the scaffold/);
    expect(existsSync(outside)).toBe(false);
    symlinkSync(elsewhere, join(scaffold, "link"));
    const viaLink = join(scaffold, "link", "staged");
    expect(() => stageProjectFixture("harness-project", viaLink, scaffold)).toThrow(/lies outside the scaffold/);
    expect(existsSync(join(elsewhere, "staged"))).toBe(false);
    expect(() => stageProjectFixture("harness-project", join(scaffold, "..", "elsewhere", "dotdot"), scaffold)).toThrow(/lies outside the scaffold/);
    expect(existsSync(join(elsewhere, "dotdot"))).toBe(false);
    expect(() => stageProjectFixture("harness-project", scaffold + "-sibling", scaffold)).toThrow(/lies outside the scaffold/);
    expect(stageProjectFixture("harness-project", join(scaffold, "inside"), scaffold)).toBe(join(scaffold, "inside"));
    expect(insideScaffold(scaffold, join(scaffold, "a", "b"), "x")).toBe(join(scaffold, "a", "b"));
  });
});

describe("breakReads: a closed list of tables and modes, constant statements, the harness's own database only", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "9asy-db-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const seed = (dbPath: string): void => {
    const db = new Database(dbPath);
    db.exec("CREATE TABLE mission_control_actions (action_id TEXT, acted_at TEXT); CREATE TABLE queue_transitions (qitem_id TEXT, ts TEXT); CREATE TABLE workflow_step_trails (trail_id TEXT, instance_id TEXT, step_id TEXT, prior_qitem_id TEXT); CREATE TABLE other (x TEXT)");
    db.close();
  };
  const columns = (dbPath: string, table: string): string[] => {
    const db = new Database(dbPath, { readonly: true });
    try { return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name); } finally { db.close(); }
  };

  it("takes only the four tables on the list, in the two modes", () => {
    expect(Object.keys(BREAKABLE_READS).sort()).toEqual(["mission_control_actions", "queue_transition_wakes", "queue_transitions", "workflow_step_trails"]);
    for (const bad of ["other", "sqlite_master", "queue_items; DROP TABLE x", "__proto__", "constructor", ""]) {
      expect(() => checkBreakReads({ [bad]: "absent" })).toThrow(TuiHarnessRefused);
    }
    expect(() => checkBreakReads({ queue_transitions: "gone" })).toThrow(/mode/);
    expect(() => checkBreakReads({ queue_transitions: "absent; DROP TABLE other" })).toThrow(/mode/);
    // workspaces-b5qy.1 N1: the wake table has no "absent" mode (its reader checks the table once, at construction); "broken" is the one mode.
    expect(() => checkBreakReads({ queue_transition_wakes: "absent" })).toThrow(/no "absent" mode/);
    expect(checkBreakReads({ queue_transition_wakes: "broken" })).toEqual([["queue_transition_wakes", "broken"]]);
    expect(checkBreakReads({ queue_transitions: "broken", mission_control_actions: "absent" })).toEqual([["queue_transitions", "broken"], ["mission_control_actions", "absent"]]);
  });

  it("absent drops the table; broken recreates it without the columns the readers use; nothing else is touched", () => {
    const db = join(root, "scenario.db");
    seed(db);
    applyReadBreaks(db, root, [["queue_transitions", "absent"], ["mission_control_actions", "broken"], ["workflow_step_trails", "broken"]]);
    expect(columns(db, "queue_transitions")).toEqual([]);
    expect(columns(db, "mission_control_actions")).toEqual(["action_id"]);
    // verify-sec F3: the trail read stands on prior_qitem_id (slice-detail-projector listPriorPacketSteps); the broken table lacks it
    expect(columns(db, "workflow_step_trails")).toEqual(["instance_id", "step_id"]);
    expect(columns(db, "other")).toEqual(["x"]);
    applyReadBreaks(db, root, [["workflow_step_trails", "absent"]]);
    expect(columns(db, "workflow_step_trails")).toEqual([]);
  });

  // workspaces-cuie7: applyReadBreaks must also acquire BEGIN IMMEDIATE so DDL inside a transaction honors busy_timeout under a concurrent WAL writer.
  it("waits for a concurrent WAL writer before applying read breaks", async () => {
    const dbPath = join(root, "scenario.db");
    seed(dbPath);
    const setup = new Database(dbPath);
    setup.pragma("journal_mode = WAL");
    setup.exec("INSERT INTO other VALUES ('v0')");
    setup.close();
    const script = `const Database = require("better-sqlite3");
      const db = new Database(process.argv[1]);
      db.exec("BEGIN IMMEDIATE; UPDATE other SET x = 'v1'");
      process.stdout.write("locked\\n");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);`;
    const child = spawn(process.execPath, ["-e", script, dbPath], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    const exited: Promise<number | null> = new Promise((resolve) => { child.once("exit", resolve); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => { resolve(); });
        child.once("error", reject);
        child.once("exit", (code) => { reject(new Error(`lock fixture exited before readiness: ${String(code)}`)); });
      });
      applyReadBreaks(dbPath, root, [["workflow_step_trails", "absent"]]);
      const code = await exited;
      expect(code).toBe(0);
      expect(columns(dbPath, "workflow_step_trails")).toEqual([]);
    } finally { if (child.exitCode === null) child.kill(); }
  }, 10_000);

  // verify-sec F1 (workspaces-9asy): the exported helper itself refuses a database that does not resolve under the scaffold, and does not touch it.
  it("applyReadBreaks refuses a database outside the scaffold, or reached through a link, and leaves it intact", () => {
    const scaffold = join(root, "scaffold");
    const elsewhere = join(root, "elsewhere");
    mkdirSync(scaffold); mkdirSync(elsewhere);
    const foreign = join(elsewhere, "other.db");
    seed(foreign);
    expect(() => { applyReadBreaks(foreign, scaffold, [["queue_transitions", "absent"]]); }).toThrow(/lies outside the scaffold/);
    symlinkSync(foreign, join(scaffold, "alias.db"));
    expect(() => { applyReadBreaks(join(scaffold, "alias.db"), scaffold, [["queue_transitions", "absent"]]); }).toThrow(/lies outside the scaffold/);
    expect(() => { applyReadBreaks("relative.db", scaffold, [["queue_transitions", "absent"]]); }).toThrow(/not an absolute path/);
    expect(columns(foreign, "queue_transitions")).toEqual(["qitem_id", "ts"]);
    expect(columns(foreign, "workflow_step_trails")).toEqual(["trail_id", "instance_id", "step_id", "prior_qitem_id"]);
  });

  it("the database is <stateDir>/scenario.db inside the scaffold: a symlink, a missing file or a path that resolves outside is refused", () => {
    const scaffold = join(root, "scaffold");
    const state = join(scaffold, "state");
    mkdirSync(state, { recursive: true });
    expect(() => harnessDbPath(scaffold, state)).toThrow(/does not exist/);
    const outside = join(root, "elsewhere.db");
    seed(outside);
    symlinkSync(outside, join(state, "scenario.db"));
    expect(() => harnessDbPath(scaffold, state)).toThrow(/symlink/);
    rmSync(join(state, "scenario.db"));
    seed(join(state, "scenario.db"));
    expect(harnessDbPath(scaffold, state)).toBe(join(state, "scenario.db"));
    // a state folder that is itself a link out of the scaffold: the file's real path lies outside it
    const stateLink = join(scaffold, "state-link");
    seed(join(root, "scenario.db"));
    symlinkSync(root, stateLink);
    expect(() => harnessDbPath(scaffold, stateLink)).toThrow(/lies outside the scaffold/);
  });
});

describe("a CLI call made by the helper can reach only the harness's own daemon", () => {
  const url = "http://127.0.0.1:41234";
  const ok = { OPENRIG_URL: url, HOME: "/tmp/scaf/home", OPENRIG_HOME: "/tmp/scaf/openrig-home" };
  it("accepts the scaffold's own environment", () => {
    expect(() => { assertPrivateDaemonEnv(ok, url, "/tmp/scaf"); }).not.toThrow();
  });
  it.each([
    ["a live daemon's URL", { ...ok, OPENRIG_URL: "http://127.0.0.1:7433" }],
    ["no URL at all", { ...ok, OPENRIG_URL: undefined }],
    ["a foreign RIGGED_URL", { ...ok, RIGGED_URL: "http://100.64.0.1:7433" }],
    ["a foreign host", { ...ok, OPENRIG_HOST: "stu" }],
    ["a foreign port", { ...ok, OPENRIG_PORT: "7433" }],
    ["the account's HOME", { ...ok, HOME: "/home/someone" }],
    ["the account's OPENRIG_HOME", { ...ok, OPENRIG_HOME: "/home/someone/.openrig" }],
    ["no HOME", { ...ok, HOME: undefined }],
  ])("refuses %s", (_what, env) => {
    expect(() => { assertPrivateDaemonEnv(env, url, "/tmp/scaf"); }).toThrow(TuiHarnessRefused);
  });
});

describe("startTuiHarness refuses a misuse of the project options before it starts anything", () => {
  it("sliceQitem and breakReads need a projectFixture", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, sliceQitem: true })).rejects.toThrow(/need a projectFixture/);
    await expect(startTuiHarness({ cols: 80, rows: 24, breakReads: { queue_transitions: "absent" } })).rejects.toThrow(/need a projectFixture/);
  });
  it("a bad fixture name, an unknown table, an unknown mode and an unknown option", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, projectFixture: "../x" })).rejects.toThrow(TuiHarnessRefused);
    await expect(startTuiHarnessUnchecked({ cols: 80, rows: 24, projectFixture: "harness-project", breakReads: { queue_items: "absent" } })).rejects.toThrow(/not one of/);
    await expect(startTuiHarnessUnchecked({ cols: 80, rows: 24, projectFixture: "harness-project", breakReads: { queue_transitions: "gone" } })).rejects.toThrow(/mode/);
    await expect(startTuiHarnessUnchecked({ cols: 80, rows: 24, projectFixture: "harness-project", dbPath: "/x" })).rejects.toThrow(/unknown option dbPath/);
  });
});

// workspaces-shud: boundWorkflow seeds ONE constant active workflow_instances row whose frontier is the fixture's slice qitem, so the slice reads workflow_step_trails.
describe("boundWorkflow: one constant instance bound to the fixture's slice qitem, in the harness's own database only", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "shud-db-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const makeDb = (qitems: [string, string][]): string => {
    const dbPath = join(root, "scenario.db");
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, summary TEXT);
      CREATE TABLE workflow_instances (instance_id TEXT PRIMARY KEY, workflow_name TEXT NOT NULL, workflow_version TEXT NOT NULL, created_by_session TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', current_frontier_json TEXT NOT NULL DEFAULT '[]', current_step_id TEXT, hop_count INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE other (x TEXT);`);
    for (const [id, summary] of qitems) db.prepare("INSERT INTO queue_items VALUES (?, ?)").run(id, summary);
    db.close();
    return dbPath;
  };
  const rows = (dbPath: string): Record<string, unknown>[] => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare("SELECT * FROM workflow_instances").all() as Record<string, unknown>[]; } finally { db.close(); }
  };

  it("inserts one active instance whose frontier is exactly the slice qitem, with the constant id, name and step", () => {
    const db = makeDb([["qitem-1", HARNESS_QITEM_SUMMARY], ["qitem-other", "some other item"]]);
    seedBoundWorkflow(db, root);
    expect(rows(db)).toEqual([expect.objectContaining({ instance_id: BOUND_WORKFLOW_INSTANCE.instanceId, workflow_name: BOUND_WORKFLOW_INSTANCE.workflowName, status: "active", current_frontier_json: JSON.stringify(["qitem-1"]), current_step_id: BOUND_WORKFLOW_INSTANCE.stepId })]);
  });

  // workspaces-cuie7: in WAL mode (like scenario.db), a BEGIN DEFERRED transaction that reads first and upgrades to INSERT
  // bypasses busy_timeout completely (0 ms wait) when a concurrent daemon writer holds the write lock.
  it("waits for a concurrent WAL writer before seeding the bound workflow instance", async () => {
    const dbPath = makeDb([["qitem-1", HARNESS_QITEM_SUMMARY]]);
    const setup = new Database(dbPath);
    setup.pragma("journal_mode = WAL");
    setup.exec("INSERT INTO other VALUES ('v0')");
    setup.close();
    const script = `const Database = require("better-sqlite3");
      const db = new Database(process.argv[1]);
      db.exec("BEGIN IMMEDIATE; UPDATE other SET x = 'v1'");
      process.stdout.write("locked\\n");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);`;
    const child = spawn(process.execPath, ["-e", script, dbPath], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    const exited: Promise<number | null> = new Promise((resolve) => { child.once("exit", resolve); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => { resolve(); });
        child.once("error", reject);
        child.once("exit", (code) => { reject(new Error(`lock fixture exited before readiness: ${String(code)}`)); });
      });
      seedBoundWorkflow(dbPath, root);
      const code = await exited;
      expect(code).toBe(0);
      expect(rows(dbPath)).toEqual([
        expect.objectContaining({
          instance_id: BOUND_WORKFLOW_INSTANCE.instanceId,
          workflow_name: BOUND_WORKFLOW_INSTANCE.workflowName,
          status: "active",
          current_frontier_json: JSON.stringify(["qitem-1"]),
          current_step_id: BOUND_WORKFLOW_INSTANCE.stepId,
        }),
      ]);
    } finally { if (child.exitCode === null) child.kill(); }
  }, 10_000);

  it("refuses unless exactly one slice qitem exists (none, or two), and writes nothing", () => {
    const none = makeDb([["qitem-other", "some other item"]]);
    expect(() => { seedBoundWorkflow(none, root); }).toThrow(TuiHarnessRefused);
    expect(rows(none)).toEqual([]);
    rmSync(none);
    const two = makeDb([["a", HARNESS_QITEM_SUMMARY], ["b", HARNESS_QITEM_SUMMARY]]);
    expect(() => { seedBoundWorkflow(two, root); }).toThrow(/exactly one/);
    expect(rows(two)).toEqual([]);
  });

  it("refuses a second seeding (the instance already exists) and leaves the first row", () => {
    const db = makeDb([["qitem-1", HARNESS_QITEM_SUMMARY]]);
    seedBoundWorkflow(db, root);
    expect(() => { seedBoundWorkflow(db, root); }).toThrow(TuiHarnessRefused);
    expect(rows(db)).toHaveLength(1);
  });

  it("refuses a database outside the scaffold, or reached through a link, and leaves it intact", () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "shud-out-"));
    try {
      const outside = join(outsideRoot, "scenario.db");
      // a valid target in every other way (one slice qitem, the instance table), so only the confinement can refuse it
      const odb = new Database(outside);
      odb.exec("CREATE TABLE queue_items (qitem_id TEXT, summary TEXT); CREATE TABLE workflow_instances (instance_id TEXT PRIMARY KEY, workflow_name TEXT NOT NULL, workflow_version TEXT NOT NULL, created_by_session TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', current_frontier_json TEXT NOT NULL DEFAULT '[]', current_step_id TEXT, hop_count INTEGER NOT NULL DEFAULT 0)");
      odb.prepare("INSERT INTO queue_items VALUES ('qitem-out', ?)").run(HARNESS_QITEM_SUMMARY);
      odb.close();
      expect(() => { seedBoundWorkflow(outside, root); }).toThrow(/outside the scaffold|the database/);
      const linked = join(root, "linked.db");
      symlinkSync(outside, linked);
      expect(() => { seedBoundWorkflow(linked, root); }).toThrow(/outside the scaffold|the database/);
      const check = new Database(outside, { readonly: true });
      expect((check.prepare("SELECT COUNT(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(0);
      check.close();
    } finally { rmSync(outsideRoot, { recursive: true, force: true }); }
  });

  it("startTuiHarness refuses boundWorkflow without a projectFixture or without sliceQitem, before it starts anything", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, boundWorkflow: true })).rejects.toThrow(/boundWorkflow needs a projectFixture and sliceQitem/);
    await expect(startTuiHarness({ cols: 80, rows: 24, projectFixture: "harness-project", boundWorkflow: true })).rejects.toThrow(/boundWorkflow needs a projectFixture and sliceQitem/);
    await expect(startTuiHarnessUnchecked({ cols: 80, rows: 24, projectFixture: "harness-project", sliceQitem: true, boundWorkflow: "yes" })).rejects.toThrow(TuiHarnessRefused);
  });
});

// workspaces-b5qy.1: claimSliceQitem marks the fixture's one slice qitem claimed, by one constant statement on the harness's own database.
describe("claimSliceQitem: one constant statement, confined to the scaffold's own database", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "b5qy1-claim-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });
  const makeDb = (dir: string, qitems: [string, string, string][]): string => {
    const dbPath = join(dir, "scenario.db");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, summary TEXT, state TEXT, claimed_at TEXT)");
    for (const [id, summary, state] of qitems) db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, NULL)").run(id, summary, state);
    db.close();
    return dbPath;
  };
  const read = (dbPath: string): Record<string, unknown>[] => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare("SELECT qitem_id, state, claimed_at FROM queue_items ORDER BY qitem_id").all() as Record<string, unknown>[]; } finally { db.close(); }
  };

  it("claims exactly the fixture's qitem and no other row", () => {
    const db = makeDb(root, [["qitem-1", HARNESS_QITEM_SUMMARY, "pending"], ["qitem-other", "some other item", "pending"]]);
    claimHarnessSliceQitem(db, root);
    expect(read(db)).toEqual([
      { qitem_id: "qitem-1", state: "in-progress", claimed_at: CLAIMED_SLICE_QITEM_AT },
      { qitem_id: "qitem-other", state: "pending", claimed_at: null },
    ]);
  });

  it("waits for a concurrent writer before claiming the fixture item", async () => {
    const db = makeDb(root, [["qitem-1", HARNESS_QITEM_SUMMARY, "pending"], ["other", "other", "pending"]]);
    const script = `const Database = require("better-sqlite3");
      const db = new Database(process.argv[1]);
      db.exec("BEGIN IMMEDIATE; UPDATE queue_items SET state = state WHERE qitem_id = 'other'");
      process.stdout.write("locked\\n");
      setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);`;
    const child = spawn(process.execPath, ["-e", script, db], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    const exited: Promise<number | null> = new Promise((resolve) => { child.once("exit", resolve); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once("data", () => { resolve(); });
        child.once("error", reject);
        child.once("exit", (code) => { reject(new Error(`lock fixture exited before readiness: ${String(code)}`)); });
      });
      claimHarnessSliceQitem(db, root);
      const code = await exited;
      expect(code).toBe(0);
      expect(read(db)).toEqual([
        { qitem_id: "other", state: "pending", claimed_at: null },
        { qitem_id: "qitem-1", state: "in-progress", claimed_at: CLAIMED_SLICE_QITEM_AT },
      ]);
    } finally { if (child.exitCode === null) child.kill(); }
  }, 10000);

  it("refuses unless exactly one slice qitem exists, and writes nothing", () => {
    const none = makeDb(root, [["qitem-other", "some other item", "pending"]]);
    expect(() => { claimHarnessSliceQitem(none, root); }).toThrow(/exactly one/);
    expect(read(none)).toEqual([{ qitem_id: "qitem-other", state: "pending", claimed_at: null }]);
    rmSync(none);
    const two = makeDb(root, [["a", HARNESS_QITEM_SUMMARY, "pending"], ["b", HARNESS_QITEM_SUMMARY, "pending"]]);
    expect(() => { claimHarnessSliceQitem(two, root); }).toThrow(/exactly one/);
    expect(read(two).every((r) => r["state"] === "pending")).toBe(true);
  });

  it("refuses a qitem that is not pending, and leaves it as it was", () => {
    const db = makeDb(root, [["qitem-1", HARNESS_QITEM_SUMMARY, "done"]]);
    expect(() => { claimHarnessSliceQitem(db, root); }).toThrow(/not pending/);
    expect(read(db)).toEqual([{ qitem_id: "qitem-1", state: "done", claimed_at: null }]);
  });

  it("refuses a database outside the scaffold, or reached through a link, and leaves it intact", () => {
    const outsideRoot = mkdtempSync(join(tmpdir(), "b5qy1-out-"));
    try {
      const outside = makeDb(outsideRoot, [["qitem-out", HARNESS_QITEM_SUMMARY, "pending"]]);
      expect(() => { claimHarnessSliceQitem(outside, root); }).toThrow(/outside the scaffold|the database/);
      const linked = join(root, "linked.db");
      symlinkSync(outside, linked);
      expect(() => { claimHarnessSliceQitem(linked, root); }).toThrow(/outside the scaffold|the database/);
      expect(read(outside)).toEqual([{ qitem_id: "qitem-out", state: "pending", claimed_at: null }]);
    } finally { rmSync(outsideRoot, { recursive: true, force: true }); }
  });

  it("startTuiHarness refuses claimSliceQitem without a projectFixture or sliceQitem, or not true, before it starts anything", async () => {
    await expect(startTuiHarness({ cols: 80, rows: 24, claimSliceQitem: true })).rejects.toThrow(/claimSliceQitem needs a projectFixture and sliceQitem/);
    await expect(startTuiHarness({ cols: 80, rows: 24, projectFixture: "harness-project", claimSliceQitem: true })).rejects.toThrow(/claimSliceQitem needs a projectFixture and sliceQitem/);
    await expect(startTuiHarnessUnchecked({ cols: 80, rows: 24, projectFixture: "harness-project", sliceQitem: true, claimSliceQitem: "yes" })).rejects.toThrow(TuiHarnessRefused);
  });
});
