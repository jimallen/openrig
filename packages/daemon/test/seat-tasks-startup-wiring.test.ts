import { expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { admitSeat } from "../src/domain/seat-tasks/seat-admission.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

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
