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

import { Hono } from "hono";
import type { AgentImageLibraryService, ImageRootChoice } from "../domain/agent-images/agent-image-library-service.js";
import type { SnapshotCapturer } from "../domain/agent-images/snapshot-capturer.js";
import { evaluateProtection } from "../domain/agent-images/evidence-guard.js";
import type { SpecLibrarySource } from "../domain/agent-images/agent-image-ports.js";
import type { ForkSources } from "../domain/agent-images/fork-sources.js";
import { convergeOp } from "../domain/topology-converge.js";
import { admitSeat, noAdmissionWired, type SeatAdmission, type SeatAdmissionVerdict } from "../domain/seat-tasks/seat-admission.js";
import { qualifyLogicalId } from "../domain/logical-id.js";
import { deriveCanonicalSessionName } from "../domain/session-name.js";
import { taskRef } from "../domain/seat-tasks/seat-tasks.js";
import type { AddMemberOutcome, PodRigInstantiator } from "../domain/rigspec-instantiator.js";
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

interface DeleteQuery {
  force?: boolean;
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
  edges?: Array<{ from: string; to: string; kind: string }>;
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
  forkSources?: ForkSources;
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

/** How one fork attempt ended: the status and body it answers with, and the add_member outcome when convergence returned one. */
interface ForkResult {
  status: ForkStatus;
  body: Record<string, unknown>;
  outcome?: AddMemberOutcome;
}

/** The status an add_member outcome answers with. */
function addMemberStatus(outcome: AddMemberOutcome): ForkStatus {
  if (outcome.ok) return 201;
  switch (outcome.code) {
    case "rig_not_found":
    case "pod_not_found":
      return 404;
    case "member_conflict":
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

/** The image a --keep-image fork installed: where it is (the path its capture returned) and how the answer names it. */
interface KeptImage {
  dir: string;
  image: { id: string; name: string; version: string; pinned: boolean };
}

/** Why a kept image could not be removed: the removal's own failure, and the unpin's when that failed first. */
interface KeptImageCleanup {
  discardFailed: string;
  unpinFailed?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Unpin, then remove, the exact image a fork installed (by its path). Never throws: undefined when it is gone, else what failed. */
function discardKeptImage(lib: AgentImageLibraryService, kept: KeptImage): KeptImageCleanup | undefined {
  let unpinFailed: string | undefined;
  if (kept.image.pinned) {
    try {
      lib.unpinInstalled(kept.dir);
      kept.image.pinned = false;
    } catch (err) {
      unpinFailed = errorMessage(err);
    }
  }
  try {
    lib.discardInstalled(kept.dir);
    return undefined;
  } catch (err) {
    return { discardFailed: errorMessage(err), ...(unpinFailed !== undefined ? { unpinFailed } : {}) };
  }
}

/** A snapshot or pin that threw, as the fork's answer. */
function snapshotFailure(err: unknown): ForkResult {
  if (err instanceof AgentImageError) {
    const status = err.code === "image_not_found" ? 404 : err.code === "runtime_mismatch" ? 400 : err.code === "image_referenced" ? 409 : 500;
    return { status, body: { error: err.code, message: err.message, details: err.details ?? null } };
  }
  return { status: 500, body: { error: "fork_snapshot_failed", message: errorMessage(err) } };
}

export function agentImagesRoutes(deps: AgentImageRoutesDeps): Hono {
  const router = new Hono();

  router.get("/library", (c) => {
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    return c.json(lib.list().map(redactResumeToken));
  });

  router.post("/library/sync", (c) => {
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const result = lib.scan();
    return c.json({ ...result, entries: lib.list().map(redactResumeToken) });
  });

  router.post("/snapshot", async (c) => {
    const capturer = c.get("snapshotCapturer" as never) as SnapshotCapturer | undefined;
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
    const sources = deps.forkSources;
    const podInstantiator = c.get("podInstantiator" as never) as PodRigInstantiator | undefined;
    if (!sources || !podInstantiator) return c.json({ error: "fork_composer_unavailable" }, 503);

    const body = (await c.req.json<ForkBody>().catch(() => ({}))) as ForkBody;
    const sourceSession = body.sourceSession;
    const rigId = body.rigId;
    const pod = body.pod;
    const member = body.member;
    if (!sourceSession || !rigId || !pod || !member) {
      return c.json({
        error: "missing_required_fields",
        hint: "POST body must include { sourceSession, rigId, pod, member }",
      }, 400);
    }
    const rigRoot = typeof body.rigRoot === "string" ? body.rigRoot : ".";
    // Resolve the source seat's launch shape so the successor mirrors it
    // (agent_ref / profile / cwd / codex profile). The native resume id is
    // NOT read here — it is resolved separately below and kept daemon-local.
    const source = sources.source(sourceSession);
    if (!source) {
      return c.json({
        error: "session_not_found",
        message: `Source session '${sourceSession}' not found. Run 'rig ps --nodes' to see what's running.`,
      }, 404);
    }

    // workspaces-gy8r: refuse a fork with no well-formed task after the read-only source lookup and BEFORE any snapshot or image pin,
    // so a refused fork leaves nothing behind and an unknown source is still session_not_found. The
    // admission gate in the converge op makes the full check (the tracker); this is only its first rule, applied early.
    if (taskRef(body.task) === null) {
      return c.json({
        ok: false,
        code: "task_required",
        message: "A seat is forked only for a task: name it with --task <ref> (an open task id: letters, digits and . _ : / # -, at most 200 characters). Nothing was created.",
      }, 400);
    }

    const logicalId = qualifyLogicalId(pod, member);
    // Resolve the source seat's launch shape so the successor mirrors it; the session source says how it starts (a native id or an image).
    const memberFragment = (sessionSource: Record<string, unknown>): Record<string, unknown> => ({
      id: member,
      runtime: source.runtime,
      ...(source.agentRef ? { agent_ref: source.agentRef } : {}),
      ...(source.profile ? { profile: source.profile } : {}),
      ...(source.cwd ? { cwd: source.cwd } : {}),
      ...(source.codexConfigProfile ? { codex_config_profile: source.codexConfigProfile } : {}),
      ...(source.permissionPolicy ? { permission_policy: source.permissionPolicy } : {}),
      // OPR.0.5.6.23 member (b): every node-carried optional rides the fork.
      ...(source.model ? { model: source.model } : {}),
      ...(source.role ? { role: source.role } : {}),
      ...(source.restorePolicy ? { restore_policy: source.restorePolicy } : {}),
      ...(source.label ? { label: source.label } : {}),
      session_source: sessionSource,
    });
    // The add_member converge every fork ends in. The outcome never carries the native id (add_member persists no session_source;
    // RigRepository.addNode stores no agent-image reference).
    const addForkedSeat = async (sessionSource: Record<string, unknown>): Promise<ForkResult> => {
      const seatAdmission = c.get("seatAdmission" as never) as SeatAdmission | undefined;
      const converged = await convergeOp(
        { instantiator: podInstantiator, ...(seatAdmission ? { seatAdmission } : {}) },
        rigId,
        { kind: "add_member", pod, member: memberFragment(sessionSource), edges: body.edges, task: body.task },
        rigRoot,
      );
      if (converged.kind !== "add_member" || !converged.supported) {
        return { status: 500, body: { error: "fork_failed", message: "Unexpected converge result for fork add_member" } };
      }
      if (converged.outcome.ok && converged.outcome.result.node.status === "failed") {
        const node = converged.outcome.result.node;
        return { status: 500, body: { ok: false, code: "fork_launch_failed", message: `Fork created seat ${node.logicalId}, but launch failed: ${node.error ?? "unknown error"}. The seat remains for inspection.`, result: converged.outcome.result }, outcome: converged.outcome };
      }
      return { status: addMemberStatus(converged.outcome), body: { ...converged.outcome }, outcome: converged.outcome };
    };

    if (!body.keepImage) {
      // Default one-shot: resolve the native resume id server-side. Honest
      // rejection on terminal / no-token — NEVER fabricate (resume-honesty).
      const discovery = sources.resumeToken(sourceSession);
      if (!discovery.ok) {
        const status = discovery.failure.code === "session_not_found" ? 404 : 400;
        return c.json({ error: discovery.failure.code, message: discovery.failure.message }, status);
      }
      const nativeId = discovery.result.nativeId;
      if (!nativeId) {
        return c.json({
          error: "resume_token_unavailable",
          message: `Could not discover a resume token for ${discovery.result.runtime} source session '${sourceSession}'. The seat may not have a native conversation id yet — try again after it has produced output. No token was fabricated and no fresh seat was cold-started.`,
        }, 409);
      }
      // The native id is used ONLY to build the in-process member fragment. It is deliberately NOT echoed in the response (kept
      // daemon-local, consistent with the route redaction boundary).
      const result = await addForkedSeat({ mode: "fork", ref: { kind: "native_id", value: nativeId } });
      return c.json(result.body, result.status);
    }

    // --keep-image: durable image → PIN-ON-KEEP (the evidence guard protects pinned images from prune/delete) → agent_image launch. The
    // native id is captured into the manifest (redacted at every route boundary) and is consumed only in-process by the instantiator.
    //
    // workspaces-gy8r (verify-qa, 2026-12-01: a refused --keep-image fork left its snapshot pinned): the FULL admission, tracker included,
    // runs before any capture or pin, so a refusal leaves no image. The converge gate below admits again (same seat, same task).
    const target = deps.targetRig ? deps.targetRig(rigId) : undefined;
    if (target === undefined) return c.json({ error: "fork_composer_unavailable", message: "The fork cannot check its seat's task before keeping an image." }, 503);
    if (target === null) return c.json({ ok: false, code: "rig_not_found", message: `Rig "${rigId}" not found. Nothing was created.` }, 404);
    if (target.seats.has(logicalId)) {
      return c.json({ ok: false, code: "member_conflict", message: `Member "${logicalId}" already exists in rig "${target.name}". Pick a different member id, or remove the existing seat first. Nothing was created.` }, 409);
    }
    const seat = { rigName: target.name, logicalId, sessionName: deriveCanonicalSessionName(pod, member, target.name) };
    const admission = c.get("seatAdmission" as never) as SeatAdmission | undefined;
    const verdict: SeatAdmissionVerdict = admission ? await admitSeat(seat, body.task, admission) : noAdmissionWired(seat);
    if (!verdict.admitted) {
      const status = verdict.code === "task_not_open" ? 409 : verdict.code === "task_unknown" ? 503 : 400;
      return c.json({ ok: false, code: verdict.code, message: verdict.message }, status);
    }
    const capturer = c.get("snapshotCapturer" as never) as SnapshotCapturer | undefined;
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
    if (!capturer || !lib) return c.json({ error: "snapshot_capturer_unavailable" }, 503);
    const imageName = (body.imageName && body.imageName.trim()) || `fork-${member}`;
    const version = (body.imageVersion && body.imageVersion.trim()) || "1";

    try {
      lib.assertCaptureUnambiguous(imageName, version, capturer.targetRoot);
    } catch (err) {
      if (isAmbiguous(err)) return c.json({ ok: false, error: err.code, message: `${err.code}: ${err.message}`, details: err.details ?? null }, 409);
      return c.json({ ok: false, error: "fork_snapshot_failed", message: errorMessage(err) }, 500);
    }

    // workspaces-0zo6 (verify-qa, gy8r fix reviews): once the capture has returned, every exit passes the one `finally` below. Convergence
    // admits again and can refuse (a task closed meanwhile, a member_conflict), anything after the capture can throw (the pin, convergence,
    // the seat lookup), and whatever ends the attempt, the image stays only when this fork created its seat. Otherwise the exact image this
    // fork installed (its path, never an id: workspaces-p646) is unpinned, then removed.
    let installed: KeptImage | undefined;
    let result: ForkResult | undefined;
    let keep = false;
    let cleanup: KeptImageCleanup | undefined;
    try {
      let converging = false;
      try {
        const cap = capturer.capture({ sourceSession, name: imageName, version });
        installed = { dir: cap.imagePath, image: { id: cap.imageId, name: imageName, version, pinned: false } };
        // PIN-ON-KEEP: protection is the evidence guard's PINNED reason, an explicit + shipped mechanism that survives prune/delete.
        lib.pinInstalled(cap.imagePath);
        installed.image.pinned = true;
        converging = true;
        result = await addForkedSeat({ mode: "agent_image", ref: { kind: "image_name", value: imageName, version } });
      } catch (err) {
        result = converging ? { status: 500, body: { error: "fork_failed", message: errorMessage(err) } } : snapshotFailure(err);
      }
      // The image stays when this fork created its seat: it succeeded, or it failed after the seat existed (a launch failure, whose
      // first-start retry needs the image). A member_conflict is never this fork's seat, even when one exists by now (the seat was absent
      // before the capture, checked above, so a seat present after any other failure is this fork's).
      const outcome = result.outcome;
      keep = installed !== undefined && (outcome?.ok === true
        || (!(outcome && !outcome.ok && outcome.code === "member_conflict") && deps.targetRig?.(rigId)?.seats.has(logicalId) === true));
    } catch (err) {
      // Whether this fork created its seat could not be checked (the seat lookup threw): the image is not kept, and the answer says so.
      result = { status: 500, body: { ...(result?.body ?? {}), ok: false, error: "fork_failed",
        message: `The state of seat ${logicalId} in rig ${target.name} (${rigId}) is unknown: the forked seat could not be checked after the fork: ${errorMessage(err)}. Check the rig and seat.` } };
    } finally {
      if (installed && !keep) cleanup = discardKeptImage(lib, installed);
    }
    if (!installed || keep) {
      if (installed && keep && (result.status >= 400 || result.body.ok === false)) {
        const failure = errorMessage(result.body.message ?? "Fork failed");
        const message = `${failure}${/[.!?]$/.test(failure) ? "" : "."} Kept seat ${logicalId} and image ${installed.image.name} v${installed.image.version} pinned for retry.`;
        return c.json({ ...result.body, ok: false, retainedSeat: logicalId, message, image: installed.image }, result.status >= 400 ? result.status : 500);
      }
      return c.json(installed ? { ...result.body, image: installed.image } : result.body, result.status);
    }
    // The image could not be removed: name it and every failure, rather than answer as if nothing were left.
    if (cleanup) return c.json({ ...result.body, image: { ...installed.image, ...cleanup } }, result.status);
    return c.json(result.body, result.status);
  });

  router.post("/prune", async (c) => {
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const body = (await c.req.json<PruneBody>().catch(() => ({}))) as PruneBody;
    const dryRun = body.dryRun !== false;
    const force = !!body.force;
    const images = lib.list();
    const protections = evaluateProtection({
      images,
      specRoots: deps.specRoots(),
      specLibrary: deps.specLibrary,
    });
    const protectedImages = protections.filter((p) => p.protected);
    const evictable = protections.filter((p) => !p.protected);
    if (dryRun) {
      return c.json({
        dryRun: true,
        protected: protectedImages,
        evictable: evictable.map((p) => ({ imageId: p.imageId, imageName: p.imageName, imageVersion: p.imageVersion })),
      });
    }
    // Real prune: delete evictable images. Force overrides the guard
    // — protected images get deleted too. CATASTROPHIC bounce risk on
    // force; surface it visibly in the response.
    const targets = force ? protections : evictable;
    const deleted: string[] = [];
    // workspaces-p646: each error carries the refusal's message and details, as the single-image routes do, so a shared id's error names its roots.
    const errors: Array<{ imageId: string; error: string; message: string; details: Record<string, unknown> | null }> = [];
    // workspaces-p646: list() holds every copy, so an id two roots hold appears twice; it is tried once, and discard refuses it.
    const tried = new Set<string>();
    for (const t of targets) {
      if (tried.has(t.imageId)) continue;
      tried.add(t.imageId);
      try {
        lib.discard(t.imageId);
        deleted.push(t.imageId);
      } catch (err) {
        if (err instanceof AgentImageError && err.code === "image_not_found") continue;
        errors.push(err instanceof AgentImageError
          ? { imageId: t.imageId, error: err.code, message: err.message, details: err.details ?? null }
          : { imageId: t.imageId, error: (err as Error).message, message: (err as Error).message, details: null });
      }
    }
    lib.scan();
    return c.json({
      dryRun: false,
      forced: force,
      deleted,
      errors,
      protected: force ? [] : protectedImages,
    });
  });

  router.get("/library/:id", (c) => {
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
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
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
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
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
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
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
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
    const lib = c.get("agentImageLibrary" as never) as AgentImageLibraryService | undefined;
    if (!lib) return c.json({ error: "agent_image_library_unavailable" }, 503);
    const id = c.req.param("id");
    const force = ((c.req.query("force") as string | undefined) ?? "") === "true";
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
    // Evidence guard for non-force deletes.
    if (!force) {
      const protections = evaluateProtection({
        images: lib.list(),
        specRoots: deps.specRoots(),
        specLibrary: deps.specLibrary,
      });
      const status = protections.find((p) => p.imageId === id);
      if (status && status.protected) {
        return c.json({
          error: "image_referenced",
          message: `Agent image '${id}' is protected: ${status.reasons.join(", ")}. Use force=true to override.`,
          reasons: status.reasons,
          references: status.references,
        }, 409);
      }
    }
    try {
      lib.discard(id, choice);
      return c.json({ ok: true, id, forced: force });
    } catch (err) {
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
