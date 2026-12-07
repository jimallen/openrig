import { afterEach, describe, expect, it } from "vitest";
import { dbCommand } from "../src/commands/db.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";

afterEach(() => {
  process.exitCode = undefined;
});

describe("rig db prune (workspaces-vxhz)", () => {
  it.each([false, true])("preserves daemon refusal guidance (json=%s)", async (json) => {
    const lines: string[] = [];
    const client = asDaemonClient({
      get: () => Promise.resolve({ status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } }),
    });
    const cmd = dbCommand({ client, write: (line) => lines.push(line), writeErr: (line) => lines.push(line) });
    await cmd.parseAsync(["node", "db", "prune", "--dry-run", ...(json ? ["--json"] : [])]);
    expect(process.exitCode).toBe(1);
    expect(lines.join("\n")).toContain("Connect the violet observatory.");
  });

  it("refuses without --dry-run and points to the operator for offline VACUUM without advising rig daemon stop (workspaces-ku1o)", async () => {
    const errLines: string[] = [];
    const cmd = dbCommand({ writeErr: (l) => errLines.push(l) });
    await cmd.parseAsync(["node", "db", "prune"]);
    expect(process.exitCode).toBe(1);
    const errOut = errLines.join("\n");
    expect(errOut).toContain("--dry-run");
    expect(errOut).toContain("VACUUM");
    expect(errOut).toContain("operator");
    expect(errOut).not.toMatch(/rig daemon (stop|restart)/);
  });

  it("queries GET /api/db/prune/dry-run and prints JSON or human-readable lane summary", async () => {
    let seenPath = "";
    const payload = {
      ok: true,
      dryRun: true as const,
      evaluatedAt: "2031-03-04T22:00:00.000Z",
      lanesEnabled: {
        queueTransitions: true,
        watchdogHistory: true,
        usageSamples: true,
        events: true,
        watchdogQuietSkips: false,
      },
      cutoffs: {},
      counts: {
        queueTransitions: { total: 10, prunable: 2 },
        watchdogHistory: { total: 100, prunable: 10 },
        watchdogQuietSkips: { total: 95, prunable: 80 },
        usageSamples: { total: 500, prunable: 50 },
        eventsAgentActivity: { total: 1000, prunable: 800 },
        eventsOtherEphemeral: { total: 200, prunable: 150 },
      },
    };
    const fakeClient = asDaemonClient({
      get: (p: string) => {
        seenPath = p;
        return Promise.resolve({ status: 200, data: payload });
      },
    });

    const jsonLines: string[] = [];
    await dbCommand({ client: fakeClient, write: (l) => jsonLines.push(l) }).parseAsync(["node", "db", "prune", "--dry-run", "--json"]);
    expect(seenPath).toBe("/api/db/prune/dry-run");
    expect(JSON.parse(jsonLines.join("\n"))).toMatchObject({ ok: true, dryRun: true });
    expect(process.exitCode).toBeUndefined();

    const textLines: string[] = [];
    await dbCommand({ client: fakeClient, write: (l) => textLines.push(l) }).parseAsync(["node", "db", "prune", "--dry-run"]);
    const out = textLines.join("\n");
    expect(out).toContain("events (agent.activity)");
    expect(out).toContain("prunable=    800");
    expect(out).toContain("[active]");
    expect(out).toContain("[disabled]");
    expect(out).toContain("VACUUM");
    expect(out).toContain("operator");
    expect(out).not.toMatch(/rig daemon (stop|restart)/);
  });
});
