import { it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db/connection.js";
import { createDaemon } from "../src/startup.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { must } from "./helpers/must.js";

it("uses the current Codex seat home even when the shared home has a conflicting thread", async () => {
  const fixture = process.env["OPENRIG_HOME"];
  const privateHome = os.homedir();
  const realTmp = fs.realpathSync(os.tmpdir());
  if (!fixture || !fs.realpathSync(fixture).startsWith(path.join(realTmp, ".openrig-test-fixture-home-")) || !fs.existsSync(path.join(fixture, ".openrig-fixture")) || !fs.realpathSync(privateHome).startsWith(realTmp)) throw new Error("private homes required");
  const prior = process.env["CODEX_HOME"];
  delete process.env["CODEX_HOME"];
  const name = sessionName("dev-codex@qa-conversation");
  const seatHome = codexSeatHomePath(fixture, name);
  const sharedHome = path.join(privateHome, ".codex");
  fs.mkdirSync(seatHome, { recursive: true });
  fs.mkdirSync(sharedHome, { recursive: true });
  const record = path.join(seatHome, "rollout.jsonl");
  fs.writeFileSync(record, "1234567");
  const populate = (dir: string, rollout: string) => {
    const db = createDb(path.join(dir, "state_5.sqlite"));
    try {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
      db.prepare("INSERT INTO threads VALUES (?,?)").run("qa-thread", rollout);
    } finally { db.close(); }
  };
  populate(seatHome, record);
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  try {
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    const rig = daemon.deps.rigRepo.createRig("qa-conversation");
    const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("dev.codex"), { runtime: "codex" });
    const current = daemon.deps.sessionRegistry.registerSession(node.id, name);
    forceSessionStatus(daemon.deps.sessionRegistry, current.id, "running");
    daemon.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("qa-thread", current.id);
    const read = async () => {
      const res = await must(daemon).app.request(`/api/rigs/${rig.id}/nodes`);
      return (await res.json() as { conversationSize: unknown }[])[0]?.conversationSize;
    };
    expect(await read()).toEqual({ state: "known", bytes: 7 });
    const health = await daemon.app.request("/api/health");
    const body = await health.json() as { coverage: { source: string; reason?: string }[] };
    expect(body.coverage.find(row => row.source === "seat-conversation-size")?.reason).toContain("7 bytes");
    const otherRecord = path.join(sharedHome, "other.jsonl");
    fs.writeFileSync(otherRecord, "different shared data");
    populate(sharedHome, otherRecord);
    expect(await read()).toEqual({ state: "known", bytes: 7 });
    forceSessionStatus(daemon.deps.sessionRegistry, current.id, "exited");
    const claimed = daemon.deps.sessionRegistry.registerClaimedSession(node.id, name);
    daemon.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("qa-thread", claimed.id);
    expect(await read()).toEqual({ state: "unknown", reason: "no record path" });
  } finally {
    daemon?.db.close();
    if (prior === undefined) delete process.env["CODEX_HOME"];
    else process.env["CODEX_HOME"] = prior;
    // The test harness owns and removes both private fixture homes.
  }
});

it("does not assign a predecessor Pi sidecar to a fresh session", async () => {
  const fixture = process.env["OPENRIG_HOME"];
  const realTmp = fs.realpathSync(os.tmpdir());
  if (!fixture || !fs.realpathSync(fixture).startsWith(path.join(realTmp, ".openrig-test-fixture-home-")) || !fs.existsSync(path.join(fixture, ".openrig-fixture"))) throw new Error("private fixture required");
  const dir = fs.mkdtempSync(path.join(fixture, "qa-pi-size-"));
  const name = sessionName("dev-pi@qa-conversation");
  const sidecar = path.join(fixture, "state", "pi", name, "runner-state.json");
  const record = path.join(dir, "old.jsonl");
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  fs.writeFileSync(record, "old-data");
  fs.writeFileSync(sidecar, JSON.stringify({ ready: true, launchId: "old-launch", updatedAt: "2020-01-01T00:00:00.000Z", sessionFile: record }));
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  try {
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    const rig = daemon.deps.rigRepo.createRig("qa-conversation");
    const node = daemon.deps.rigRepo.addNode(rig.id, logicalId("dev.pi"), { runtime: "pi" });
    const prior = daemon.deps.sessionRegistry.registerSession(node.id, name);
    forceSessionStatus(daemon.deps.sessionRegistry, prior.id, "running");
    daemon.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'scrape' WHERE id = ?").run(record, prior.id);
    const read = async () => {
      const res = await must(daemon).app.request(`/api/rigs/${rig.id}/nodes`);
      return (await res.json() as { conversationSize: { state: string; bytes?: number } }[])[0]?.conversationSize;
    };
    expect(await read()).toEqual({ state: "known", bytes: 8 });
    forceSessionStatus(daemon.deps.sessionRegistry, prior.id, "exited");
    const current = daemon.deps.sessionRegistry.registerSession(node.id, name, "fresh", undefined, true);
    forceSessionStatus(daemon.deps.sessionRegistry, current.id, "running");
    expect(current.id).not.toBe(prior.id);
    expect((await read())?.state).toBe("unknown");
    const health = await daemon.app.request("/api/health");
    const body = await health.json() as { coverage: { source: string; reason?: string }[] };
    expect(body.coverage.find(row => row.source === "seat-conversation-size")?.reason).toContain("unknown");
    // Adoption derives its token from the same name-keyed sidecar, so it is not independent proof.
    daemon.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'adoption' WHERE id = ?").run(record, current.id);
    expect((await read())?.state).toBe("unknown");
    daemon.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'scrape' WHERE id = ?").run(path.join(dir, "different.jsonl"), current.id);
    expect((await read())?.state).toBe("unknown");
    daemon.db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run(record, current.id);
    expect(await read()).toEqual({ state: "known", bytes: 8 });
  } finally {
    daemon?.db.close();
    // The test harness owns and removes the private fixture home.
  }
});
