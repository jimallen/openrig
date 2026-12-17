import { Hono, type Context } from "hono";
import { proofSourceObservation } from "../domain/proof/source-watch.js";
import { selectProofTarget } from "../domain/proof/ports.js";
import type { SliceIndexer } from "../domain/slices/slice-indexer.js";
import type { EventBus } from "../domain/event-bus.js";
import { JudgmentError, evidenceAt, isSliceScope, readSliceReadiness, readMissionReadiness, readProjectReadiness, recordJudgment, resolveProofScope, resolveProjectRoot, type JudgeInput } from "../domain/proof/judgments.js";
import { nodeProofFs } from "../adapters/node-proof-fs.js";
import { systemClock } from "../adapters/system-clock.js";
import { resolveRecordedProvenance, requireActingIdentity, unprovenSeatRefusal } from "./require-sender-identity.js";
import { projectByIdFromContext } from "./project-read-http.js";
import { ProjectReadError } from "../domain/workspace/project-catalog.js";

export function proofRoutes(): Hono {
  const app = new Hono();
  app.onError((e, c) => {
    if (e instanceof JudgmentError) return c.json({ error: e.code, message: e.message }, e.status as 400);
    return c.json({ error: "proof_unavailable", message: e.message }, 503);
  });
  const indexer = (c: Context): SliceIndexer => {
    const value = c.get("sliceIndexer");
    if (!value?.isReady()) throw new JudgmentError("workspace_unavailable", "Configure the daemon workspace before reading or recording judgments", 503);
    return value;
  };
  /**
   * The missions root a proof read/judgment resolves against. Unqualified scopes keep the daemon's
   * selected workspace (`workspace.slices_root`). A project named by `--project`/`project` or by a
   * `<project-id>:` scope prefix resolves through the workspace catalog entry's root and missions root,
   * so contained() is then applied per project root.
   */
  /** Whether `scope` names an existing directory, as written, under `root` (never outside it). */
  const existsAt = (root: string | null, scope: string) => {
    if (!root) return false;
    try { resolveProofScope(root, scope, nodeProofFs); return true; } catch { return false; }
  };
  /** A catalog failure as the proof routes report it, whichever form (prefix or --project) named the project. */
  const catalogError = (e: unknown) => e instanceof ProjectReadError
    ? new JudgmentError(e.code, e.message, e.code === "project_not_found" ? 404 : e.code === "invalid_project" ? 400 : 409)
    : e;
  /** A catalog project by id, or null when the catalog has no such project (other catalog failures still throw). */
  const catalogued = (c: Parameters<typeof indexer>[0], id: string) => {
    try { return projectByIdFromContext(c, id); }
    catch (e) { if (e instanceof ProjectReadError && (e.code === "project_not_found" || e.code === "invalid_project")) return null; throw catalogError(e); }
  };
  const workspaceRoot = (c: Parameters<typeof indexer>[0]) => {
    const value = c.get("sliceIndexer");
    return value?.isReady() ? value.slicesRoot : null;
  };
  const target = (c: Parameters<typeof indexer>[0], rawScope: string | undefined, project: unknown, expectedRoot?: unknown) => {
    return selectProofTarget({ rawScope, project, expectedRoot }, {
      catalogued: (id) => catalogued(c, id),
      project: (id) => {
        try { return projectByIdFromContext(c, id); }
        catch (error) { throw catalogError(error); }
      },
      workspaceRoot: () => workspaceRoot(c),
      workspaceOwner: () => indexer(c),
      scopeExists: existsAt,
    });
  };
  // Catalog-project reads have no source watcher (it observes the daemon's selected workspace only), so their
  // freshness is reported as unverified rather than borrowing the selected workspace's state.
  const observation = (c: Parameters<typeof indexer>[0], project: { id: string; root: string } | null) =>
    project ? { state: "unavailable" as const, revision: "unverified" } : proofSourceObservation(c.get("proofSourceWatch"));
  app.get("/", c => {
    const { root, evidenceRoot, scope, project } = target(c, c.req.query("scope"), c.req.query("project"), c.req.query("projectRoot"));
    const common = { sourceObservation: observation(c, project), ...(project ? { project } : {}) };
    // A catalog project's own root bounds policy, scope identity and evidence (never an ancestor's project.yaml).
    const bound = project?.root;
    if (!scope) return c.json({ ...readProjectReadiness(root, nodeProofFs, undefined, bound), ...common });
    const dir = resolveProofScope(root, scope, nodeProofFs);
    if (!isSliceScope(dir)) return c.json({ ...readMissionReadiness(dir, nodeProofFs, undefined, bound), ...common });
    const refs = c.req.queries("evidence") ?? [];
    // A catalog project prepares against its own root; an unqualified read uses the owning project root (#394).
    let preparedRoot = evidenceRoot;
    if (refs.length && !project) {
      try { preparedRoot = resolveProjectRoot(dir, nodeProofFs); }
      catch { /* Manifestless legacy reads retain their existing preparation root. */ }
    }
    return c.json({ ...readSliceReadiness(dir, nodeProofFs, undefined, bound), ...common, ...(refs.length ? { preparedEvidence: refs.map(ref => evidenceAt(preparedRoot, dir, ref, nodeProofFs)) } : {}) });
  });
  app.post("/judge", async c => {
    const unproven = unprovenSeatRefusal(c, "proof.judge"); // workspaces-8en0: first, before the body is read or anything is looked up
    if (unproven) return unproven;
    const rawBody = await c.req.json<unknown>().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) throw new JudgmentError("judgment_invalid", "Provide scope, item, expected revision/predecessor and evidence references; rig proof judge resolves these in the ordinary path");
    const fields = rawBody as Record<string, unknown>;
    if (typeof fields["scope"] !== "string" || typeof fields["item"] !== "string" || typeof fields["expectedRevision"] !== "string" || !(fields["expectedPrevious"] === null || typeof fields["expectedPrevious"] === "string") || (fields["evidence"] !== undefined && (!Array.isArray(fields["evidence"]) || fields["evidence"].some((e: unknown) => typeof e !== "string")))) throw new JudgmentError("judgment_invalid", "Provide scope, item, expected revision/predecessor and evidence references; rig proof judge resolves these in the ordinary path");
    const rawSubject = fields["subject"];
    if ((fields["actorSession"] !== undefined && typeof fields["actorSession"] !== "string") || typeof fields["reason"] !== "string" || (fields["operationId"] !== undefined && (typeof fields["operationId"] !== "string" || !fields["operationId"].trim())) || (rawSubject !== undefined && (!rawSubject || typeof rawSubject !== "object" || Array.isArray(rawSubject) || typeof (rawSubject as Record<string, unknown>)["kind"] !== "string" || typeof (rawSubject as Record<string, unknown>)["ref"] !== "string")) || (fields["replace"] !== undefined && typeof fields["replace"] !== "boolean")) throw new JudgmentError("judgment_invalid", "Reason, operation identity and subject must have their declared types");
    if (fields["expectedEvidence"] !== undefined && (!Array.isArray(fields["expectedEvidence"]) || fields["expectedEvidence"].some((e: unknown) => !e || typeof e !== "object" || typeof (e as Record<string, unknown>)["ref"] !== "string" || typeof (e as Record<string, unknown>)["sha256"] !== "string"))) throw new JudgmentError("judgment_invalid", "Expected evidence must be prepared reference/digest pairs");
    const body = rawBody as JudgeInput & { actorSession?: string; project?: string; projectRoot?: string };
    if (body.subject?.comparison !== undefined && typeof body.subject.comparison !== "string") throw new JudgmentError("judgment_invalid", "Comparison must be an evidence reference");
    const identity = requireActingIdentity(c, { verb: "proof judgment", route: "proof.judge", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const { project: reqProject, projectRoot: reqProjectRoot, ...input } = body;
    const { root, scope, owner, project } = target(c, body.scope, reqProject, reqProjectRoot);
    if (scope === undefined) throw new Error("Proof judgment target resolved without a scope");
    const result = recordJudgment(root, { ...input, scope }, identity.session, resolveRecordedProvenance(c, identity), project?.root, nodeProofFs, systemClock);
    owner?.invalidate();
    // The receipt is already durable. A lost notification must not turn a committed write into a claimed rollback.
    let notification = "unchanged";
    if (!result.replayed) {
      try {
        const bus = c.get("eventBus") as EventBus | undefined;
        if (!bus) notification = "unavailable; direct reads are current, quiet refresh repairs views";
        else { bus.emit({ type: "proof.judged", scope: body.scope, revision: result.readiness.revision }); notification = "emitted"; }
      } catch { notification = "unavailable; quiet refresh repairs views"; }
    }
    return c.json({ ...result, notification }, result.replayed ? 200 : 201);
  });
  return app;
}
