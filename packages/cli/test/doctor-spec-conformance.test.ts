// Build B — `rig doctor` spec-vs-live conformance check. RED-first.
//
// This check cannot discover its own input, and that is a finding rather than a shortcoming: NOTHING
// persists a running rig's spec path. The `rigs` table has no spec/rigRoot column, `rig_services.
// rig_root` is empty, and `projection_manifest.source_spec` is empty. The daemon does not remember
// where the file that describes a rig came from. So the check takes `--spec` explicitly, and when it
// is not given it must SKIP WITH THE REASON rather than pass — a check that cannot find its input
// and stays quiet is indistinguishable from one that looked and found nothing wrong.

import http from "node:http";
import { describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import { doctorCommand, runDoctorChecks, type DoctorDeps } from "../src/commands/doctor.js";
import { stubConfigStore } from "./helpers/stub-config-store.js";

const SPEC_3_8 = `version: "0.2"
name: v-openrig-build
pods:
  - id: orch
    label: Orchestration
    members:
      - id: lead
      - id: advisor
  - id: dev
    label: Development
    members:
      - id: driver
      - id: guard
`;

function baseDeps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    readSeatProcesses: () => [],  // workspaces-o9o.185: no test reads this host's processes
    exists: () => true,
    baseDir: "/tmp",
    readFile: () => null,
    exec: () => "hc 0.1.16",
    readHcHello: () => Promise.resolve({ kind: "no_core", detail: "fixture: no core" }),
    checkPort: () => Promise.resolve(true),
    configStore: stubConfigStore({
      db: { path: "/tmp/openrig/openrig.sqlite" },
      transcripts: { enabled: false, path: "/tmp/openrig/transcripts", lines: 1000, pollIntervalSeconds: 60 },
      daemon: { host: "127.0.0.1", port: 7433 },
    }),
    mkdirp: () => { /* noop */ },
    checkWritable: () => { /* noop */ },
    ...over,
  };
}

async function conformanceCheck(deps: DoctorDeps) {
  const { checks, asyncChecks } = runDoctorChecks(deps);
  const all = [...checks, ...(await Promise.all(asyncChecks))];
  const check = all.find((c) => c.name === "spec_live_conformance");
  if (!check) throw new Error("Expected spec_live_conformance check");
  return check;
}

describe("rig doctor — spec vs live conformance", () => {
  it("SKIPS with the reason when no --spec is given — it must not read as a pass", async () => {
    const check = await conformanceCheck(baseDeps());
    expect(check).toBeDefined();
    expect(check.status).toBe("skipped");
    // The reason has to name WHY it cannot self-discover, or the next reader files a bug.
    expect(`${check.message} ${check.reason ?? ""}`).toMatch(/not persisted|--spec/i);
  });

  it("PASSES silently when the spec matches the live rig — the negative control", async () => {
    const check = await conformanceCheck(baseDeps({
      specPath: "/specs/rig.yaml",
      readFile: () => SPEC_3_8,
      fetchLiveLogicalIds: () => Promise.resolve(["orch.lead", "orch.advisor", "dev.driver", "dev.guard"]),
    }));
    expect(check.status).toBe("pass");
    expect(check.message).not.toMatch(/absent|WARNING/i);
  });

  it("WARNS and names the real delta when the live rig has undeclared pods", async () => {
    const check = await conformanceCheck(baseDeps({
      specPath: "/specs/rig.yaml",
      readFile: () => SPEC_3_8,
      fetchLiveLogicalIds: () => Promise.resolve([
        "orch.lead", "orch.advisor", "dev.driver", "dev.guard",
        "dev50.driver", "dev50.guard", "review50.r1",
      ]),
    }));
    expect(check.status).toBe("warn");
    expect(check.message).toContain("dev50");
    expect(check.message).toContain("review50");
    expect(check.message).toContain("2 pods");
    expect(check.message).toContain("4 seats");
  });

  it("SKIPS when the live topology cannot be read — absence of data is not conformance", async () => {
    const check = await conformanceCheck(baseDeps({
      specPath: "/specs/rig.yaml",
      readFile: () => SPEC_3_8,
      fetchLiveLogicalIds: () => Promise.resolve(null),
    }));
    expect(check.status).toBe("skipped");
  });

  it("FAILS loudly when an explicitly-given spec path cannot be read", async () => {
    const check = await conformanceCheck(baseDeps({
      specPath: "/specs/missing.yaml",
      readFile: () => null,
      fetchLiveLogicalIds: () => Promise.resolve(["orch.lead"]),
    }));
    expect(check.status).toBe("fail");
  });

  it.each([false, true])("3ncu F1: rig doctor --spec surfaces a 401 withheld_reason-only topology refusal and skips host checks (json=%s)", async (json) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "seat_credential_required", withheld_reason: "cross-origin-redirect" }));
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(); }); });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const hostSpy = vi.fn(() => Promise.resolve(null));
    const stdout: string[] = [];
    const stderr: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const prevExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const deps = baseDeps({
        topologyBase: `http://127.0.0.1:${String(port)}`,
        specPath: "/specs/rig.yaml",
        readFile: (p: string) => (p === "/specs/rig.yaml" ? SPEC_3_8 : null),
        fetchHostRows: hostSpy,
        recordedDaemonUrl: () => undefined,
      });
      const program = new Command();
      program.addCommand(doctorCommand(deps));
      await program.parseAsync(["node", "rig", "doctor", "--spec", "/specs/rig.yaml", "--no-seat-shell", ...(json ? ["--json"] : [])]);
      expect(process.exitCode).toBe(1);
      expect(hostSpy).not.toHaveBeenCalled();
      const expectedSentence = "The credential was not sent after a redirect to a different origin.";
      expect(stderr.join("\n")).toContain(expectedSentence);
      if (json) {
        const parsed = JSON.parse(stdout.join("\n")) as {
          ok?: boolean;
          healthy?: boolean;
          error?: string;
          withheld_reason?: string;
          checks?: { name: string; fix?: string }[];
        };
        expect(parsed.ok).toBe(false);
        expect(parsed.healthy).toBe(false);
        expect(parsed.error).toBe("seat_credential_required");
        expect(parsed.withheld_reason).toBe("cross-origin-redirect");
        expect(parsed.checks?.find((c) => c.name === "spec_live_conformance")?.fix).toContain(expectedSentence);
      } else {
        expect(stdout.join("\n")).toContain(expectedSentence);
        expect([stdout.join("\n"), stderr.join("\n")].join("\n")).toContain("seat_credential_required");
        expect(stderr.join("\n")).toContain("seat_credential_required");
      }
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      process.exitCode = prevExit;
      server.close();
    }
  });
});
