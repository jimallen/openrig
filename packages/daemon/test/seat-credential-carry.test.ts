// workspaces-8en0 §4 and §9.7: the seat credential reaches the processes that act for the seat, and never a typed line. One row per carrier
// that rebuilds a child's environment: Claude's managed launch (env -i) and Pi's deny-by-default child env.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { composeClaudeManagedLaunch } from "../src/adapters/sqlite-claude-managed-launch.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { buildPiChildEnv } from "../src/adapters/pi-runner-protocol.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const CRED = `orseat1_${"c".repeat(43)}`;
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) must(cleanup.pop())(); });

describe("workspaces-8en0: Claude's managed launch (env -i) forwards the seat credential by reference", () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "8en0-managed-"));
    cleanup.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const cwd = path.join(root, "seat"); const bin = path.join(root, "bin"); const home = path.join(root, "home");
    for (const dir of [cwd, bin, home]) fs.mkdirSync(dir, { recursive: true });
    const executable = path.join(bin, "claude");
    fs.writeFileSync(executable, `#!${process.execPath}
if (process.argv.includes('--help')) { console.log('--permission-mode <mode> (choices: "acceptEdits", "default")'); process.exit(0); }
console.log(JSON.stringify({ credential: process.env.OPENRIG_SEAT_CREDENTIAL ?? null, actor: process.env.BEADS_ACTOR ?? null }));\n`);
    fs.chmodSync(executable, 0o700);
    const db = createFullTestDb(); cleanup.push(() => db.close());
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const node = rigRepo.addNode(rigRepo.createRig("r").id, mintLogicalId("dev"), { runtime: "claude-code", cwd });
    const managed = composeClaudeManagedLaunch(db, { PATH: bin, HOME: home }, {}, () => [], createNodeCliProbe());
    return { managed, node };
  }

  it("the launched Claude receives the credential its pane shell holds, and the typed command never contains the value", async () => {
    const f = fixture();
    const prepared = await f.managed.prepare({ nodeId: f.node.id }, "acceptEdits");
    const command = prepared.command([]);
    expect(command).not.toContain(CRED);
    expect(command).toContain('"OPENRIG_SEAT_CREDENTIAL=${OPENRIG_SEAT_CREDENTIAL-}"');
    const out: unknown = JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", OPENRIG_SEAT_CREDENTIAL: CRED, BEADS_ACTOR: "seat@rig" } }));
    expect(out).toEqual({ credential: CRED, actor: "seat@rig" });
  });
});

describe("workspaces-8en0: Pi's child env keeps the seat credential (an allowlist)", () => {
  it("passes OPENRIG_SEAT_CREDENTIAL and still drops an unlisted OPENRIG_ name", () => {
    const env = buildPiChildEnv({ OPENRIG_SEAT_CREDENTIAL: CRED, OPENRIG_NODE_ID: "n", OPENRIG_SOME_SETTING: "x", PATH: "/bin" }, { agentDir: "/a", sessionsDir: "/s" });
    expect(env["OPENRIG_SEAT_CREDENTIAL"]).toBe(CRED);
    expect(env["OPENRIG_NODE_ID"]).toBe("n");
    expect(env).not.toHaveProperty("OPENRIG_SOME_SETTING");
  });
});
