// @gate-subprocess-targets: packages/cli/src/index.ts, packages/daemon/src/index.ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { type HermeticScaffold } from "./helpers/hermetic-env.js";
import { installTrustedScenario, prepareTrustedHermeticEnv } from "./helpers/trusted-scaffold.js";
import { runRig, spawnScenarioDaemon, type ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

// OF-36: every command a message about an unusable saved startup context names is typed through a real POSIX shell
// against a scratch daemon (own OPENRIG_HOME, ephemeral port, private hc core; never port 7433 or ~/.openrig), on
// the stub runtime, and the command line is taken from the message's own output. Messages covered: restore's pre-restore
// refusal and restore-check's blocker (saved_startup_context_unusable, both scopes of spec), a listed seat's refusal
// (seat scope, spec route), `rig seat launch`'s wrong-shape advice (N-C2 rewritten), and the N6 spec-gone refusal.
const here = dirname(fileURLToPath(import.meta.url));
const rigBin = resolve(here, "../../cli/dist/bin-wrapper.js");
const topology = resolve(here, "../../test-system/scenarios/dev-pair-stub.yaml");
const HC = findHc() !== null;
const rigName = "dev-pair-stub";
const impl = `dev-impl@${rigName}`;

// workspaces-rorc: every process bound here is a KILL CEILING at the shared load cap, like the file's other rows and the waits of the whole suite (a loaded host used to kill `rig up`
// at a fixed 180 s and report it as a failed command: `{"code":1}` with empty output). `timedOut` says it was the bound.
function sh(line: string, env: Record<string, string | undefined>): Promise<{ code: number; stdout: string; stderr: string; timedOut?: true }> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
  const script = `rig() { node ${JSON.stringify(rigBin)} "$@"; }\n${line}`;
  return new Promise((res) => execFile("sh", ["-c", script], { env: clean, timeout: 180_000 * MAX_LOAD_SCALE, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    res({ code: err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0, stdout, stderr, ...(err && (err as { killed?: boolean }).killed ? { timedOut: true as const } : {}) });
  }));
}

function useRig(opts: { recordSpec: boolean }) {
  const ctx: { core?: HcScratch; scaffold?: HermeticScaffold; daemon?: ScenarioDaemon } = {};
  const rig = (args: string[], t = 180_000 * MAX_LOAD_SCALE) => runRig(args, must(ctx.daemon).readEnv, rigBin, t);
  const run = (line: string) => sh(line, must(ctx.daemon).readEnv);
  const sql = <T = unknown>(statement: string, ...params: unknown[]): T[] => {
    const d = new Database(join(must(ctx.scaffold).stateDir, "scenario.db"));
    try {
      const st = d.prepare(statement);
      return st.reader ? st.all(...params) as T[] : (st.run(...params), []);
    } finally { d.close(); }
  };
  const node = (logicalId: string) => `(SELECT id FROM nodes WHERE logical_id = '${logicalId}')`;
  const corrupt = (column: string, value: string) => sql(`UPDATE node_startup_context SET ${column} = ? WHERE node_id = ${node("dev.impl")}`, value);
  const policyFresh = (logicalId: string) => sql(`UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ${node(logicalId)}`);
  const snapshotCount = () => must(sql<{ n: number }>("SELECT count(*) AS n FROM snapshots")[0]).n;
  const storedReadsOk = async () => (await rig(["seat", "launch", impl, "--fresh", "--stop", "--startup-from", "stored", "--reason", "again", "--json"])).code === 0;
  const seatStatuses = async () => {
    const ps = await rig(["ps", "--nodes", "--rig", rigName, "--json"]);
    return Object.fromEntries((JSON.parse(ps.stdout) as { logicalId: string; sessionStatus: string }[]).map((s) => [s.logicalId, s.sessionStatus]));
  };
  beforeAll(async () => {
    ctx.core = startHcScratch();
    ctx.scaffold = prepareTrustedHermeticEnv({ baseEnv: { PATH: process.env["PATH"], TERM: "xterm-256color", SHELL: "/bin/bash" } });
    // The daemon and its CLI find the seat host by these, as a daemon finds it in production.
    Object.assign(ctx.scaffold.env, { HC_SESSION: ctx.core.session, XDG_RUNTIME_DIR: ctx.core.env["XDG_RUNTIME_DIR"], HC_SOCKET: ctx.core.socketPath });
    ctx.daemon = await spawnScenarioDaemon(ctx.scaffold, { rigBin });
    const cwd = join(ctx.scaffold.root, "project");
    mkdirSync(cwd);
    const up = await rig(["up", installTrustedScenario(ctx.scaffold, topology), "--cwd", cwd, "--json", "--yes"]);
    expect(up.code, JSON.stringify(up)).toBe(0);
    if (!opts.recordSpec) sql("UPDATE rigs SET spec_source_path = NULL WHERE name = ?", rigName);
  }, 200_000 * MAX_LOAD_SCALE);
  afterAll(async () => {
    try { await rig(["down", rigName, "--json", "--force"]); } finally {
      try { await ctx.daemon?.stop(); ctx.scaffold?.cleanup(); } finally { ctx.core?.cleanup(); }
    }
  }, 60_000 * MAX_LOAD_SCALE);
  return { ctx, rig, run, sql, corrupt, policyFresh, snapshotCount, storedReadsOk, seatStatuses };
}

const BAD_ACTION = JSON.stringify([{ type: "x" }]);

// OF-36 Q1: `rig down` snapshots the rig even when the seat's context is not JSON (no copy for that seat, and a
// warning, so it exits 2), so the advice names the same route for both kinds of damage.
const DAMAGE = [
  { kind: "wrong shape", column: "startup_actions_json", value: BAD_ACTION, downExit: 0 },
  { kind: "not JSON", column: "resolved_files_json", value: "{not json", downExit: 0 },
] as const;

async function adviseAndDown(t: ReturnType<typeof useRig>, downExit: number, column = "") {
  const refused = await t.rig(["seat", "launch", impl, "--fresh", "--stop", "--reason", "probe"]);
  const text = `${refused.stderr}\n${refused.stdout}`;
  expect(refused.code).not.toBe(0);
  // OF-123: the advice names the rig by id (`rig down <id>` accepts one; a shared name would halt as ambiguous).
  const down = /rig down [A-Za-z0-9_-]+(?=,)/.exec(text);
  const up = /rig up '[^']*' --existing --fresh '[^']*' --startup-from stored/.exec(text);
  expect(down && up, text).toBeTruthy();
  const downRan = await t.run(`${must(down)[0]} --json`);
  expect(downRan.code, downRan.stdout + downRan.stderr).toBe(downExit);
  const teardown = JSON.parse(downRan.stdout) as { snapshotId: string | null; errors: string[]; warnings?: string[] };
  expect(teardown.snapshotId, "rig down snapshotted the rig").toBeTruthy();
  expect(teardown.errors).toEqual([]);
  if (column === "resolved_files_json") expect((teardown.warnings ?? []).join("\n")).toContain("holds no copy of dev.impl's saved startup context: a column of it is not JSON");
  return must(up)[0];
}

for (const damage of DAMAGE) {
  describe.runIf(HC).concurrent(`OF-36 rig seat launch's advice, ${damage.kind}, no spec, with a snapshot taken before the break: the named rig down + rig up heals`, () => {
    const t = useRig({ recordSpec: false });
    it("typed from the refusal", async () => {
      const before = await t.rig(["snapshot", (must(t.sql<{ id: string }>("SELECT id FROM rigs WHERE name = ?", rigName)[0])).id]);
      expect(before.code, JSON.stringify(before)).toBe(0);
      expect(t.snapshotCount(), "positive control: a snapshot exists before the break").toBeGreaterThan(0);
      t.corrupt(damage.column, damage.value);

      const up = await adviseAndDown(t, damage.downExit, damage.column);
      const ran = await t.run(`${up} --json`);
      const nodes = (JSON.parse(ran.stdout) as { nodes: { logicalId: string; status: string; startupSource?: { snapshotId?: string } }[] }).nodes;
      const seat = must(nodes.find((n) => n.logicalId === "dev.impl"));
      expect(seat.status, ran.stdout).toBe("fresh-primed");
      expect(seat.startupSource, "replayed another snapshot's copy than rig down's").toMatchObject({ kind: "snapshot", reason: "saved_context_unreadable" });
      expect(seat.startupSource?.snapshotId, ran.stdout).toBeTruthy();
      expect(await t.storedReadsOk(), "the stored launch is no longer refused").toBe(true);
    }, 400_000 * MAX_LOAD_SCALE);
  });

  describe.runIf(HC).concurrent(`OF-36 rig seat launch's advice, ${damage.kind}, no spec, no snapshot before the break: the named rig up refuses only this seat`, () => {
    const t = useRig({ recordSpec: false });
    it("typed from the refusal", async () => {
      expect(t.snapshotCount(), "control: no snapshot was taken before the break").toBe(0);
      t.corrupt(damage.column, damage.value);
      const up = await adviseAndDown(t, damage.downExit, damage.column);
      const ran = await t.run(`${up} --json`);
      const seat = must((JSON.parse(ran.stdout) as { nodes: { logicalId: string; status: string; error?: string }[] }).nodes.find((n) => n.logicalId === "dev.impl"));
      expect(seat.status, ran.stdout).toBe("failed");
      expect(seat.error).toMatch(/^Fresh start refused: dev\.impl: no snapshot of this rig holds a readable copy of its startup files/);
      expect((await t.seatStatuses())["dev.impl"], "nothing was started for the seat").not.toBe("running");
    }, 400_000 * MAX_LOAD_SCALE);
  });
}

for (const recordSpec of [false, true]) {
  describe.runIf(HC).concurrent(`OF-36 a plain rig up --existing, ${recordSpec ? "spec recorded" : "no spec"}, no usable copy: refused before it starts anything; restore-check says the same; the named remedy`, () => {
    const t = useRig({ recordSpec });
    it("typed from the check and the refusal", async () => {
      t.policyFresh("dev.impl");
      t.policyFresh("dev.qa");
      t.corrupt("resolved_files_json", "{}");
      expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);

      const check = await t.rig(["restore-check", "--rig", rigName, "--full", "--json"]);
      const pre = must((JSON.parse(check.stdout) as { checks: { check: string; status: string; evidence: string; remediation: string }[] }).checks
        .find((c) => c.check === `rig.${rigName}.restore-preconditions`));
      expect(pre.status, check.stdout).toBe("red");
      expect(pre.evidence).toContain("saved_startup_context_unusable: dev.impl: no snapshot of this rig holds a readable copy of its startup files");

      const up = await t.run(`rig up '${rigName}' --existing --json`);
      expect(up.code, "refused").not.toBe(0);
      const upText = `${up.stdout}\n${up.stderr}`;
      expect(upText).toContain("pre_restore_validation_failed");
      const message = /dev\.impl: no snapshot of this rig holds a readable copy[^"]*?Restore would start this seat fresh, so it starts nothing\./.exec(upText)?.[0];
      expect(message, upText).toBeTruthy();
      expect(pre.evidence, "the check prints restore's own refusal").toContain(must(message));
      const statuses = await t.seatStatuses();
      expect([statuses["dev.impl"], statuses["dev.qa"]], "nothing was started").not.toContain("running");

      const remedy = /rig up '[^']*' --existing --fresh '[^']*'/.exec(pre.remediation);
      expect(remedy, pre.remediation).toBeTruthy();
      const ran = await t.run(`${must(remedy)[0]} --json`);
      const nodes = (JSON.parse(ran.stdout) as { nodes: { logicalId: string; status: string; error?: string }[] }).nodes;
      const seat = must(nodes.find((n) => n.logicalId === "dev.impl"));
      expect(must(nodes.find((n) => n.logicalId === "dev.qa")).status, "the other seat is restored").toBe("fresh-primed");
      if (recordSpec) {
        expect(pre.remediation).toContain("Start this seat from the rig's recorded spec instead");
        expect(seat.status, ran.stdout).toBe("fresh-primed");
        expect(await t.storedReadsOk(), "the spec re-read saved a readable context").toBe(true);
      } else {
        expect(pre.remediation).toContain("This rig records no spec source");
        expect(seat.status, ran.stdout).toBe("failed");
        expect(seat.error).toMatch(/^Fresh start refused: /);
        expect((await t.seatStatuses())["dev.impl"]).not.toBe("running");
      }
    }, 400_000 * MAX_LOAD_SCALE);
  });
}

describe.runIf(HC).concurrent("OF-36 a listed seat, spec recorded, --startup-from stored, no usable copy: the named rig seat launch --fresh heals", () => {
  const t = useRig({ recordSpec: true });
  it("typed from the seat's refusal", async () => {
    // The sibling must come back running: `rig seat launch` refuses on the transport probe when the seat host cannot
    // be asked, as it does for any fresh launch (Sparky, 381d1b16).
    t.policyFresh("dev.qa");
    t.corrupt("resolved_files_json", "{}");
    expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);
    const up = await t.run(`rig up '${rigName}' --existing --fresh dev.impl --startup-from stored --json`);
    const seat = must((JSON.parse(up.stdout) as { nodes: { logicalId: string; status: string; error?: string }[] }).nodes.find((n) => n.logicalId === "dev.impl"));
    expect(seat.status, up.stdout).toBe("failed");
    const named = seat.error?.match(/rig seat launch '[^']*' --fresh --reason "<why>"/);
    expect(named, seat.error).toBeTruthy();

    const ran = await t.run(must(named)[0].replace("<why>", "of36-probe") + " --json");
    expect(ran.code, JSON.stringify(ran)).toBe(0);
    expect(await t.storedReadsOk(), "the spec re-read saved a readable context").toBe(true);
  }, 400_000 * MAX_LOAD_SCALE);
});

describe.runIf(HC).concurrent("N-C2 N6: the recorded spec is gone and the saved row cannot be used: the refusal does not offer --startup-from stored", () => {
  const t = useRig({ recordSpec: true });
  it("typed", async () => {
    t.corrupt("startup_actions_json", BAD_ACTION);
    t.sql("UPDATE rigs SET spec_source_path = '/nonexistent-of36-n6/rig.yaml' WHERE name = ?", rigName);
    const refused = await t.rig(["seat", "launch", impl, "--fresh", "--stop", "--reason", "probe"]);
    const text = `${refused.stderr}\n${refused.stdout}`;
    expect(refused.code).not.toBe(0);
    expect(text).toContain("no longer exists");
    expect(text).toContain("so rig seat launch --fresh --startup-from stored is refused too.");
    expect(text).not.toContain("or run again with --startup-from stored");
    // The sentence is true: the stored launch is refused.
    const stored = await t.rig(["seat", "launch", impl, "--fresh", "--stop", "--startup-from", "stored", "--reason", "probe", "--json"]);
    expect(stored.code, JSON.stringify(stored)).not.toBe(0);
    expect((await t.seatStatuses())["dev.impl"], "the refusals stopped nothing").toBe("running");
  }, 400_000 * MAX_LOAD_SCALE);
});

// OF-36 Q2 (Jim, 2026-10-20): `--startup-from snapshot:<id>`, typed from the advice that names it.
describe.runIf(HC).concurrent("OF-36 Q2 the advice's snapshot route: rig seat launch --fresh --stop --startup-from snapshot:<id> heals only this seat", () => {
  const t = useRig({ recordSpec: false });
  it("typed from the refusal", async () => {
    const snap = await t.rig(["snapshot", (must(t.sql<{ id: string }>("SELECT id FROM rigs WHERE name = ?", rigName)[0])).id]);
    expect(snap.code, JSON.stringify(snap)).toBe(0);
    t.corrupt("startup_actions_json", BAD_ACTION);
    const refused = await t.rig(["seat", "launch", impl, "--fresh", "--stop", "--reason", "probe"]);
    const text = `${refused.stderr}\n${refused.stdout}`;
    const named = /rig seat launch '[^']*' --fresh --stop --startup-from snapshot:[A-Za-z0-9_-]+ --reason "<why>"/.exec(text);
    expect(named, text).toBeTruthy();

    const ran = await t.run(must(named)[0].replace("<why>", "of36-q2") + " --json");
    expect(ran.code, JSON.stringify(ran)).toBe(0);
    expect(await t.storedReadsOk(), "the row is readable again").toBe(true);
    expect((await t.seatStatuses())["dev.qa"], "the sibling kept running").toBe("running");
  }, 400_000 * MAX_LOAD_SCALE);
});

describe.runIf(HC).concurrent("OF-36 Q2 rig up --existing --fresh <seat> --startup-from snapshot:<id>, and the refusals", () => {
  const t = useRig({ recordSpec: false });
  it("typed", async () => {
    const bad = await t.run(`rig seat launch '${impl}' --fresh --stop --startup-from snapshot: --reason x --json`);
    expect(bad.code).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain("--startup-from takes spec, stored or snapshot:<snapshot-id>");

    const id = (must(t.sql<{ id: string }>("SELECT id FROM rigs WHERE name = ?", rigName)[0])).id;
    expect((await t.rig(["snapshot", id])).code).toBe(0);
    const s1 = must(t.sql<{ id: string }>("SELECT id FROM snapshots ORDER BY rowid DESC LIMIT 1")[0]).id;
    t.corrupt("projection_entries_json", "{}");
    const missing = await t.run(`rig seat launch '${impl}' --fresh --stop --startup-from snapshot:01NOSUCHSNAPSHOT --reason x --json`);
    expect(missing.code).not.toBe(0);
    expect(missing.stdout + missing.stderr).toContain("Snapshot 01NOSUCHSNAPSHOT does not exist.");
    expect((await t.seatStatuses())["dev.impl"], "the refusal stopped nothing").toBe("running");

    expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);
    const up = await t.run(`rig up '${rigName}' --existing --fresh dev.impl --startup-from snapshot:${s1} --json`);
    const seat = must((JSON.parse(up.stdout) as { nodes: { logicalId: string; status: string; startupSource?: unknown }[] }).nodes.find((n) => n.logicalId === "dev.impl"));
    expect(seat.status, up.stdout).toBe("fresh-primed");
    expect(seat.startupSource).toEqual({ kind: "snapshot", reason: "requested", snapshotId: s1 });
    expect(await t.storedReadsOk()).toBe(true);
  }, 400_000 * MAX_LOAD_SCALE);
});

// Review F1 (4728c079): every route restore-check's remediation names for a listed seat restore would refuse, typed.
describe.runIf(HC).concurrent("OF-36 F1 no spec, no usable copy: the check does not offer leaving the seat out; the routes it names hold", () => {
  const t = useRig({ recordSpec: false });
  it("typed from the check", async () => {
    t.policyFresh("dev.impl");
    t.policyFresh("dev.qa");
    t.corrupt("resolved_files_json", "{}");
    expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);
    const check = await t.rig(["restore-check", "--rig", rigName, "--fresh", "dev.impl", "--full", "--json"]);
    const pre = must((JSON.parse(check.stdout) as { checks: { check: string; status: string; remediation: string }[] }).checks.find((c) => c.check === `rig.${rigName}.restore-preconditions`));
    expect(pre.status, check.stdout).toBe("red");
    expect(pre.remediation).not.toContain("leave dev.impl out of --fresh");
    expect(pre.remediation).toContain("Leaving dev.impl out of --fresh does not help");

    // "does not help": the restore with the seat left out is refused as a whole.
    const leftOut = await t.run(`rig up '${rigName}' --existing --json`);
    expect(leftOut.code).not.toBe(0);
    expect(leftOut.stdout + leftOut.stderr).toContain("pre_restore_validation_failed");
    // "as it is restores the other seats and starts nothing for dev.impl".
    const asIs = await t.run(`rig up '${rigName}' --existing --fresh dev.impl --json`);
    const nodes = (JSON.parse(asIs.stdout) as { nodes: { logicalId: string; status: string }[] }).nodes;
    expect(must(nodes.find((n) => n.logicalId === "dev.qa")).status, asIs.stdout).toBe("fresh-primed");
    expect(must(nodes.find((n) => n.logicalId === "dev.impl")).status).toBe("failed");
    expect((await t.seatStatuses())["dev.impl"]).not.toBe("running");
  }, 400_000 * MAX_LOAD_SCALE);
});

for (const route of ["snapshot", "leave-out"] as const) {
  describe.runIf(HC).concurrent(`OF-36 F1 spec gone, a usable older copy: the check's ${route} route starts the seat`, () => {
    const t = useRig({ recordSpec: true });
    it("typed from the check", async () => {
      t.policyFresh("dev.impl");
      t.policyFresh("dev.qa");
      expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);
      t.sql("UPDATE rigs SET spec_source_path = '/nonexistent-of36-f1/rig.yaml' WHERE name = ?", rigName);
      const check = await t.rig(["restore-check", "--rig", rigName, "--fresh", "dev.impl", "--full", "--json"]);
      const pre = must((JSON.parse(check.stdout) as { checks: { check: string; status: string; remediation: string }[] }).checks.find((c) => c.check === `rig.${rigName}.restore-preconditions`));
      expect(pre.status, check.stdout).toBe("red");
      const snapshotRoute = /rig up '[^']*' --existing --fresh '[^']*' --startup-from snapshot:[A-Za-z0-9_-]+/.exec(pre.remediation);
      expect(snapshotRoute, pre.remediation).toBeTruthy();
      expect(pre.remediation).toContain("leave dev.impl out of --fresh");

      const line = route === "snapshot" ? must(snapshotRoute)[0] : `rig up '${rigName}' --existing`;
      const ran = await t.run(`${line} --json`);
      const seat = must((JSON.parse(ran.stdout) as { nodes: { logicalId: string; status: string }[] }).nodes.find((n) => n.logicalId === "dev.impl"));
      expect(seat.status, ran.stdout).toBe("fresh-primed");
    }, 400_000 * MAX_LOAD_SCALE);
  });
}

// Re-check G1 (5ffd9b97): a restore run with --startup-from snapshot:<id> must not hand that id to another seat unless
// the snapshot holds a copy that seat can use. dev.qa stops awaiting a decision (the stub has no resume token).
for (const qaCopy of ["broken", "usable"] as const) {
  describe.runIf(HC).concurrent(`OF-36 G1 --startup-from snapshot:<id>, dev.qa's copy in that snapshot is ${qaCopy}: the command printed for dev.qa holds`, () => {
    const t = useRig({ recordSpec: false });
    it("typed from dev.qa's restore error", async () => {
      t.policyFresh("dev.impl");
      const id = (must(t.sql<{ id: string }>("SELECT id FROM rigs WHERE name = ?", rigName)[0])).id;
      expect((await t.rig(["snapshot", id])).code).toBe(0);
      const s = must(t.sql<{ id: string; data: string }>("SELECT id, data FROM snapshots ORDER BY rowid DESC LIMIT 1")[0]);
      if (qaCopy === "broken") {
        const data = JSON.parse(s.data) as {
          nodes: { id: string; logicalId: string }[];
          nodeStartupContext: Record<string, { resolvedStartupFiles: unknown }>;
        };
        const qaNode = must(data.nodes.find((n) => n.logicalId === "dev.qa"));
        must(data.nodeStartupContext[qaNode.id]).resolvedStartupFiles = {};
        t.sql("UPDATE snapshots SET data = ? WHERE id = ?", JSON.stringify(data), s.id);
      }
      expect((await t.rig(["down", rigName, "--json"])).code).toBe(0);
      const up = await t.run(`rig up '${rigName}' --existing --fresh dev.impl --startup-from snapshot:${s.id} --json`);
      const qa = must((JSON.parse(up.stdout) as { nodes: { logicalId: string; status: string; error?: string }[] }).nodes.find((n) => n.logicalId === "dev.qa"));
      expect(qa.status, up.stdout).toBe("awaiting-decision");
      const named = qa.error?.match(/rig seat launch '[^']*' --fresh( --startup-from \S+)? --reason "<why>"/);
      expect(named, qa.error).toBeTruthy();
      if (qaCopy === "broken") expect(must(named)[0]).not.toContain("snapshot:");
      else expect(must(named)[0]).toContain(`--startup-from snapshot:${s.id}`);
      const ran = await t.run(must(named)[0].replace("<why>", "of36-g1") + " --json");
      expect(ran.code, JSON.stringify(ran)).toBe(0);
    }, 400_000 * MAX_LOAD_SCALE);
  });
}
