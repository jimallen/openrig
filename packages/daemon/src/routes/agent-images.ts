// Fork Primitive + Starter Agent Images v0 (PL-016) — daemon HTTP
// routes.
//
// Endpoints:
//   GET    /api/agent-images/library                — list all images (resume token redacted)
//   POST   /api/agent-images/library/sync           — re-walk discovery roots
//   GET    /api/agent-images/library/:id            — image manifest + stats (resume token redacted)
//   GET    /api/agent-images/library/:id/preview    — manifest + sized supplementary file metadata
//   POST   /api/agent-images/library/:id/pin        — pin from prune
//   POST   /api/agent-images/library/:id/unpin      — unpin
//   DELETE /api/agent-images/library/:id            — delete (subject to evidence guard unless force=true)
//   POST   /api/agent-images/snapshot               — capture a new image from a source seat
//   POST   /api/agent-images/prune                  — prune evictable images (dry-run by default)
//
// Resume tokens are NEVER returned over the wire — they're redacted at
// route boundary. Only the rigspec-instantiator (in-process) consumes
// the token directly.

import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import type { ImageRootChoice } from "../domain/agent-images/agent-image-library-service.js";
import type { SpecLibrarySource } from "../domain/agent-images/agent-image-ports.js";
import type { ForkSources } from "../domain/agent-images/fork-sources.js";
import { SeatForkService, type SeatForkOutcome } from "../domain/agent-images/ports.js";
import { convergeOp } from "../domain/topology/topology-converge.js";
import { taskRef } from "../domain/seat-tasks/seat-tasks.js";
import type { AddMemberOutcome } from "../domain/rigspec-instantiator.js";
import { AgentImageError, type AgentImageEntry } from "../domain/agent-images/agent-image-types.js";
import type { RigId } from "../domain/rig-id.js";

interface PruneBody {
  dryRun?: boolean;
  force?: boolean;
}

interface SnapshotBody {
  sourceSession?: string;
  name?: string;
  version?: string;
  notes?: string;
  estimatedTokens?: number;
  lineage?: string[];
}

interface ForkBody {
  sourceSession?: string;
  rigId?: RigId;
  pod?: string;
  /** New member id for the forked successor. */
  member?: string;
  rigRoot?: string;
  /** When true, capture + PIN a durable image and launch via mode:agent_image. */
  keepImage?: boolean;
  imageName?: string;
  imageVersion?: string;
  edges?: { from: string; to: string; kind: string }[];
  /** workspaces-gy8r: the task the forked seat is added for (`rig fork --task`). */
  task?: unknown;
}

function redactResumeToken<T extends Pick<AgentImageEntry, "sourceResumeToken">>(entry: T): Omit<T, "sourceResumeToken"> & { sourceResumeToken: string } {
  return { ...entry, sourceResumeToken: "(redacted)" };
}

/** workspaces-p646: `?root=<library root path>` names which root's copy an id means; without it, an id two roots hold is refused. */
function rootChoice(c: { req: { query: (key: string) => string | undefined } }): ImageRootChoice {
  const root = c.req.query("root");
  return root === undefined || root === "" ? {} : { root };
}

function isAmbiguous(err: unknown): err is AgentImageError {
  return err instanceof AgentImageError && err.code === "image_ambiguous";
}

export interface AgentImageRoutesDeps {
  forkSources?: ForkSources | undefined;
  /** Spec-library roots scanned by the evidence guard. v0 includes
   *  the canonical user spec directory + workspace specs root. */
  specRoots: () => readonly string[];
  /** Where the evidence guard reads the spec library's YAML files. */
  specLibrary: SpecLibrarySource;
  /** workspaces-gy8r: the rig a fork targets (the rig the add_member converge resolves), or null when there is none: its name, which a
   *  --keep-image fork admits its seat by before any capture, and the logical ids of its seats, which decide (workspaces-0zo6) whether a fork
   *  that failed after its capture created its seat. Without this lookup a --keep-image fork is refused (fail closed). */
  targetRig?: (rigId: string) => { name: string; seats: ReadonlySet<string> } | null;
}

type ForkStatus = 201 | 400 | 404 | 409 | 500 | 503;

interface ForkHttpResponse {
  status: ForkStatus;
  body: Record<string, unknown>;
}

/** The HTTP status an add_member outcome answers with. */
function addMemberStatus(outcome: AddMemberOutcome): ForkStatus {
  if (outcome.ok) return 201;
  switch (outcome.code) {
    case "rig_not_found":
    case "pod_not_found":
      return 404;
    case "member_conflict":
    case "rig_archived":
    case "task_not_open":
      return 409;
    case "edge_unresolved":
    case "validation_failed":
    case "preflight_failed":
    case "task_required":
      return 400;
    case "task_unknown":
      return 503;
    case "materialize_error":
      return 500;
  }
}

function snapshotErrorStatus(code: string): ForkStatus {
  if (code === "image_not_found") return 404;
  if (code === "runtime_mismatch") return 400;
  if (code === "image_referenced") return 409;
  return 500;
}

/** Project a domain SeatForkOutcome onto the HTTP wire status and JSON body. */
function forkOutcomeToHttp(outcome: SeatForkOutcome): ForkHttpResponse {
  switch (outcome.kind) {
    case "forked":
      return {
        status: 201,
        body: { ...outcome.outcome, ...(outcome.image ? { image: outcome.image } : {}) },
      };
    case "source_not_found":
      return { status: 404, body: { error: "session_not_found", message: outcome.message } };
    case "task_required":
      return { status: 400, body: { ok: false, code: "task_required", message: outcome.message } };
    case "resume_discovery_failed":
      return {
        status: outcome.code === "session_not_found" ? 404 : 400,
        body: { error: outcome.code, message: outcome.message },
      };
    case "resume_token_unavailable":
      return { status: 409, body: { error: "resume_token_unavailable", message: outcome.message } };
    case "target_unavailable":
      return { status: 503, body: { error: "fork_composer_unavailable", message: outcome.message } };
    case "rig_not_found":
      return { status: 404, body: { ok: false, code: "rig_not_found", message: outcome.message } };
    case "member_conflict":
      return { status: 409, body: { ok: false, code: "member_conflict", message: outcome.message } };
    case "admission_refused": {
      const status: ForkStatus = outcome.code === "task_not_open" ? 409 : outcome.code === "task_unknown" ? 503 : 400;
      return { status, body: { ok: false, code: outcome.code, message: outcome.message } };
    }
    case "snapshot_capturer_unavailable":
      return { status: 503, body: { error: "snapshot_capturer_unavailable" } };
    case "image_ambiguous":
      return {
        status: 409,
        body: { ok: false, error: outcome.code, message: outcome.message, details: outcome.details },
      };
    case "snapshot_failed":
      return {
        status: snapshotErrorStatus(outcome.code),
        body: {
          ...(outcome.okFalse ? { ok: false } : {}),
          error: outcome.code,
          message: outcome.message,
          ...(outcome.details !== undefined ? { details: outcome.details } : {}),
          ...(outcome.retainedSeat ? { retainedSeat: outcome.retainedSeat } : {}),
          ...(outcome.image ? { image: outcome.image } : {}),
        },
      };
    case "fork_launch_failed":
      return {
        status: 500,
        body: {
          ok: false,
          code: "fork_launch_failed",
          message: outcome.message,
          result: outcome.result,
          ...(outcome.retainedSeat ? { retainedSeat: outcome.retainedSeat } : {}),
          ...(outcome.image ? { image: outcome.image } : {}),
        },
      };
    case "add_member_refused":
      return {
        status: addMemberStatus(outcome.outcome),
        body: {
          ...outcome.outcome,
          ...(outcome.retainedSeat ? { ok: false, retainedSeat: outcome.retainedSeat } : {}),
          ...(outcome.message !== undefined ? { message: outcome.message } : {}),
          ...(outcome.image ? { image: outcome.image } : {}),
        },
      };
    case "fork_failed":
      return {
        status: 500,
        body: {
          ...(outcome.okFalse ? { ok: false } : {}),
          error: "fork_failed",
          message: outcome.message,
          ...(outcome.retainedSeat ? { retainedSeat: outcome.retainedSeat } : {}),
          ...(outcome.image ? { image: outcome.image } : {}),
        },
      };
    case "seat_state_unknown":
      return {
        status: 500,
        body: {
          ...(outcome.priorOutcome ? forkOutcomeToHttp(outcome.priorOutcome).body : {}),
          ok: false,
          error: "fork_failed",
          message: outcome.message,
          ...(outcome.image ? { image: outcome.image } : {}),
        },
      };
  }
}

export function agentImagesRoutes(deps: AgentImageRoutesDeps): Hono {
  const router = createRouteApp();

  router.get("/library", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    return c.json(lib.list().map(redactResumeToken));
  });

  router.post("/library/sync", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const result = lib.scan();
    return c.json({ ...result, entries: lib.list().map(redactResumeToken) });
  });

  router.post("/snapshot", async (c) => {
    const capturer = c.get("snapshotCapturer");
    if (!capturer) return c.json({ error: "snapshot_capturer_unavailable" }, 503);
    const body = (await c.req.json<SnapshotBody>().catch(() => ({}))) as SnapshotBody;
    if (!body.sourceSession || !body.name) {
      return c.json({
        error: "missing_required_fields",
        hint: "POST body must include { sourceSession, name }",
      }, 400);
    }
    try {
      const result = capturer.capture({
        sourceSession: body.sourceSession,
        name: body.name,
        version: body.version,
        notes: body.notes,
        estimatedTokens: body.estimatedTokens,
        lineage: body.lineage,
      });
      // Redact resume token in the response — operator just needs the
      // image id and on-disk path.
      return c.json({
        imageId: result.imageId,
        imagePath: result.imagePath,
        manifest: { ...result.manifest, sourceResumeToken: "(redacted)" },
      });
    } catch (err) {
      if (err instanceof AgentImageError) {
        const status = err.code === "image_not_found" ? 404
          : err.code === "runtime_mismatch" ? 400
          : err.code === "image_referenced" ? 409
          : 500;
        return c.json({ error: err.code, message: err.message, details: err.details ?? null }, status);
      }
      return c.json({ error: "snapshot_failed", message: (err as Error).message }, 500);
    }
  });

  // OPR.0.4.3.05 seat-forking closeout — the narrow daemon fork composer.
  //
  // `rig fork <source-session>` posts here. This is the ONLY net-new surface
  // in the slice: it composes the ALREADY-SHIPPED primitives (resume-token
  // discovery + add_member converge, or snapshot + pin + add_member) into one
  // operator verb. It exists server-side because the native resume id is
  // redacted at every wire boundary by design — the default one-shot fork MUST
  // resolve the token in-process so the id NEVER leaves the daemon.
  //
  //   default            → discoverResumeToken → add_member(mode: fork,
  //                        native_id) → launch. NO image. Native id stays
  //                        daemon-local (never serialized into the response).
  //   { keepImage: true } → snapshot capture → PIN (evidence-guard protection)
  //                        → add_member(mode: agent_image) → launch.
  router.post("/fork", async (c) => {
    const maybeDep = <T>(value: T): T | undefined => value;
    const sources = deps.forkSources;
    const podInstantiator = maybeDep(c.get("podInstantiator"));
    if (!sources || !podInstantiator) return c.json({ error: "fork_composer_unavailable" }, 503);

    const body = (await c.req.json<ForkBody>().catch(() => ({}))) as ForkBody;
    const { sourceSession, rigId, pod, member } = body;
    if (!sourceSession || !rigId || !pod || !member) {
      return c.json({
        error: "missing_required_fields",
        hint: "POST body must include { sourceSession, rigId, pod, member }",
      }, 400);
    }

    const seatAdmission = c.get("seatAdmission");
    const service = new SeatForkService({
      forkSources: sources,
      validateTaskRef: taskRef,
      targetRig: deps.targetRig,
      seatAdmission,
      snapshotCapturer: c.get("snapshotCapturer"),
      agentImageLibrary: c.get("agentImageLibrary"),
      addMember: async (req) => {
        const converged = await convergeOp(
          { instantiator: podInstantiator, ...(seatAdmission ? { seatAdmission } : {}) },
          req.rigId,
          { kind: "add_member", pod: req.pod, member: req.member, edges: req.edges, task: req.task },
          req.rigRoot,
        );
        if (converged.kind !== "add_member" || !converged.supported) return { supported: false };
        return { supported: true, outcome: converged.outcome };
      },
    });
    const outcome = await service.fork({
      sourceSession,
      rigId,
      pod,
      member,
      rigRoot: typeof body.rigRoot === "string" ? body.rigRoot : ".",
      keepImage: body.keepImage,
      imageName: body.imageName,
      imageVersion: body.imageVersion,
      edges: body.edges,
      task: body.task,
    });
    const http = forkOutcomeToHttp(outcome);
    return c.json(http.body, http.status);
  });

  router.post("/prune", async (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const body = (await c.req.json<PruneBody>().catch(() => ({}))) as PruneBody;
    const dryRun = body.dryRun !== false;
    const force = !!body.force;
    return c.json(lib.prune({ dryRun, force, specRoots: deps.specRoots(), specLibrary: deps.specLibrary }));
  });

  router.get("/library/:id", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    if (id === "sync" || id === "snapshot" || id === "prune") return c.notFound();
    let entry: AgentImageEntry | null;
    try {
      entry = lib.get(id, rootChoice(c));
    } catch (err) {
      if (isAmbiguous(err)) return c.json({ error: err.code, message: err.message }, 409);
      throw err;
    }
    if (!entry) return c.json({ error: `Agent image '${id}' not found in library` }, 404);
    return c.json(redactResumeToken(entry));
  });

  router.get("/library/:id/preview", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    let entry: AgentImageEntry | null;
    try {
      entry = lib.get(id, rootChoice(c));
    } catch (err) {
      if (isAmbiguous(err)) return c.json({ error: err.code, message: err.message }, 409);
      throw err;
    }
    if (!entry) return c.json({ error: `Agent image '${id}' not found in library` }, 404);
    return c.json({
      id,
      name: entry.name,
      version: entry.version,
      runtime: entry.runtime,
      sourceSeat: entry.sourceSeat,
      manifestEstimatedTokens: entry.manifestEstimatedTokens,
      derivedEstimatedTokens: entry.derivedEstimatedTokens,
      stats: entry.stats,
      lineage: entry.lineage,
      pinned: entry.pinned,
      notes: entry.notes,
      files: entry.files,
      starterSnippet: buildStarterSnippet(entry),
    });
  });

  router.post("/library/:id/pin", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    try {
      lib.pin(id, rootChoice(c));
      return c.json({ ok: true, id, pinned: true });
    } catch (err) {
      if (err instanceof AgentImageError && err.code === "image_not_found") {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof AgentImageError && err.code === "image_ambiguous") {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      return c.json({ error: "pin_failed", message: (err as Error).message }, 500);
    }
  });

  router.post("/library/:id/unpin", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    try {
      lib.unpin(id, rootChoice(c));
      return c.json({ ok: true, id, pinned: false });
    } catch (err) {
      if (err instanceof AgentImageError && err.code === "image_not_found") {
        return c.json({ error: err.code, message: err.message }, 404);
      }
      if (err instanceof AgentImageError && err.code === "image_ambiguous") {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      return c.json({ error: "unpin_failed", message: (err as Error).message }, 500);
    }
  });

  router.delete("/library/:id", (c) => {
    const lib = c.get("agentImageLibrary");
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    const force = ((c.req.query("force")) ?? "") === "true";
    const choice = rootChoice(c);
    let entry: AgentImageEntry | null;
    try {
      lib.scan(); // workspaces-p646: a delete reads the roots as they are now
      entry = lib.get(id, choice);
    } catch (err) {
      if (isAmbiguous(err)) return c.json({ error: err.code, message: err.message }, 409);
      throw err;
    }
    if (!entry) return c.json({ error: `Agent image '${id}' not found in library` }, 404);
    try {
      lib.discard(id, choice, { force, specRoots: deps.specRoots(), specLibrary: deps.specLibrary });
      return c.json({ ok: true, id, forced: force });
    } catch (err) {
      if (err instanceof AgentImageError && err.code === "image_referenced") {
        return c.json({ error: err.code, message: err.message,
          reasons: err.details?.["reasons"], references: err.details?.["references"] }, 409);
      }
      if (err instanceof AgentImageError && err.code === "image_ambiguous") {
        return c.json({ error: err.code, message: err.message }, 409);
      }
      return c.json({ error: "delete_failed", message: (err as Error).message }, 500);
    }
  });

  return router;
}

/** PRD § Item 5: review-pane "Use as starter" surface. We synthesize
 *  the agent.yaml snippet here so the UI can render it directly with
 *  no client-side templating.
 *
 *  PL-016 source-cwd behavior: when the
 *  manifest carries source_cwd, the snippet emits `cwd: <source_cwd>`
 *  ahead of the session_source block. The fork
 *  starts in the SAME directory the parent session was created in,
 *  Claude's project-dir-scoped session storage works because the jsonl
 *  file lives there. The daemon relies on provider cwd resolution and
 *  does NOT override cwd at fork dispatch. If the operator manually
 *  changes cwd, fork fails honestly with "no
 *  conversation found". Manifests without source_cwd (pre-Finding-2)
 *  render without the cwd line for back-compat. */
function buildStarterSnippet(entry: AgentImageEntry): string {
  const lines: string[] = [];
  if (entry.sourceCwd) {
    lines.push(`cwd: ${JSON.stringify(entry.sourceCwd)}`);
  }
  lines.push(
    "session_source:",
    "  mode: agent_image",
    "  ref:",
    "    kind: image_name",
    `    value: ${JSON.stringify(entry.name)}`,
    `    version: ${JSON.stringify(entry.version)}`,
  );
  return lines.join("\n") + "\n";
}
