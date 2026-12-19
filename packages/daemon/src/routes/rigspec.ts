import fs from "node:fs";
import { deployedAgentsReleaseRoot } from "../adapters/agents-release-root.js";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { Context } from "hono";
import { UnreadableNodeRowError } from "../domain/errors.js";
import { LegacyRigSpecCodec } from "../domain/rigspec-codec.js";
import { RigSpecCodec } from "../domain/rigspec-codec.js";
import { LegacyRigSpecSchema } from "../domain/rigspec-schema.js";
import { RigSpecSchema } from "../domain/rigspec-schema.js";
import { rigPreflight } from "../domain/rigspec-preflight.js";
import { flatSpecProjectRigError, unprojectedProjectRigError } from "../domain/project-rig.js";
import { RigNotFoundError } from "../domain/errors.js";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { runtimeVersionProbeCwd } from "../adapters/preflight-exec.js";
import { nodeRuntimeProbeExec } from "../adapters/node-runtime-probe-failure.js";
import { createNodeCodexProfileProbe } from "../adapters/node-codex-profile-probe.js";
import { RigSpecParseError, validateRigSpecImport } from "../domain/spec-validation-service.js";
import { guardedAgentRefFsOps } from "../adapters/node-guarded-file-reader.js";
import { rigId as mintRigId } from "../domain/rig-id.js";
import { admitSeats } from "../domain/seat-tasks/seat-admission.js";
import "./path-judge-context.js";
import type { Hono } from "hono";

export const rigspecImportRoutes: Hono = createRouteApp();

function getDeps(c: Context) {
  return {
    exporter: c.get("rigSpecExporter"),
    instantiator: c.get("rigInstantiator"),
    preflight: c.get("rigSpecPreflight"),
    podInstantiator: c.get("podInstantiator"),
    rigRepo: c.get("rigRepo"),
    rigRecords: c.get("rigRecords"),
  };
}

// GET /api/rigs/:rigId/spec -> YAML
export function handleExportYaml(c: Context): Response {
  const rawRigId = c.req.param("rigId");
  if (!rawRigId) return c.json({ error: "Missing rigId parameter" }, 400);
  const rigId = mintRigId(rawRigId);
  const { exporter } = getDeps(c);

  try {
    const spec = exporter.exportRig(rigId);
    // Detect format: pod-aware RigSpec has `pods`, legacy has `schemaVersion`
    const isPodAware = "pods" in spec;
    const yaml = isPodAware
      ? RigSpecCodec.serialize(spec)
      : LegacyRigSpecCodec.serialize(spec);
    return new Response(yaml, {
      status: 200,
      headers: { "Content-Type": "text/yaml" },
    });
  } catch (err) {
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof UnreadableNodeRowError) {
      return c.json({ error: err.message }, 409);
    }
    return c.json({ error: "Export failed" }, 500);
  }
}

// GET /api/rigs/:rigId/spec.json -> JSON
export function handleExportJson(c: Context): Response {
  const rawRigId = c.req.param("rigId");
  if (!rawRigId) return c.json({ error: "Missing rigId parameter" }, 400);
  const rigId = mintRigId(rawRigId);
  const { exporter } = getDeps(c);

  try {
    const spec = exporter.exportRig(rigId);
    return c.json(spec);
  } catch (err) {
    if (err instanceof RigNotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof UnreadableNodeRowError) {
      return c.json({ error: err.message }, 409);
    }
    return c.json({ error: "Export failed" }, 500);
  }
}

// POST /api/rigs/import -> instantiate from YAML
rigspecImportRoutes.post("/", async (c) => {
  const { instantiator, podInstantiator } = getDeps(c);
  const body = await c.req.text();

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)["pods"]);

  if (isPodAware) {
    const rigRoot = c.req.header("X-Rig-Root");
    if (!rigRoot) return c.json({ error: "X-Rig-Root header required for pod-aware specs", code: "missing_rig_root" }, 400);
    const cwdOverride = c.req.header("X-Cwd-Override") ?? undefined;

    const outcome = await podInstantiator.instantiate(body, rigRoot, { cwdOverride });
    if (!outcome.ok) {
      const status = outcome.code === "validation_failed" ? 400
        : outcome.code === "preflight_failed" ? 409
        : outcome.code === "cycle_error" ? 400
        // S5b final-fix F1: the running-name guard refusal is a conflict on the
        // direct instantiation route too — never a 500 (map consistency).
        : outcome.code === "rig_name_running" ? 409
        // #141: an import refused because a same-name rig could not be confirmed stopped.
        : outcome.code === "generation_unconfirmed" ? 409
        // A Compose project conflict is an actionable request conflict, not a server failure.
        : outcome.code === "compose_project_conflict" ? 409
        : 500;
      const body = outcome.code === "rig_name_running" || outcome.code === "generation_unconfirmed" || outcome.code === "compose_project_conflict"
        ? { ...outcome, error: outcome.message }
        : outcome;
      return c.json(body, status);
    }
    return c.json(outcome.result, 201);
  }

  // Legacy path
  let spec;
  try {
    spec = LegacyRigSpecSchema.normalize(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }
  const flatProjectRig = flatSpecProjectRigError(raw);
  if (flatProjectRig) return c.json({ error: flatProjectRig, errors: [flatProjectRig] }, 400);

  const outcome = await instantiator.instantiate(spec);
  if (!outcome.ok) {
    const status = outcome.code === "validation_failed" ? 400
      : outcome.code === "preflight_failed" ? 409
      : outcome.code === "rig_name_running" ? 409
      : 500;
    const body = outcome.code === "rig_name_running"
      ? { ...outcome, error: outcome.message }
      : outcome;
    return c.json(body, status);
  }
  return c.json(outcome.result, 201);
});

// POST /api/rigs/import/workspace -> apply only a validated workspace declaration
rigspecImportRoutes.post("/workspace", async (c) => {
  const { rigRepo, rigRecords } = getDeps(c);
  const targetRigText = c.req.header("X-Target-Rig-Id");
  if (!targetRigText) {
    return c.json({ ok: false, code: "target_rig_required", error: "X-Target-Rig-Id header required for workspace-only apply" }, 400);
  }
  const targetRigId = mintRigId(targetRigText);

  const body = await c.req.text();
  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ ok: false, code: "validation_failed", errors: [message] }, 400);
  }

  const workspace = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)["workspace"]
    : undefined;
  if (workspace === undefined || workspace === null) {
    return c.json({ ok: false, code: "workspace_required", errors: ["workspace: required for workspace-only apply"] }, 400);
  }

  const validation = RigSpecSchema.validateWorkspace(workspace);
  if (!validation.valid) {
    return c.json({ ok: false, code: "validation_failed", errors: validation.errors }, 400);
  }

  const normalizedWorkspace = RigSpecSchema.normalizeWorkspace(workspace);
  if (!normalizedWorkspace) {
    throw new Error("Validated workspace could not be normalized");
  }
  if (!rigRepo.getRig(targetRigId)) {
    return c.json({ ok: false, code: "target_rig_not_found", error: `Rig not found: ${targetRigId}` }, 404);
  }

  // workspaces-43k2.34: the compare and the write are the RigRecords port's, one transaction. Where the daemon did not wire it this answers
  // 503, as archive and delete do, never a silent no-op.
  if (!rigRecords) return c.json({ ok: false, code: "rig_records_unavailable", error: "rig records unavailable" }, 503);
  const { changed } = rigRecords.setWorkspace(targetRigId, normalizedWorkspace);

  return c.json({ rigId: targetRigId, changed, workspace: normalizedWorkspace });
});

// POST /api/rigs/import/materialize -> create rig topology without launching
rigspecImportRoutes.post("/materialize", async (c) => {
  const { podInstantiator } = getDeps(c);
  const body = await c.req.text();

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ error: message, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)["pods"]);
  if (!isPodAware) {
    return c.json({ error: "materialize-only requires a pod-aware RigSpec", code: "pod_aware_required" }, 400);
  }

  const rigRoot = c.req.header("X-Rig-Root");
  if (!rigRoot) return c.json({ error: "X-Rig-Root header required for pod-aware specs", code: "missing_rig_root" }, 400);

  const targetRigText = c.req.header("X-Target-Rig-Id");
  const targetRigId = targetRigText === undefined ? undefined : mintRigId(targetRigText);
  const cwdOverride = c.req.header("X-Cwd-Override") ?? undefined;
  // workspaces-gy8r: seats added to an existing rig (X-Target-Rig-Id) are admitted for the one task X-Seat-Task names (`rig import
  // --materialize-only --target-rig <id> --task <ref>`); a refusal creates nothing. A new rig's base seats are not admitted (reported).
  const seatTask = c.req.header("X-Seat-Task");
  const seatAdmission = c.get("seatAdmission");
  const outcome = await podInstantiator.materialize(body, rigRoot, {
    targetRigId,
    cwdOverride,
    admitSeats: (seats) => admitSeats(seats, seatTask, seatAdmission),
  });
  if (!outcome.ok) {
    const status = outcome.code === "validation_failed" || outcome.code === "task_required" ? 400
      : outcome.code === "preflight_failed" ? 409
      : outcome.code === "target_rig_not_found" ? 404
      : outcome.code === "materialize_conflict" || outcome.code === "task_not_open" || outcome.code === "rig_archived" ? 409
      : outcome.code === "rig_name_running" ? 409
      : outcome.code === "task_unknown" ? 503
      : 500;
    const body = outcome.code === "rig_name_running"
      ? { ...outcome, error: outcome.message }
      : outcome;
    return c.json(body, status);
  }
  return c.json(outcome.result, 201);
});

// POST /api/rigs/import/validate -> validate only (auto-detects format)
rigspecImportRoutes.post("/validate", async (c) => {
  const body = await c.req.text();
  try {
    return c.json(validateRigSpecImport(body));
  } catch (err) {
    if (!(err instanceof RigSpecParseError)) throw err;
    return c.json({ valid: false, errors: [err.message] }, 400);
  }
});

// POST /api/rigs/import/preflight -> validate + preflight (auto-detects format)
rigspecImportRoutes.post("/preflight", async (c) => {
  const { preflight, podInstantiator } = getDeps(c);
  const body = await c.req.text();

  let raw: unknown;
  try {
    raw = RigSpecCodec.parse(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ valid: false, errors: [message] }, 400);
  }

  const isPodAware = raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)["pods"]);
  if (isPodAware) {
    const rigRoot = c.req.header("X-Rig-Root");
    if (!rigRoot) return c.json({ ready: false, errors: ["X-Rig-Root header required for pod-aware specs"], warnings: [] }, 400);
    // Import reports validation errors before the project-rig refusal; preflight keeps that order so a
    // user fixes everything in one round. It runs regardless of X-Cwd-Override: import does not project
    // with it either (only `rig up --cwd` does), so no header makes a raw project_rig spec launchable.
    const validation = RigSpecSchema.validate(raw);
    if (!validation.valid) return c.json({ ready: false, errors: validation.errors, warnings: [] });
    const unprojected = unprojectedProjectRigError(raw);
    if (unprojected) return c.json({ ready: false, errors: [unprojected], warnings: [] });
    const cwdOverride = c.req.header("X-Cwd-Override") ?? undefined;
    const fsOps = { ...guardedAgentRefFsOps, agentsReleaseRoot: deployedAgentsReleaseRoot(), pathJudgeIo: c.get("pathJudgeIo"), readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) };
    const { execSync } = await import("node:child_process");
    const exec = (cmd: string): Promise<string> => {
      try {
        return Promise.resolve(runSyncSite("rigspec.import.preflight", () =>
          execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000, cwd: runtimeVersionProbeCwd(cmd) })
        ));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    };
    const includeFootprints = c.req.header("X-Include-Footprints") === "1" || c.req.query("footprints") === "1";
    const result = await rigPreflight({
      host: c.get("hostEnvironment"),
      rigSpecYaml: body,
      rigRoot,
      cwdOverride,
      fsOps,
      skillsRoot: typeof podInstantiator.resolveSkillsRoot === "function" ? podInstantiator.resolveSkillsRoot() : undefined,
      ...podInstantiator.catalogJudge(),
      hostSelector: typeof podInstantiator.resolveSpecHostSelector === "function" ? podInstantiator.resolveSpecHostSelector() : {},
      probeExec: nodeRuntimeProbeExec(exec),
      probeCodexProfile: createNodeCodexProfileProbe(exec),
      ...(includeFootprints ? { includeFootprints: true } : {}),
      probeSeatRuntime: typeof podInstantiator.runtimePorts === "function" ? podInstantiator.runtimePorts().probeSeatRuntime : undefined,
    });
    return c.json(result);
  }

  // Legacy
  let spec;
  try {
    spec = LegacyRigSpecSchema.normalize(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return c.json({ valid: false, errors: [message] }, 400);
  }
  const flatProjectRig = flatSpecProjectRigError(raw);
  if (flatProjectRig) return c.json({ ready: false, errors: [flatProjectRig], warnings: [] });

  const result = await preflight.check(spec);
  return c.json(result);
});
