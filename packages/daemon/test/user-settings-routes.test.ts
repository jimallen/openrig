import { isolateSettingsFixtureEnv } from "../../../test/settings-fixture-env.js";
// User Settings v0 — daemon HTTP route tests.
//
// Pins the load-bearing behaviors of /api/config:
//   - GET /api/config returns all settings keys with source + default
//   - GET /api/config/:key returns one key
//   - POST /api/config/:key sets the value, persists to disk
//   - DELETE /api/config/:key reverts one key to default
//   - POST /api/config/init-workspace creates a repo-ready project workspace
//   - 503 when settingsStore is unavailable
//   - 400 on unknown keys / missing body

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { configRoutes } from "../src/routes/config.js";

function clearEnv(): () => void {
  const keys = [
    "OPENRIG_PORT", "OPENRIG_FILES_ALLOWLIST", "OPENRIG_PROGRESS_SCAN_ROOTS",
    "OPENRIG_WORKSPACE_ROOT", "OPENRIG_DOGFOOD_EVIDENCE_ROOT",
    "OPENRIG_WORKSPACE_PROJECTS_ROOT", "OPENRIG_WORKSPACE_CATALOG_PATH",
    "OPENRIG_CONTEXT_ROOT", "OPENRIG_CONTEXT_PACKS_ROOT",
    "OPENRIG_LAUNCH_NON_INTERRUPTIVE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_ENABLED",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_PRE_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_COMPACT_INSTRUCTION",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_INLINE",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_MESSAGE_FILE_PATH",
    "OPENRIG_POLICIES_CLAUDE_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION",
  ];
  return isolateSettingsFixtureEnv(keys);
}

describe("config routes (User Settings v0)", () => {
  let tmpDir: string;
  let configPath: string;
  let store: SettingsStore;
  let restoreEnv: () => void;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "config-routes-"));
    configPath = join(tmpDir, "config.json");
    store = openSettingsStore(configPath);
    restoreEnv = clearEnv();
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  function buildApp(): Hono<{ Variables: Record<string, unknown> }> {
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    app.use("*", async (c, next) => {
      c.set("settingsStore", store);
      await next();
    });
    app.route("/api/config", configRoutes());
    return app;
  }

  it("GET /api/config returns all settings keys with source + default", async () => {
    // workspaces-9z6: the ui.timezone default is the host's zone, read at each resolve; this row runs as a host in Asia/Tokyo.
    const previousTz = process.env["TZ"]; process.env["TZ"] = "Asia/Tokyo";
    const app = buildApp();
    const res = await app.request("/api/config");
    if (previousTz === undefined) delete process.env["TZ"]; else process.env["TZ"] = previousTz;
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: Record<string, { value: unknown; source: string }> };
    // 18 v0 keys + 2 Phase 4 (advisor/operator) + 5 Phase 5 (feed.subscriptions.*)
    // + 2 V1 pre-release Item 1 (transcripts.lines / transcripts.poll_interval_seconds)
    // + 1 plugin-primitive Phase 3a slice 3.5 (runtime.codex.hooks_enabled)
    // + 1 V0.3.1 slice 05 (workspace.operator_seat_name)
    // + 7 slice 27 (policies.claude_compaction.*)
    // + 3 OPR.0.3.4.9 (snapshots.periodic.*)
    // + 1 OPR.0.4.0.1 (ui.terminal.max_live_terminals)
    // + 2 OPR.0.4.6.MH1 (host.selected / host.name)
    // + 1 OPR.0.4.6.WF5 (workflow.exception_routing)
    // + 1 OPR.0.4.6.02 (terminal.status_bar — the ratified sole v1 terminal key)
    // + 5 OPR.0.4.6.FS-1 W2 (retention.enabled / transitions_days / watchdog_days /
    //   watchdog_keep_per_job / batch_size — the CLI-settable queue-retention knobs;
    //   + retention.usage_samples_days, 51-08 A2)
    // + 2 OPR.0.5.1 W2c (policies.idle_gate_qitem.scan_interval_seconds /
    //   active_wake_interval_seconds)
    // + 2 B6 founder ruling (policies.idle_gate_qitem.auto_register /
    //   opt_in_sessions — the not-default-on gate)
    // + 1 OPR.0.5.3.6 D1 (topology.root — the topology tree root)
    // + 1 OPR.0.5.9.5 Wave B (context.root)
    // + 1 S15 (onboarding.default_pack.enabled)
    // + 1 S04 (queue.pickup_stall_threshold_minutes)
    // + 2 S02 (queue.stuck_sweep_interval_seconds /
    //   stuck_sweep_unclaimed_age_minutes)
    // + 4 S01 (queue.wake_retry_interval_seconds / wake_retry_cap /
    //   wake_unconfirmed_window_minutes / wake_swap_grace_seconds)
    // + 1 OPR.0.5.9.4 (skills.root)
    // + 1 OPR.0.5.9.5 (context.system_world)
    // + 2 OPR.0.5.10.7 context-pressure policy thresholds → 68 total.
    // + 1 S07 local-time preference.
    // + 1 ui.enabled (web UI and its terminal WebSocket; default off).
    // + 1 launch.non_interruptive (new-rig launch default; default off).
    // + 1 queue.wake_human_rung (#811; default "always").
    // + 1 output.compact (slice 15 compact command-output switch; default off).
    // + 1 provider.usage_windows (slice 01 Codex usage windows; default off).
    // + 1 output.whoami_peers (slice 15 P5 whoami peer bound; default 8).
    // + 1 usage.pi_cost_facts (slice 02 Pi cost from persisted entries; default off).
    // + 1 usage.pi_openrouter_charge (slice 02 K4 OpenRouter charge beside the Pi estimate; default off).
    // + 1 transport.native_claude (native comms step 3; default on since S2).
    // + 1 recovery.post_restart_prompt (OF-182; default on).
    // + 1 transport.message_pump (Seat Messaging S3; default on).
    // + 1 simulators.size_cap_gb (OF-208; default 20).
    // + 1 simulators.claim_dirs (OF-222; default empty).
    // + 1 pi.operator_login_dir (OF-279; default "" = no seat's Pi login is linked).
    // + 2 idle_alert.minutes / idle_alert.seats (workspaces-ja6y; default 0 and "" = the idle-seat alert is off).
    // + 1 identity.seat_credential.enforce (workspaces-8en0; default label-only).
    // + 1 seat_tasks.command (workspaces-gy8r; default "" = the queue alone represents a seat).
    // + 1 seat_tasks.prompt_minutes (workspaces-gy8r PR-C; default 0 = no unrepresented-seat prompt).
    // + 1 health.conversation_size.large_bytes (conversation-record notice threshold).
    // + 1 transport.codex_socket (workspaces-hfdb.3; default off = paste).
    // + 2 policies.edg.guarded_exec_enabled / policies.edg.allowed_commands (workspaces-q0ygw.3.2; default false and "").
    // + 1 runtime.agy.pre_tool_use_guard (workspaces-x0hp3; default "" = no agy PreToolUse guard).
    // + 1 policies.edg.pre_tool_use_guard (workspaces-vqugr; default "" = EDG steps are put to the rig-body guard only).
    // + 1 policies.edg.max_wall_ceiling_ms (workspaces-egtav; default 1800000 = the 30-minute EDG wall ceiling).
    // + 1 daemon.record_blocks (workspaces-bh7w0; default off = what blocks the daemon is not recorded).
    expect(Object.keys(body.settings).length).toBe(97);
    expect(body.settings["daemon.record_blocks"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["policies.edg.max_wall_ceiling_ms"]).toMatchObject({ value: 1_800_000, source: "default" });
    expect(body.settings["policies.edg.pre_tool_use_guard"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["runtime.agy.pre_tool_use_guard"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["policies.edg.guarded_exec_enabled"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["policies.edg.allowed_commands"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["health.conversation_size.large_bytes"]).toMatchObject({ value: 32 * 1024 * 1024, source: "default" });
    expect(body.settings["transport.codex_socket"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["seat_tasks.prompt_minutes"]).toMatchObject({ value: 0, source: "default" });
    expect(body.settings["seat_tasks.command"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["identity.seat_credential.enforce"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["pi.operator_login_dir"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["idle_alert.minutes"]).toMatchObject({ value: 0, source: "default" });
    expect(body.settings["idle_alert.seats"]).toMatchObject({ value: "", source: "default" });
    expect(body.settings["simulators.size_cap_gb"]).toMatchObject({ value: 20, source: "default", defaultValue: 20 });
    expect(body.settings["recovery.post_restart_prompt"]).toMatchObject({ value: true, source: "default" });
    expect(body.settings["transport.native_claude"]?.value).toBe(true);
    expect(body.settings["transport.message_pump"]).toMatchObject({ value: true, source: "default" });
    expect(body.settings["rsi.steward_session"]).toBeUndefined();
    expect(body.settings["launch.non_interruptive"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["runtime.readiness_timeout_seconds"]).toMatchObject({ value: 30, source: "default" });
    expect(body.settings["ui.enabled"]).toMatchObject({ value: false, source: "default" });
    expect(body.settings["ui.timezone"]).toMatchObject({ value: "Asia/Tokyo", source: "default" });
    expect(body.settings["daemon.port"]?.source).toBe("default");
    expect(body.settings["health.context_pressure.warning_percent"]).toMatchObject({
      value: 95,
      source: "default",
      defaultValue: 95,
    });
    expect(body.settings["health.context_pressure.critical_percent"]).toMatchObject({
      value: 99,
      source: "default",
      defaultValue: 99,
    });
    expect(body.settings["ui.preview.refresh_interval_seconds"]?.value).toBe(3);
    expect(body.settings["ui.preview.max_pins"]?.value).toBe(4);
    expect(body.settings["ui.preview.default_lines"]?.value).toBe(50);
    expect(body.settings["recovery.auto_drive_provider_prompts"]?.value).toBe(false);
    expect(body.settings["recovery.provider_auth_env_allowlist"]?.value).toBe("");
    expect(body.settings["host.selected"]).toMatchObject({ value: "local", source: "default" });
    expect(body.settings["host.name"]).toMatchObject({ value: "localhost", source: "default" });
    expect(body.settings["onboarding.default_pack.enabled"]).toMatchObject({ value: true, source: "default" });
    expect(String(body.settings["workspace.projects_root"]?.value)).toMatch(/projects$/);
    expect(String(body.settings["workspace.catalog_path"]?.value)).toMatch(/workspace\.yaml$/);
    expect(String(body.settings["context.root"]?.value)).toMatch(/context$/);
    expect(body.settings["context.system_world"]).toMatchObject({ value: "default", source: "default" });
    expect(body.settings["workspace.field_notes_root"]).toBeUndefined();
    expect(body.settings["workspace.dogfood_evidence_root"]).toBeUndefined();
  });

  it("GET /api/config/:key returns the resolved value", async () => {
    store.set("workspace.root", "/custom/ws");
    const app = buildApp();
    const res = await app.request("/api/config/workspace.root");
    expect(res.status).toBe(200);
    const body = await res.json() as { value: string; source: string };
    expect(body.value).toBe("/custom/ws");
    expect(body.source).toBe("file");
  });

  it("GET /api/config rebases persisted legacy workspace defaults", async () => {
    store.set("workspace.root", "/custom/ws");
    store.set("workspace.slices_root", "/custom/ws/slices");
    store.set("workspace.steering_path", "/custom/ws/steering/STEERING.md");
    const app = buildApp();
    const res = await app.request("/api/config");
    expect(res.status).toBe(200);
    const body = await res.json() as { settings: Record<string, { value: unknown; source: string }> };
    expect(body.settings["workspace.slices_root"]).toMatchObject({
      value: "/custom/ws/missions",
      source: "default",
    });
    expect(body.settings["workspace.steering_path"]).toMatchObject({
      value: "/custom/ws/STEERING.md",
      source: "default",
    });
  });

  it("GET /api/config/:key 400s on unknown key", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.bogus");
    expect(res.status).toBe(400);
    const body = await res.json() as { validKeys: string[] };
    expect(body.validKeys).toContain("workspace.root");
  });

  it.each(["GET", "POST", "DELETE"] as const)(
    "%s /api/config/context.packs_root refuses the removed key with its replacement",
    async (method) => {
      const app = buildApp();
      const res = await app.request("/api/config/context.packs_root", {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify({ value: "/legacy" }) } : {}),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ replacement: "context.root" });
    },
  );

  it("GET /api/config refuses a persisted context.packsRoot before projecting settings", async () => {
    writeFileSync(configPath, JSON.stringify({ context: { packsRoot: "/legacy" } }));
    const res = await buildApp().request("/api/config");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("context.root") as string });
  });

  it("GET /api/config/context.root preserves removed environment-setting guidance", async () => {
    process.env["OPENRIG_CONTEXT_PACKS_ROOT"] = "/legacy";

    const res = await buildApp().request("/api/config/context.root");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("OPENRIG_CONTEXT_ROOT") as string,
    });
  });

  it("GET /api/config/context.root preserves removed persisted-setting guidance", async () => {
    writeFileSync(configPath, JSON.stringify({ context: { packsRoot: "/legacy" } }));

    const res = await buildApp().request("/api/config/context.root");

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("context.root") as string });
  });

  it("POST /api/config/:key sets the value and persists to disk", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.slices_root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value: "/custom/slices" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; resolved: { value: string } };
    expect(body.ok).toBe(true);
    expect(body.resolved.value).toBe("/custom/slices");
    // Disk persisted
    expect((JSON.parse(readFileSync(configPath, "utf-8")) as { workspace: { slicesRoot: string } }).workspace.slicesRoot).toBe("/custom/slices");
  });

  it("POST /api/config/:key 400s without value field", async () => {
    const app = buildApp();
    const res = await app.request("/api/config/workspace.root", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  // Slice 27 BLOCKING-FIX — /api/config POST must reject invalid
  // threshold_percent input. The route catches the error thrown by
  // SettingsStore.set and maps it to 400; the integration test asserts
  // the contract end-to-end so a future drift gets caught at CI.
  describe("POST /api/config/policies.claude_compaction.threshold_percent strict validation", () => {
    const rejectCases = ["0", "101", "-1", "80abc", "80.5", "", " ", "NaN", "Infinity"];

    for (const raw of rejectCases) {
      it(`returns 400 for ${JSON.stringify(raw)}`, async () => {
        const app = buildApp();
        const res = await app.request("/api/config/policies.claude_compaction.threshold_percent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: raw }),
        });
        expect(res.status).toBe(400);
        const body = await res.json() as { error?: string };
        expect(body.error).toMatch(/integer|number|in \[1, 100\]/);
      });
    }

    it("accepts valid integer in range and persists to disk", async () => {
      const app = buildApp();
      const res = await app.request("/api/config/policies.claude_compaction.threshold_percent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: "60" }),
      });
      expect(res.status).toBe(200);
      expect((JSON.parse(readFileSync(configPath, "utf-8")) as { policies: { claudeCompaction: { thresholdPercent: number } } }).policies.claudeCompaction.thresholdPercent).toBe(60);
    });
  });

  it("DELETE /api/config/:key resets to default", async () => {
    store.set("workspace.slices_root", "/x");
    const app = buildApp();
    const res = await app.request("/api/config/workspace.slices_root", { method: "DELETE" });
    expect(res.status).toBe(200);
    const body = await res.json() as { resolved: { source: string } };
    expect(body.resolved.source).toBe("default");
  });

  it("POST /api/config/init-workspace creates the canonical six-item workspace", async () => {
    const root = join(tmpDir, "workspace");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { root: string; subdirs: { name: string }[]; files: { relPath: string }[] };
    expect(body.root).toBe(root);
    expect(body.subdirs.map((s) => s.name)).toEqual(["missions", "exhaust"]);
    expect(body.files.map((file) => file.relPath)).toEqual(["SPEC.md", "project.yaml", "workspace.yaml", ".gitignore"]);
    for (const path of ["SPEC.md", "project.yaml", "workspace.yaml", ".gitignore", "missions", "exhaust"]) {
      expect(existsSync(join(root, path))).toBe(true);
    }
    for (const retired of ["README.md", "STEERING.md", "artifacts", "evidence", "progress", "field-notes", "specs", "dogfood-evidence", "skills", "context", "state"]) {
      expect(existsSync(join(root, retired))).toBe(false);
    }
  });

  it("POST /api/config/init-workspace --dry-run does not write", async () => {
    const root = join(tmpDir, "ws-dry");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, dryRun: true }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(root)).toBe(false);
  });

  it("POST /api/config/init-workspace preserves existing files even with force", async () => {
    const root = join(tmpDir, "ws-existing");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "SPEC.md"), "operator-owned", "utf-8");
    const app = buildApp();
    const res = await app.request("/api/config/init-workspace", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, force: true }),
    });
    expect(res.status).toBe(200);
    expect(readFileSync(join(root, "SPEC.md"), "utf-8")).toBe("operator-owned");
  });

  it("503 when settingsStore is missing from context", async () => {
    const app = new Hono();
    app.route("/api/config", configRoutes());
    const res = await app.request("/api/config");
    expect(res.status).toBe(503);
  });

  it("project-only initialization does not consult mission-note overrides", async () => {
    const root = join(tmpDir, "project-only-workspace");
    expect(existsSync(root)).toBe(false);
    const original = process.env["OPENRIG_MISSION_NOTES_TEMPLATE_PATH"];
    process.env["OPENRIG_MISSION_NOTES_TEMPLATE_PATH"] = join(tmpDir, "does-not-exist.md");
    try {
      const app = buildApp();
      const res = await app.request("/api/config/init-workspace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ root }),
      });
      expect(res.status).toBe(200);
      expect(existsSync(root)).toBe(true);
      expect(existsSync(join(root, "missions", "getting-started"))).toBe(false);
    } finally {
      if (original === undefined) delete process.env["OPENRIG_MISSION_NOTES_TEMPLATE_PATH"];
      else process.env["OPENRIG_MISSION_NOTES_TEMPLATE_PATH"] = original;
    }
  });
});
