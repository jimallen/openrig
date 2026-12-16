// 39r49 L330 (workspaces-qfjq.3 fix): `set-env-passthrough --clear` empties a Pi seat's list without reading any trusted rig spec.
// Only a non-empty list is checked against the spec, so a seat whose spec is gone or unreadable can still be cleared.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("39r49 L330: set-env-passthrough --clear needs no trusted spec", () => {
  let db: Database.Database;
  let root: string;
  let trustIo: PathJudgeIo;
  let specDir: string;
  let specPath: string;
  let tmuxCalls: string[];

  const stubAdapter = (runtime: "pi" | "agy" | "claude-code" | "codex"): RuntimeAdapter => ({
    runtime,
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
    launchHarness: () => Promise.resolve({ ok: true }),
    checkReady: () => Promise.resolve({ ready: true }),
  });

  function writeSpec(opts: { implRuntime?: string; implEnv?: string[]; implLinkModels?: boolean; qaRuntime?: string } = {}): void {
    const implRuntime = opts.implRuntime ?? "pi";
    const qaRuntime = opts.qaRuntime ?? "agy";
    for (const role of ["engineer", "qa-engineer"]) {
      const agentDir = join(specDir, "agents", role);
      mkdirSync(join(agentDir, "guidance"), { recursive: true });
      writeFileSync(
        join(agentDir, "agent.yaml"),
        `name: ${role}\nversion: "1.0.0"\nprofiles:\n  default:\n    uses: {}\nstartup:\n  files:\n    - path: guidance/role.md\n      delivery_hint: guidance_merge\n      required: true\n  actions: []\n`,
      );
      writeFileSync(join(agentDir, "guidance", "role.md"), `# ${role}\n`);
    }
    const envBlock = opts.implEnv && opts.implEnv.length > 0
      ? `        env_passthrough: [${opts.implEnv.join(", ")}]\n`
      : "";
    const piBlock = opts.implLinkModels
      ? "        pi:\n          link_operator_models: true\n"
      : "";
    writeFileSync(
      specPath,
      `version: "0.2"\nname: eztrack\npods:\n  - id: build\n    label: Build\n    members:\n      - id: impl\n        runtime: ${implRuntime}\n        agent_ref: local:agents/engineer\n        profile: default\n        cwd: .\n${envBlock}${piBlock}  - id: verify\n    label: Verify\n    members:\n      - id: qa\n        runtime: ${qaRuntime}\n        agent_ref: local:agents/qa-engineer\n        profile: default\n        cwd: .\n`,
    );
  }

  function makeApp() {
    const strictTmux = new TmuxAdapter((cmd) => {
      tmuxCalls.push(cmd);
      return Promise.reject(new Error(`seat command touched tmux: ${cmd}`));
    });
    return createTestApp(db, {
      tmux: strictTmux,
      adapters: {
        pi: stubAdapter("pi"),
        agy: stubAdapter("agy"),
        "claude-code": stubAdapter("claude-code"),
        codex: stubAdapter("codex"),
      },
      wireRuntimeAdapters: true,
      podInstantiatorFsOps: {
        readFile: (p: string) => readFileSync(p, "utf-8"),
        exists: (p: string) => existsSync(p),
      },
      appDeps: {
        mcpTrust: {
          exactDepthRoot: testSharedDocsRigsRoot,
          io: trustIo,
          specRoots: () => [specDir],
        },
      },
    });
  }

  function readEvents(type: string): Record<string, unknown>[] {
    const rows: unknown[] = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type);
    return rows.map((row) => {
      if (!isRecord(row) || typeof row["payload"] !== "string") throw new Error("Expected event payload string");
      const parsed: unknown = JSON.parse(row["payload"]);
      if (!isRecord(parsed)) throw new Error("Expected JSON object payload");
      return parsed;
    });
  }

  async function postJson(
    app: ReturnType<typeof makeApp>["app"],
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed: unknown = await res.json();
    if (!isRecord(parsed)) throw new Error("Expected JSON object response");
    return { status: res.status, json: parsed };
  }

  beforeEach(() => {
    db = createFullTestDb();
    ({ dir: root, io: trustIo } = mcpTrustFixture("qfjq3-pi-surge"));
    specDir = join(root, "spec");
    specPath = join(specDir, "rig.yaml");
    tmuxCalls = [];
    writeSpec({ implRuntime: "pi", implEnv: ["TYPESAFE_API_KEY"], implLinkModels: false, qaRuntime: "agy" });
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("clears a Pi seat's env_passthrough when its rig has no spec source at all, and names nothing but the removal", async () => {
    const setup = makeApp();
    const rig = setup.rigRepo.createRig("eztrack");
    // Deliberately no setRigSpecSource: there is no spec to read, so a non-empty list could not be checked.
    const cwd = join(root, "ws-verify-qa2");
    mkdirSync(cwd, { recursive: true });
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("verify.qa2"), { runtime: "pi", cwd, agentRef: "local:agents/qa-engineer", profile: "default" });
    const seatRef = "verify-qa2@eztrack";
    setup.sessionRegistry.registerSession(node.id, mintSessionName(seatRef));
    db.prepare("UPDATE nodes SET env_passthrough = ? WHERE id = ?").run('["TYPESAFE_API_KEY"]', node.id);
    expect(setup.rigRepo.getNodeEnvPassthrough(node.id)).toEqual(["TYPESAFE_API_KEY"]);

    // Control: a non-empty list is still refused for want of a spec, so the clear below succeeds because it skips the spec check.
    const refused = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
      envPassthrough: ["TYPESAFE_API_KEY"], reason: "needs a spec", operator: "exec-cos@eztrack",
    });
    expect(refused.json).toMatchObject({ ok: false, code: "env_passthrough_spec_unavailable" });

    const cleared = await postJson(setup.app, `/api/seat/set-env-passthrough/${encodeURIComponent(seatRef)}`, {
      clear: true, reason: "clear with no spec", operator: "exec-cos@eztrack",
    });
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ ok: true, from: ["TYPESAFE_API_KEY"], to: [], removed: ["TYPESAFE_API_KEY"], changed: true });
    const row = db.prepare("SELECT env_passthrough FROM nodes WHERE id = ?").get(node.id) as { env_passthrough: string | null };
    expect(row.env_passthrough).toBeNull();
    expect(readEvents("node.env_passthrough_changed")).toEqual([expect.objectContaining({ logicalId: "verify.qa2", from: ["TYPESAFE_API_KEY"], to: [], removed: ["TYPESAFE_API_KEY"], actor: "exec-cos@eztrack" })]);
    expect(tmuxCalls).toEqual([]);
  });
});
