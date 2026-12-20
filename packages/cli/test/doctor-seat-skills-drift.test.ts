// workspaces-l6nmh: a seat whose fresh launch replayed its saved startup files never reconciles its skills. When its spec
// could not be read to compare against, or the comparison found a drift, rig seat status records it; rig doctor lists those
// seats, so an operator sees them without reading each launch's warnings.
import { describe, expect, it } from "vitest";
import { fetchSeatSkillsDrift, productionDoctorDeps, runDoctorChecks, seatSkillsDriftCheck, type DoctorDeps } from "../src/commands/doctor.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

const BASE = "http://127.0.0.1:7433";

function routes(statuses: Record<string, unknown>, calls: string[]) {
  return (url: string) => {
    calls.push(url);
    if (url.endsWith("/api/rigs")) return Promise.resolve({ ok: true, json: () => Promise.resolve([{ id: "rig-1" }]) });
    if (url.endsWith("/api/rigs/rig-1/nodes")) {
      const nodes: { canonicalSessionName: string | null; logicalId: string }[] = Object.keys(statuses).map((name) => ({ canonicalSessionName: name, logicalId: "x.y" }));
      nodes.push({ canonicalSessionName: null, logicalId: "never.launched" });
      return Promise.resolve({ ok: true, json: () => Promise.resolve(nodes) });
    }
    const seat = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    return Promise.resolve({ ok: true, json: () => Promise.resolve(statuses[seat]) });
  };
}

describe("rig doctor: seats whose skills are not in line with their spec", () => {
  it("reads every launched seat's status after the owner check, and nothing before it", async () => {
    const calls: string[] = [];
    const fetchRoute = routes({
      "impl@rig": { skills_drift: { state: "unchecked", extra: [], missing: [], reason: "refused" } },
      "qa@rig": { skills_drift: null },
      "arch@rig": { skills_drift: { extra: ["gamma"], missing: [] } },
    }, calls);
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.resolve(false), fetchRoute)).toBeNull();
    expect(calls).toEqual([]);
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), fetchRoute)).toEqual([
      { sessionName: "impl@rig", state: "unchecked" },
      { sessionName: "qa@rig", state: null },
      { sessionName: "arch@rig", state: "drift" },
    ]);
    expect(calls).toEqual([BASE + "/api/rigs", BASE + "/api/rigs/rig-1/nodes",
      BASE + "/api/seat/status/impl%40rig", BASE + "/api/seat/status/qa%40rig", BASE + "/api/seat/status/arch%40rig"]);
  });

  it("treats an unreadable or malformed answer as unknown, never as in line", async () => {
    const bad = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ bad: true }) });
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), bad)).toBeNull();
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.reject(new Error("owner probe unavailable")), bad)).toBeNull();
    // An older daemon whose seat status has no skills_drift key cannot say the skills are in line.
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), routes({ "old@rig": { seat_ref: "old@rig" } }, []))).toBeNull();
    const calls: string[] = [];
    const failing = routes({ "impl@rig": { skills_drift: null } }, calls);
    expect(await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), (url) => url.includes("/api/seat/status/") ? Promise.resolve({ ok: false, json: () => Promise.resolve({}) }) : failing(url))).toBeNull();
  });

  it("warns and names each seat whose skills were not checked or drift; passes only when every seat is known in line", () => {
    const row = seatSkillsDriftCheck([
      { sessionName: "impl@rig", state: "unchecked" },
      { sessionName: "qa@rig", state: null },
      { sessionName: "arch@rig", state: "drift" },
    ]);
    expect(row.name).toBe("seat_skills_drift");
    expect(row.status).toBe("warn");
    expect(row.message).toContain("impl@rig (not checked)");
    expect(row.message).toContain("arch@rig (drift)");
    expect(row.message).not.toContain("qa@rig");
    expect(row.fix).toContain("rig seat status");
    expect(seatSkillsDriftCheck([{ sessionName: "qa@rig", state: null }])).toMatchObject({ status: "pass" });
    expect(seatSkillsDriftCheck(null)).toMatchObject({ status: "skipped" });
  });

  it("is a row of the doctor run when the live reader is supplied, and production doctor supplies it", async () => {
    const deps: DoctorDeps = {
      exists: () => true,
      baseDir: "/install/cli/dist",
      readFile: () => null,
      exec: (command) => command === "hc --version" ? "hc 0.1.16\n" : "",
      checkPort: () => Promise.resolve(true),
      configStore: stubConfigStore({ daemon: { port: 7433, host: "127.0.0.1" }, db: { path: "/tmp/openrig/doctor.sqlite" }, transcripts: { enabled: true, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 2 } }),
      readSeatProcesses: () => [],
      probeNativeSqlite: () => ({ ok: true }),
      readHcHello: () => Promise.resolve({ kind: "no_core", detail: "test" }),
      fetchSeatSkillsDrift: () => Promise.resolve([{ sessionName: "impl@rig", state: "unchecked" }]),
    };
    const rows = await Promise.all(runDoctorChecks(deps, []).asyncChecks);
    expect(rows.find((row) => row.name === "seat_skills_drift")).toMatchObject({ status: "warn" });

    const calls: string[] = [];
    const production = productionDoctorDeps({}, () => Promise.resolve([]), () => Promise.resolve(null), {
      homeDaemonBase: () => BASE,
      homeAddresses: { tailnetAddress: null, recordedHost: null, port: null },
      ownerProbe: () => Promise.resolve(),
    }, routes({ "impl@rig": { skills_drift: { state: "unchecked", extra: [], missing: [] } } }, calls));
    const read = production.fetchSeatSkillsDrift;
    if (!read) throw new Error("production doctor lacks the seat skills reader");
    expect(await read()).toEqual([{ sessionName: "impl@rig", state: "unchecked" }]);
  });

  // workspaces-9a3bx: live on-disk non-catalog persona drift (startupSource: "live") flags warn in doctor, and passes once cleared.
  it("flags live on-disk missing persona skills (shared:rig-graph) as drift in doctor and clears once in line", async () => {
    const calls: string[] = [];
    const drifted = await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), routes({
      "impl@rig": {
        skills_drift: {
          state: "drift",
          extra: [],
          missing: ["shared:rig-graph"],
          specSource: "/lib/team/rig.yaml",
          startupSource: "live",
          fix: `rig seat launch 'dev.impl@rig' --fresh --stop --reason "<why>"`,
          observedAt: "2025-03-14T15:09:26.000Z",
        },
      },
      "qa@rig": { skills_drift: null },
    }, calls));
    expect(drifted).toEqual([
      { sessionName: "impl@rig", state: "drift" },
      { sessionName: "qa@rig", state: null },
    ]);
    const warnRow = seatSkillsDriftCheck(drifted);
    expect(warnRow).toMatchObject({ name: "seat_skills_drift", status: "warn" });
    expect(warnRow.message).toContain("impl@rig (drift)");
    expect(warnRow.message).not.toContain("qa@rig");

    const cleared = await fetchSeatSkillsDrift(BASE, () => Promise.resolve(true), routes({
      "impl@rig": { skills_drift: null },
      "qa@rig": { skills_drift: null },
    }, []));
    expect(seatSkillsDriftCheck(cleared)).toMatchObject({ name: "seat_skills_drift", status: "pass" });
  });
});
