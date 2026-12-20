import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { DEFAULT_CONFIG_PATH } from "../src/adapters/node-settings-file.js";
import { admitSeat } from "../src/domain/seat-tasks/seat-admission.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.9 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_900) });

it("startup selects the tracker and representation sources from the current setting", async () => {
  vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
  try {
    const { deps } = daemon;
    const admission = deps.seatAdmission;
    const representation = deps.seatRepresentation;
    if (!admission || !representation || !deps.queueRepo) throw new Error("startup did not wire seat-task ports");
    const rig = deps.rigRepo.createRig("task-rig");
    const seat = { rigName: "task-rig", logicalId: logicalId("dev.impl"), sessionName: "dev-impl@task-rig" };
    for (const [id, name] of [["dev.impl", seat.sessionName], ["dev.queue", "dev-queue@task-rig"]] as const) {
      const node = deps.rigRepo.addNode(rig.id, logicalId(id), { runtime: "terminal" });
      const session = deps.sessionRegistry.registerSession(node.id, sessionName(name));
      forceSessionStatus(deps.sessionRegistry, session.id, "running");
    }
    const item = await deps.queueRepo.create({ sourceSession: seat.sessionName, destinationSession: "dev-queue@task-rig", body: "queue control", nudge: false });
    const rows = async () => new Map((await representation.read("task-rig")).map((row) => [row.seat.sessionName, row.representation]));

    expect(admission.tracker()).toBeNull();
    expect(await admitSeat(seat, "task-closed", admission)).toMatchObject({ admitted: true, checkedBy: null });
    const off = await rows();
    expect(off.get(seat.sessionName)).toEqual({ state: "unknown", reasons: ["tracker not configured: queue rows only"] });
    expect(off.get("dev-queue@task-rig")).toEqual({ state: "represented", tasks: [{ source: "queue", ref: item.qitemId }] });

    const command = 'const a=process.argv.slice(1); process.stdout.write(JSON.stringify(a[0]==="dev-impl@task-rig" && a[1]==="task-rig" && a[2]==="dev.impl" ? ["task-open"] : []))';
    vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", JSON.stringify([process.execPath, "-e", command]));
    expect(await admitSeat(seat, "task-closed", admission)).toMatchObject({ admitted: false, code: "task_not_open" });
    expect(await admitSeat(seat, "task-open", admission)).toMatchObject({ admitted: true, checkedBy: "command" });
    expect(admission.tracker()?.source).toBe("command");
    const configured = await rows();
    expect(configured.get(seat.sessionName)).toEqual({ state: "represented", tasks: [{ source: "command", ref: "task-open" }] });
    expect(configured.get("dev-queue@task-rig")).toEqual({ state: "represented", tasks: [{ source: "queue", ref: item.qitemId }] });

    vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "");
    expect(admission.tracker()).toBeNull();
    expect((await rows()).get(seat.sessionName)).toEqual({ state: "unknown", reasons: ["tracker not configured: queue rows only"] });
  } finally {
    daemon.db.close();
    vi.unstubAllEnvs();
  }
}, 30_000);

it("fails admission closed and names the invalid reason in representation and notifier on a misconfigured OPENRIG_SEAT_TASKS_COMMAND env override (workspaces-8yqsc)", async () => {
  vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "not-json");
  vi.stubEnv("OPENRIG_SEAT_TASKS_PROMPT_MINUTES", "1");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
  try {
    const { deps } = daemon;
    const admission = deps.seatAdmission;
    const representation = deps.seatRepresentation;
    const notifier = deps.unrepresentedSeatPromptNotifier;
    if (!admission || !representation || !notifier || !deps.queueRepo) throw new Error("startup did not wire seat-task ports");
    const rig = deps.rigRepo.createRig("invalid-env-rig");
    const seat = { rigName: "invalid-env-rig", logicalId: logicalId("dev.impl"), sessionName: "dev-impl@invalid-env-rig" };
    const node = deps.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "terminal" });
    const session = deps.sessionRegistry.registerSession(node.id, sessionName(seat.sessionName));
    forceSessionStatus(deps.sessionRegistry, session.id, "running");
    forceStartupStatus(deps.sessionRegistry, session.id, "ready", "2026-01-01T00:00:00.000Z");

    expect(admission.tracker()?.source).toBe("command");
    const verdict = await admitSeat(seat, "task-open", admission);
    expect(verdict.admitted).toBe(false);
    if (verdict.admitted) throw new Error("expected invalid seat_tasks.command to refuse admission");
    expect(verdict.code).toBe("task_unknown");
    expect(verdict.message).toContain("JSON array of strings");
    const rows = new Map((await representation.read("invalid-env-rig")).map((row) => [row.seat.sessionName, row.representation]));
    const rep = rows.get(seat.sessionName);
    expect(rep?.state).toBe("unknown");
    if (rep?.state !== "unknown") throw new Error("expected unknown seat representation");
    expect(rep.reasons).toHaveLength(1);
    expect(rep.reasons[0]).toMatch(/^command: .*JSON array of strings/);

    warn.mockClear();
    await notifier.tick();
    expect(deps.queueRepo.list({ tag: "unrepresented-seat" })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[unrepresented-seat\] dev-impl@invalid-env-rig: .*command: .*JSON array of strings/));
  } finally {
    warn.mockRestore();
    daemon.contextMonitor.stop();
    daemon.eventLoopMonitor.stop();
    daemon.db.close();
    vi.unstubAllEnvs();
  }
}, 30_000);

it("fails admission closed and names the invalid reason in representation and notifier on a hand-edited invalid config.json seat_tasks.command (workspaces-8yqsc)", async () => {
  const previous = fs.existsSync(DEFAULT_CONFIG_PATH) ? fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8") : null;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  try {
    fs.mkdirSync(path.dirname(DEFAULT_CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(DEFAULT_CONFIG_PATH, JSON.stringify({ seatTasks: { command: '["relative/seat-tasks"]' } }), { encoding: "utf8", mode: 0o600 });
    vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "");
    vi.stubEnv("OPENRIG_SEAT_TASKS_PROMPT_MINUTES", "1");
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    const { deps } = daemon;
    const admission = deps.seatAdmission;
    const representation = deps.seatRepresentation;
    const notifier = deps.unrepresentedSeatPromptNotifier;
    if (!admission || !representation || !notifier || !deps.queueRepo) throw new Error("startup did not wire seat-task ports");
    const rig = deps.rigRepo.createRig("invalid-file-rig");
    const seat = { rigName: "invalid-file-rig", logicalId: logicalId("dev.impl"), sessionName: "dev-impl@invalid-file-rig" };
    const node = deps.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "terminal" });
    const session = deps.sessionRegistry.registerSession(node.id, sessionName(seat.sessionName));
    forceSessionStatus(deps.sessionRegistry, session.id, "running");
    forceStartupStatus(deps.sessionRegistry, session.id, "ready", "2026-01-01T00:00:00.000Z");

    expect(admission.tracker()?.source).toBe("command");
    const verdict = await admitSeat(seat, "task-open", admission);
    expect(verdict.admitted).toBe(false);
    if (verdict.admitted) throw new Error("expected invalid seat_tasks.command to refuse admission");
    expect(verdict.code).toBe("task_unknown");
    expect(verdict.message).toContain("absolute path");
    const rows = new Map((await representation.read("invalid-file-rig")).map((row) => [row.seat.sessionName, row.representation]));
    const rep = rows.get(seat.sessionName);
    expect(rep?.state).toBe("unknown");
    if (rep?.state !== "unknown") throw new Error("expected unknown seat representation");
    expect(rep.reasons).toHaveLength(1);
    expect(rep.reasons[0]).toMatch(/^command: .*absolute path/);

    warn.mockClear();
    await notifier.tick();
    expect(deps.queueRepo.list({ tag: "unrepresented-seat" })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[unrepresented-seat\] dev-impl@invalid-file-rig: .*command: .*absolute path/));
  } finally {
    warn.mockRestore();
    daemon?.contextMonitor.stop();
    daemon?.eventLoopMonitor.stop();
    daemon?.db.close();
    vi.unstubAllEnvs();
    if (previous === null) { if (fs.existsSync(DEFAULT_CONFIG_PATH)) fs.unlinkSync(DEFAULT_CONFIG_PATH); }
    else fs.writeFileSync(DEFAULT_CONFIG_PATH, previous, { encoding: "utf8", mode: 0o600 });
  }
}, 30_000);

it("fails admission closed and names the error when reading config.json throws in seatTasksCommand (workspaces-8yqsc N1)", async () => {
  const previous = fs.existsSync(DEFAULT_CONFIG_PATH) ? fs.readFileSync(DEFAULT_CONFIG_PATH, "utf8") : null;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
  let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
  try {
    vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "");
    vi.stubEnv("OPENRIG_SEAT_TASKS_PROMPT_MINUTES", "1");
    daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
    fs.mkdirSync(path.dirname(DEFAULT_CONFIG_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(DEFAULT_CONFIG_PATH, "{ not valid json", { encoding: "utf8", mode: 0o600 });
    const { deps } = daemon;
    const admission = deps.seatAdmission;
    const representation = deps.seatRepresentation;
    const notifier = deps.unrepresentedSeatPromptNotifier;
    if (!admission || !representation || !notifier || !deps.queueRepo) throw new Error("startup did not wire seat-task ports");
    const rig = deps.rigRepo.createRig("corrupt-cfg-rig");
    const seat = { rigName: "corrupt-cfg-rig", logicalId: logicalId("dev.impl"), sessionName: "dev-impl@corrupt-cfg-rig" };
    const node = deps.rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "terminal" });
    const session = deps.sessionRegistry.registerSession(node.id, sessionName(seat.sessionName));
    forceSessionStatus(deps.sessionRegistry, session.id, "running");
    forceStartupStatus(deps.sessionRegistry, session.id, "ready", "2026-01-01T00:00:00.000Z");

    expect(admission.tracker()?.source).toBe("command");
    const verdict = await admitSeat(seat, "task-open", admission);
    expect(verdict.admitted).toBe(false);
    if (verdict.admitted) throw new Error("expected corrupt config.json to refuse admission");
    expect(verdict.code).toBe("task_unknown");
    expect(verdict.message).toMatch(/config\.json|JSON|parse/i);
    const rows = new Map((await representation.read("corrupt-cfg-rig")).map((row) => [row.seat.sessionName, row.representation]));
    const rep = rows.get(seat.sessionName);
    expect(rep?.state).toBe("unknown");
    if (rep?.state !== "unknown") throw new Error("expected unknown seat representation");
    expect(rep.reasons).toHaveLength(1);
    expect(rep.reasons[0]).toMatch(/^command: /);

    warn.mockClear();
    await notifier.tick();
    expect(deps.queueRepo.list({ tag: "unrepresented-seat" })).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[unrepresented-seat\] pass failed: .*malformed/i));
  } finally {
    warn.mockRestore();
    daemon?.contextMonitor.stop();
    daemon?.eventLoopMonitor.stop();
    daemon?.db.close();
    vi.unstubAllEnvs();
    if (previous === null) { if (fs.existsSync(DEFAULT_CONFIG_PATH)) fs.unlinkSync(DEFAULT_CONFIG_PATH); }
    else fs.writeFileSync(DEFAULT_CONFIG_PATH, previous, { encoding: "utf8", mode: 0o600 });
  }
}, 30_000);

it("a queue row recorded for a replaced node does not represent the seat now on that session (39r49 L385 M8)", async () => {
  vi.stubEnv("OPENRIG_SEAT_TASKS_COMMAND", "");
  const daemon = await createDaemon({ dbPath: ":memory:", tmuxExec: () => Promise.resolve("") });
  try {
    const { deps } = daemon;
    const representation = deps.seatRepresentation;
    if (!representation || !deps.queueRepo) throw new Error("startup did not wire seat-task ports");
    const rig = deps.rigRepo.createRig("prior-node-rig");
    const node = deps.rigRepo.addNode(rig.id, logicalId("dev.queue"), { runtime: "terminal" });
    const session = deps.sessionRegistry.registerSession(node.id, sessionName("dev-queue@prior-node-rig"));
    forceSessionStatus(deps.sessionRegistry, session.id, "running");
    const item = await deps.queueRepo.create({ sourceSession: "dev-queue@prior-node-rig", destinationSession: "dev-queue@prior-node-rig", body: "prior-node control", nudge: false });
    const representationOf = async () => (await representation.read("prior-node-rig")).find((row) => row.seat.sessionName === "dev-queue@prior-node-rig")?.representation;
    expect(await representationOf()).toEqual({ state: "represented", tasks: [{ source: "queue", ref: item.qitemId }] });
    daemon.db.prepare("UPDATE queue_items SET destination_node_id = ?, destination_node_recorded = 1 WHERE qitem_id = ?").run("node-replaced-before-this-seat", item.qitemId);
    expect(await representationOf()).toEqual({ state: "unknown", reasons: ["tracker not configured: queue rows only"] });
  } finally {
    daemon.db.close();
    vi.unstubAllEnvs();
  }
}, 30_000);
