import nodePath from "node:path";
import { Command } from "commander";
import {
  decodeRefusalPayload,
  formatHumanRefusal,
  isDaemonResponseError,
  printRefusalHint,
  refusalHintLine,
  reportGuidedRedirect,
  reportWithheldCredentialRefusal,
} from "../daemon-refusal.js";
import fs from "node:fs";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

export interface ImportDeps extends StatusDeps {
  readFile: (path: string) => string;
}

const LONG_RUNNING_IMPORT_TIMEOUT_MS = 120_000;

function handleImportGuidedRefusal(response: { status: number; data: unknown }): boolean {
  if (reportGuidedRedirect(response, false)) return true;
  if (reportWithheldCredentialRefusal(response)) return true;
  const payload = decodeRefusalPayload(response.data);
  if (refusalHintLine(payload) === null) return false;
  console.error(formatHumanRefusal(payload, response.status));
  printRefusalHint(payload);
  process.exitCode = 1;
  return true;
}

export function importCommand(depsOverride?: ImportDeps): Command {
  const cmd = new Command("import").description("Import a rig spec from YAML");
  const getDeps = (): ImportDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
    readFile: (p) => fs.readFileSync(p, "utf-8"),
  };

  cmd
    .argument("<path>", "Path to YAML rig spec file")
    .option("--instantiate", "Instantiate the rig after import")
    .option("--materialize-only", "Create rig topology without launching sessions")
    .option("--workspace-only", "Apply only the workspace declaration to an existing rig")
    .option("--preflight", "Run preflight checks")
    .option("--target-rig <rigId>", "Target existing rig for materialization or workspace apply")
    .option("--rig-root <root>", "Root directory for pod-aware resolution")
    .option("--cwd <path>", "Override launch/materialization working directory for all members")
    .option("--task <ref>", "With --materialize-only --target-rig: the task every seat added to the existing rig is for (an open task id, for example a bead id). Required there: the daemon refuses a seat with no task (task_required), and, when a task tracker is configured (seat_tasks.command), one the tracker does not report open for each new seat (task_not_open) or cannot check (task_unknown). Recorded on each seat")
    .action(async (filePath: string, opts: { instantiate?: boolean; materializeOnly?: boolean; workspaceOnly?: boolean; preflight?: boolean; targetRig?: string; rigRoot?: string; cwd?: string; task?: string }) => {
      const deps = getDeps();

      // Read local file first (before daemon check — fail fast on missing file)
      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        console.error(`Cannot read file: ${filePath}`);
        process.exitCode = 1;
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status)) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      // Detect pod-aware specs for X-Rig-Root header
      let podAware = false;
      try { const { parse } = await import("yaml"); const parsed: unknown = parse(yaml); podAware = Boolean(parsed && typeof parsed === "object" && Array.isArray((parsed as { pods?: unknown }).pods)); } catch { /* not parseable — let daemon validate */ }
      const rigRoot = podAware
        ? (opts.rigRoot ? nodePath.resolve(opts.rigRoot) : nodePath.dirname(nodePath.resolve(filePath)))
        : undefined;
      const cwdOverride = opts.cwd ? nodePath.resolve(opts.cwd) : undefined;
      const extraHeaders = {
        ...(rigRoot ? { "X-Rig-Root": rigRoot } : {}),
        ...(cwdOverride ? { "X-Cwd-Override": cwdOverride } : {}),
      };

      if (opts.instantiate && opts.materializeOnly) {
        console.error("Choose either --instantiate or --materialize-only, not both.");
        process.exitCode = 1;
        return;
      }
      if (opts.workspaceOnly && (opts.instantiate || opts.materializeOnly || opts.preflight)) {
        console.error("--workspace-only cannot be combined with --instantiate, --materialize-only, or --preflight.");
        process.exitCode = 1;
        return;
      }
      // workspaces-gy8r: only a materialize into an existing rig adds seats that are admitted for a task; anywhere else --task would be dropped.
      if (opts.task !== undefined && !(opts.materializeOnly && opts.targetRig)) {
        console.error("--task is used only with --materialize-only --target-rig <rigId>, where it names the task every seat added to that rig is for.");
        process.exitCode = 1;
        return;
      }

      if (opts.workspaceOnly) {
        if (!opts.targetRig) {
          console.error("--workspace-only requires --target-rig <rigId>.");
          process.exitCode = 1;
          return;
        }
        const res = await client.postText<
          { rigId: string; changed: boolean; workspace: unknown }
          | { ok: false; code: string; errors?: string[]; message?: string; error?: string }
        >("/api/rigs/import/workspace", yaml, "text/yaml", { "X-Target-Rig-Id": opts.targetRig });
        if (handleImportGuidedRefusal(res)) return;
        if (isDaemonResponseError(res)) {
          const data = res.data as { errors?: string[]; message?: string; error?: string };
          const detail = data.errors?.join("\n  ") ?? data.message ?? data.error ?? `status ${res.status}`;
          console.error(`Workspace apply failed:\n  ${detail}\nFix: update the RigSpec workspace or target rig and retry.`);
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        const data = res.data as { rigId: string; changed: boolean };
        console.log(data.changed
          ? `Workspace applied to rig ${data.rigId}`
          : `Workspace already matches rig ${data.rigId}`);
        return;
      }

      if (opts.preflight) {
        const res = await client.postText<{ ready?: boolean; warnings?: string[]; errors?: string[] }>("/api/rigs/import/preflight", yaml, "text/yaml", extraHeaders);
        if (handleImportGuidedRefusal(res)) return;
        if (isDaemonResponseError(res)) {
          console.error(`Preflight failed (HTTP ${res.status}). Check your spec syntax and rig-root path.`);
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        const data = res.data;
        if (data.errors && data.errors.length > 0) {
          console.error(`Preflight errors:\n${data.errors.map((e) => `  ${e}`).join("\n")}`);
        }
        if (data.warnings && data.warnings.length > 0) {
          console.log(`Preflight warnings:\n${data.warnings.map((w) => `  ${w}`).join("\n")}`);
        }
        if (data.ready) {
          console.log("Preflight passed");
        } else {
          console.error("Preflight not ready. Fix: resolve the errors above and retry.");
          process.exitCode = 1;
        }
        return;
      }

      if (opts.materializeOnly) {
        if (!podAware) {
          console.error("Materialize-only requires a pod-aware RigSpec with pods.");
          process.exitCode = 1;
          return;
        }
        const headers = {
          ...extraHeaders,
          ...(opts.targetRig ? { "X-Target-Rig-Id": opts.targetRig } : {}),
          // workspaces-gy8r: seats added to an existing rig are admitted for this task; without one the daemon refuses and nothing is created.
          ...(opts.task !== undefined ? { "X-Seat-Task": opts.task } : {}),
        };
        const res = await client.postText<{ rigId: string; specName: string; specVersion: string; nodes: Array<{ logicalId: string; status: string }> } | { ok: false; code: string; errors?: string[]; message?: string; error?: string }>("/api/rigs/import/materialize", yaml, "text/yaml", headers);
        if (handleImportGuidedRefusal(res)) return;
        if (res.status === 409 || res.status === 400 || res.status === 404 || res.status === 503) {
          const data = res.data as { ok?: false; code?: string; errors?: string[]; message?: string; error?: string };
          if (data.code === "rig_name_running") {
            console.error(data.error ?? data.message ?? "A rig with this name is already running.");
            if (res.status === 409) printRefusalHint(data);
            process.exitCode = 1;
            return;
          }
          const detail = data.errors?.join("\n  ") ?? data.message ?? data.error ?? `status ${res.status}`;
          console.error(`Materialize failed:\n  ${detail}\nFix: update your spec or target rig and retry.`);
          if (res.status === 409) printRefusalHint(data);
          process.exitCode = 1;
          return;
        }
        if (isDaemonResponseError(res)) {
          console.error(`Materialize failed (HTTP ${res.status}). Check spec and daemon logs.`);
          printRefusalHint(res.data);
          process.exitCode = 1;
          return;
        }
        const data = res.data as { rigId: string; specName: string; specVersion: string; nodes: Array<{ logicalId: string; status: string }> };
        console.log(`Rig materialized: ${data.specName} (${data.rigId})`);
        for (const n of data.nodes) {
          console.log(`  ${n.logicalId}: ${n.status}`);
        }
        return;
      }

      if (opts.instantiate) {
        const res = await client.postText<{ rigId: string; specName: string; specVersion: string; nodes: Array<{ logicalId: string; status: string }> } | { ok: false; code: string; errors?: string[]; message?: string; error?: string }>(
          "/api/rigs/import",
          yaml,
          "text/yaml",
          extraHeaders,
          { timeoutMs: LONG_RUNNING_IMPORT_TIMEOUT_MS },
        );
        if (handleImportGuidedRefusal(res)) return;
        if (res.status === 409 || res.status === 400) {
          const data = res.data as { ok: false; code: string; errors?: string[]; message?: string; error?: string };
          if (data.code === "rig_name_running") {
            console.error(data.error ?? data.message ?? "A rig with this name is already running.");
            if (res.status === 409) printRefusalHint(data);
            process.exitCode = 1;
            return;
          }
          const detail = data.errors?.join("\n  ") ?? data.message ?? `status ${res.status}`;
          console.error(`Import failed:\n  ${detail}\nFix: check your rig spec and retry. Validate first with: rig spec validate <path>`);
          if (res.status === 409) printRefusalHint(data);
          process.exitCode = 1;
        } else if (isDaemonResponseError(res)) {
          console.error(`Import failed (HTTP ${res.status}). Check spec and daemon logs.`);
          printRefusalHint(res.data);
          process.exitCode = 1;
        } else {
          const data = res.data as { rigId: string; specName: string; specVersion: string; nodes: Array<{ logicalId: string; status: string }>; attachCommand?: string; warnings?: string[] };
          console.log(`Rig created: ${data.specName} (${data.rigId})`);
          for (const warning of data.warnings ?? []) console.warn(`Warning: ${warning}`);
          for (const n of data.nodes) {
            console.log(`  ${n.logicalId}: ${n.status}`);
          }
          if (data.attachCommand) {
            console.log(`Attach: ${data.attachCommand}`);
          }
        }
        return;
      }

      // Default: validate only
      const res = await client.postText<{ valid?: boolean; errors?: string[] }>("/api/rigs/import/validate", yaml);
      if (handleImportGuidedRefusal(res)) return;
      if (isDaemonResponseError(res)) {
        console.error(`Validation failed: invalid spec (HTTP ${res.status}). Check your YAML syntax and retry.`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      const data = res.data;
      if (data.valid) {
        console.log("Valid");
      } else {
        console.error(`Rig spec invalid:\n${(data.errors ?? []).map((e) => `  ${e}`).join("\n")}\nFix: update your spec and re-validate with: rig spec validate <path>`);
        process.exitCode = 1;
      }
    });

  return cmd;
}
