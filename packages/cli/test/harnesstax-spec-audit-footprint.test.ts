import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterAll, describe, expect, it, vi } from "vitest";
import { rigCommand, type RigDeps } from "../src/commands/rig.js";
import { realDeps } from "../src/commands/daemon.js";
import { DaemonClient } from "../src/client.js";
import { checkCultureFile } from "@openrig/daemon/culture-file";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const STARTER_RIG = nodePath.join(REPO_ROOT, "packages", "daemon", "specs", "rigs", "launch", "starter", "rig.yaml");

function offlineDeps(clientFactory = vi.fn(() => new DaemonClient("http://127.0.0.1:1"))): RigDeps {
  return {
    lifecycleDeps: realDeps(),
    clientFactory,
    readFile: (p: string) => fs.readFileSync(p, "utf8"),
    readCultureFile: (p: string) => {
      const checked = checkCultureFile(p, p);
      if (!checked.ok) throw new Error(checked.message);
      return checked.content;
    },
  };
}

async function runAudit(args: string[], deps: RigDeps): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  });
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  try {
    const program = new Command();
    program.exitOverride();
    const specCmd = rigCommand(deps);
    specCmd.exitOverride();
    program.addCommand(specCmd);
    await program.parseAsync(["node", "rig", "spec", "audit", ...args]);
    return { logs, exitCode: typeof process.exitCode === "number" ? process.exitCode : undefined };
  } finally {
    process.exitCode = prevExit;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("HarnessTax 3E.1 (U5 F1) — offline rig spec audit per-seat footprint & soft budget", () => {
  const temps: string[] = [];
  afterAll(() => {
    for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
  });

  it("computes per-seat prefix footprints offline without contacting the daemon and never fails exit status on advisories", async () => {
    const clientFactory = vi.fn(() => new DaemonClient("http://127.0.0.1:1"));
    const deps = offlineDeps(clientFactory);

    // High budget: footprints reported, zero budget advisories, exit 0 (undefined)
    const cleanRun = await runAudit([STARTER_RIG, "--budget", "50000", "--json"], deps);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(cleanRun.exitCode).toBeUndefined();
    const cleanJson = JSON.parse(cleanRun.logs.join("\n")) as {
      clean: boolean;
      softBudgetTokens: number;
      findings: Array<{ kind: string; message: string }>;
      seatFootprints: Array<{ logicalId: string; totalEstimatedTokens: number; mcpEstimatedTokens: number | null; mcpUnbounded: boolean }>;
    };
    expect(cleanJson.softBudgetTokens).toBe(50000);
    expect(cleanJson.seatFootprints.map((s) => s.logicalId)).toEqual(["dev.build", "dev.review"]);
    expect(cleanJson.seatFootprints.every((s) => s.totalEstimatedTokens > 0)).toBe(true);
    expect(cleanJson.findings.filter((f) => f.kind === "prefix_budget_exceeded")).toEqual([]);

    // Low budget: emits advisory findings per seat, NEVER changes exit status!
    const lowBudget = await runAudit([STARTER_RIG, "--budget", "50", "--json"], deps);
    expect(clientFactory).not.toHaveBeenCalled();
    expect(lowBudget.exitCode).toBeUndefined();
    const lowJson = JSON.parse(lowBudget.logs.join("\n")) as typeof cleanJson;
    expect(lowJson.softBudgetTokens).toBe(50);
    const budgetFindings = lowJson.findings.filter((f) => f.kind === "prefix_budget_exceeded");
    expect(budgetFindings.length).toBe(2);
    expect(budgetFindings.some((f) => f.message.includes("dev.build"))).toBe(true);
    expect(budgetFindings.some((f) => f.message.includes("dev.review"))).toBe(true);

    // Human output also prints offline footprints and remains exit 0
    const humanRun = await runAudit([STARTER_RIG, "--budget", "50"], deps);
    expect(humanRun.exitCode).toBeUndefined();
    const out = humanRun.logs.join("\n");
    expect(out).toContain("Estimated boot prefix footprint (offline");
    expect(out).toContain("dev.build");
    expect(out).toContain("Advisory only");
  });

  it("refuses out-of-spec symlinks in offline rig spec audit and emits unmeasured advisory without failing exit status", async () => {
    const tmp = fs.mkdtempSync(nodePath.join(os.tmpdir(), "htax-u5-audit-symlink-"));
    temps.push(tmp);
    const outside = nodePath.join(tmp, "secret.md");
    fs.writeFileSync(outside, "Y".repeat(40_000), "utf8");
    const rigDir = nodePath.join(tmp, "rig");
    const agentDir = nodePath.join(rigDir, "agents", "worker");
    fs.mkdirSync(nodePath.join(agentDir, "guidance"), { recursive: true });
    fs.writeFileSync(nodePath.join(rigDir, "CULTURE.md"), "# Culture\n", "utf8");
    fs.writeFileSync(nodePath.join(agentDir, "guidance", "role.md"), "# Role\n", "utf8");
    fs.symlinkSync(outside, nodePath.join(agentDir, "guidance", "escape.md"));
    fs.writeFileSync(
      nodePath.join(agentDir, "agent.yaml"),
      [
        "name: worker",
        'version: "1.0.0"',
        "profiles:",
        "  default:",
        "    uses: {}",
        "startup:",
        "  files:",
        "    - path: guidance/role.md",
        "      delivery_hint: send_text",
        "      required: true",
        "    - path: guidance/escape.md",
        "      delivery_hint: send_text",
        "      required: false",
      ].join("\n"),
      "utf8",
    );
    const rigPath = nodePath.join(rigDir, "rig.yaml");
    fs.writeFileSync(
      rigPath,
      [
        'version: "0.2"',
        "name: audit-escape",
        "culture_file: CULTURE.md",
        "startup:",
        "  files:",
        "    - path: CULTURE.md",
        "      delivery_hint: guidance_merge",
        "pods:",
        "  - id: dev",
        "    label: Dev",
        "    members:",
        "      - id: build",
        '        agent_ref: "local:agents/worker"',
        "        runtime: claude-code",
        "        profile: default",
        '        cwd: "."',
        "    edges: []",
        "edges: []",
      ].join("\n"),
      "utf8",
    );

    const run = await runAudit([rigPath, "--json"], offlineDeps());
    expect(run.exitCode).toBeUndefined();
    const parsed = JSON.parse(run.logs.join("\n")) as {
      findings: Array<{ kind: string; message: string }>;
      seatFootprints: Array<{ logicalId: string; guidanceAndStartupTokens: number; unmeasuredFiles: string[] }>;
    };
    expect(parsed.seatFootprints[0]?.guidanceAndStartupTokens).toBeLessThan(100);
    expect(parsed.findings.some((f) => f.kind === "prefix_file_unmeasured" && f.message.includes("escape.md"))).toBe(true);
  });
});
