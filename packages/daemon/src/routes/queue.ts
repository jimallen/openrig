import { jsonBody } from "./json-body.js";
import type { Hono, Context } from "hono";
import { createRouteApp, unreadableRowErrorResponse } from "../middleware/json-body-error.js";
import { TargetNodeAdmissionError, targetNode, type TargetNode } from "../domain/seat-messaging/target-node.js";
import { isPriorNodeDestination, listingDestinationClassifier, type DestinationClassifier, type DestinationNodeStatus } from "../domain/queue/queue-destination-node.js";
import { streamSSE } from "hono/streaming";
import type { EventBus } from "../domain/event-bus.js";
import type {
  QueueRepository,
  QueuePriority,
  QueueState,
} from "../domain/queue-repository.js";
import { QueueRepositoryError, isHumanAttention, newQitemId, deriveCrossHostSuccessorId, stampSelfHostSuffix } from "../domain/queue-repository.js";
import type { QueueItem, QueueCreateInput } from "../domain/queue-repository.js";
import { decideTargetRepo, sourceWorkspacesFromRigs, type SourceWorkspaces } from "../domain/queue/queue-target-repo.js";
import { requireSenderIdentity, resolveRecordedProvenance, ORIGIN_UNKNOWN_HEADER, transportSenderSession, requireActingIdentity } from "./require-sender-identity.js";
import { hostname as osHostname } from "node:os";
import type { InboxHandler } from "../domain/inbox-handler.js";
import { InboxHandlerError } from "../domain/inbox-handler.js";
import { DAEMON_OUTBOX_ID_PREFIXES, publicOutboxEntry, type OutboxCustody } from "../domain/outbox-handler.js";
import { admitCallerOutboxId, admitSteeredWake } from "../domain/seat-messaging/message-admission.js";
import { messageBodiesForReader } from "../domain/message-body-access.js";
import { aggregateAttention } from "../domain/feed/attention-aggregator.js";
import type { AttentionItem } from "../domain/feed/attention-aggregator.js";
import { loadHostRegistry, resolveHost } from "../domain/hosts/hosts-registry-reader.js";
import { getSelfHostId, resolvesToLocalHost } from "../domain/hosts/fanout-contract.js";
import { nodeCredentialFileReader } from "../adapters/node-credential-file-reader.js";
import { contextRemoteDaemonClient, nodeRemoteDaemonClient } from "../adapters/remote-daemon-http.js";
import { deriveCurrentWork, deriveRole, deriveWorkCandidates, type RoleOrientation } from "../domain/current-work.js";
import { nodeCurrentWorkFiles } from "../adapters/node-current-work-files.js";
import type { HumanQuestion } from "../domain/human-questions.js";
import { queryLimit } from "./query-limit.js";
import { UnreadableRowError } from "../domain/unreadable-row.js";
import { EdgContinuationError, type CrossHostSuccessorCreateResult } from "../domain/edg-continuation/ports.js";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import type { UnmatchedDestinationSeat } from "../domain/seat-destination.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";

/**
 * Coordination L3 — Queue HTTP routes (PL-004 Phase A).
 *
 * Host-scoped. Backs `rig queue create|claim|update|handoff|show|list|inbox-*`.
 * Hot-potato strict-rejection happens in the domain layer; routes surface
 * structured errors with the validReasons enum so CLIs can render help.
 */

// OPR.0.4.6.MH3 D-5: the cross-host FORWARD write-class deadline, named at
// the call site (the S15 rule). The 5s READ budget is not the write budget;
// a forwarded coordination WRITE gets its own generous-but-bounded window
// (same class as mission-control's REMOTE_ACTION_TIMEOUT_MS). remoteJsonRequest
// never hangs — a timeout surfaces as a structured host-named failure.
const QUEUE_FORWARD_TIMEOUT_MS = 10_000;
/** OPR.0.7.0.12 — held and next rows listed in a refocus packet; past this the packet says the list was cut. */
const WORK_CANDIDATE_LIST_LIMIT = 50;

// OPR.0.4.6.MH3 D-4 (FR-2/R2a): the cross-host provenance shape appended to a
// FORWARDED body's tags — a marker (`cross-host`) + the forwarding daemon's
// self-declared name (`from-host:<name>`). Honest best-effort provenance, not
// authenticated identity (host ids are per-registry local aliases). Without it
// the successor's source_session (recorded as given) is indistinguishable from
// a local one. The self-declared name is the daemon's own OS hostname — the
// shipped registry has no canonical own-alias reader, and D-4 frames this name
// as free-text best-effort by design.
export const CROSS_HOST_TAG = "cross-host";
export function crossHostProvenanceTags(existing: string[] | undefined): string[] {
  const base = existing ?? [];
  const fromHost = `from-host:${osHostname()}`;
  const additions = [CROSS_HOST_TAG, fromHost].filter((t) => !base.includes(t));
  return [...base, ...additions];
}


/** The advisory a queue write carries when its destination names no seat of a locally known rig. The wire shape and its sentence are
 *  said here, once, for the four writes that carry it (create, handoff, handoff-and-complete, a forwarded create); the domain decides
 *  only that the address is unmatched (domain/seat-destination.ts). */
export interface QueueDestinationAdvisory {
  code: "unmatched_destination_seat";
  destinationSession: string;
  availableDestinations: string[];
  message: string;
}

export function unmatchedDestinationAdvisory(unmatched: UnmatchedDestinationSeat): QueueDestinationAdvisory {
  const availableDestinations = [...unmatched.availableDestinations];
  return {
    code: "unmatched_destination_seat",
    destinationSession: unmatched.destinationSession,
    availableDestinations,
    message: `Suspected seat typo: '${unmatched.destinationSession}' matches no session address of locally known rig '${unmatched.rig}'. `
      + `Available destinations: ${availableDestinations.join(", ") || "(none)"}. `
      + "The row keeps the exact destination as typed; this warning does not guarantee pickup or delivery.",
  };
}

export interface QueueDestinationNodeMeta {
  destinationNodeId: string | null;
  destinationNodeStatus: DestinationNodeStatus;
}

function destinationNodeMetaFor(
  repo: QueueRepository,
  item: { qitemId: QitemId; destinationSession: string },
  target: TargetNode = repo.destinationTargetOf(item.qitemId),
  classify: DestinationClassifier = (destination, recorded) => repo.classifyDestinationTarget(destination, recorded),
): QueueDestinationNodeMeta {
  return {
    destinationNodeId: target.kind === "node" ? target.nodeId : null,
    destinationNodeStatus: classify(item.destinationSession, target),
  };
}

/** Label a listing's rows: one target read for the listing and one seat-directory read per distinct (seat, target) (workspaces-gw1w). */
function withDestinationNodeMeta<T extends { qitemId: QitemId; destinationSession: string }>(
  repo: QueueRepository,
  items: readonly T[],
): (T & QueueDestinationNodeMeta)[] {
  if (items.length === 0) return [];
  const targets = repo.destinationTargetsByIds(items.map((item) => item.qitemId));
  const classify = listingDestinationClassifier((destination, recorded) => repo.classifyDestinationTarget(destination, recorded));
  return items.map((item) => ({
    ...item,
    ...destinationNodeMetaFor(repo, item, targets.get(item.qitemId) ?? targetNode.unrecorded("missing row"), classify),
  }));
}

export function queueRoutes(): Hono {
  const app = createRouteApp();

  function getRepo(c: Context): QueueRepository {
    const repo = c.get("queueRepo");
    if (!repo) throw new Error("queueRepo is not wired into this app");
    return repo;
  }
  function destinationAdvisory(c: Context, sessionRef: string) {
    // This observation runs after the write commits. An unavailable lookup
    // must neither fail that write nor misreport membership as unmatched.
    try {
      const unmatched = getRepo(c).destinationAdvisory(sessionRef);
      return unmatched ? unmatchedDestinationAdvisory(unmatched) : null;
    }
    catch { return null; }
  }
  /** A summary or evidence ref the update asked for but the stored row doesn't carry (a blank one, which isn't stored
   *  because it would erase what the row has, or one the repository couldn't write): read from the stored row, so the
   *  caller is told whatever the reason. */
  function unstoredAdvisories(body: { summary?: unknown; evidenceRef?: unknown }, item: QueueItem) {
    return ([["summary", "summary", "summary_not_stored"], ["evidenceRef", "evidence ref", "evidence_ref_not_stored"]] as const)
      .flatMap(([field, name, code]) => {
        const requested = body[field];
        const stored = item[field];
        if (typeof requested !== "string" || stored === requested) return [];
        const why = requested.trim().length === 0 ? `The ${name} was blank, so it wasn't stored` : `The ${name} wasn't stored`;
        return [{
          code,
          qitemId: item.qitemId,
          field,
          message: `${why}: ${item.qitemId} keeps ${stored ? `its ${name} "${stored}"` : `no ${name}`}. The rest of the update was applied.`,
        }];
      });
  }
  function getInbox(c: Context): InboxHandler {
    const inbox = c.get("inboxHandler");
    if (!inbox) throw new Error("inboxHandler is not wired into this app");
    return inbox;
  }
  function getOutbox(c: Context): OutboxCustody {
    const outbox = c.get("outboxHandler");
    if (!outbox) throw new Error("outboxHandler is not wired into this app");
    return outbox;
  }
  function getEventBus(c: Context): EventBus {
    return c.get("eventBus");
  }

  /** PL-007 / workspaces-1kzs3 (F510): the source rig's declared workspace repos via the domain's canonical rig reference rule. */
  function sourceWorkspaces(c: Context): SourceWorkspaces | undefined {
    const rigRepo = c.get("rigRepo");
    return rigRepo ? sourceWorkspacesFromRigs(rigRepo) : undefined;
  }

  /** The refusal for a target_repo that is not acceptable, or null when it is. A target_repo is absent, null, or a non-empty string (request validation:
   *  `jsonBody<T>()` is only a type annotation, so 0, false, "", an object or an array reaches here as itself and must not be stored as a target); a
   *  non-empty string is then decided by the source-workspace rule (a 3-part structured 400: code, message, rig, declared repos). Every path that takes a
   *  target_repo uses this one. */
  function targetRepoRefusal(
    c: Context,
    sourceSession: string,
    targetRepo: unknown,
  ): Response | null {
    if (targetRepo === undefined || targetRepo === null) return null;
    if (typeof targetRepo !== "string" || targetRepo === "") {
      return c.json({ error: "invalid_target_repo", message: "target_repo must be a non-empty string when it is given" }, 400);
    }
    const decision = decideTargetRepo({ sourceSession, targetRepo }, sourceWorkspaces(c));
    if (decision.kind === "allowed") return null;
    return c.json({
      error: "unknown_target_repo",
      message: `target_repo "${decision.targetRepo}" does not match any repo in rig ${decision.rigName}'s workspace; check rig whoami --full --json | jq .workspace.repos to see declared repos`,
      rigName: decision.rigName,
      knownRepos: decision.knownRepos,
    }, 400);
  }

  /** What the receiving /create checks before it writes, once the sender is
   *  resolved. Shared with a self-forward retry's in-process create, so that
   *  retry refuses what the forward's receiver refused. */
  /** workspaces-mn5k: `steer` is the sender's own word, a boolean, and it needs the wake it steers. */
  function steerRefusal(c: { json: (body: unknown, status?: number) => Response }, body: { steer?: unknown; nudge?: unknown }): Response | null {
    const refusal = admitSteeredWake(body);
    if (refusal === "invalid_steer_type") return c.json({ error: "steer must be true or false", code: "invalid_steer" }, 400);
    if (refusal === "steer_without_wake") return c.json({ error: "steer needs a wake, and nudge: false sends none", code: "invalid_steer" }, 400);
    return null;
  }

  function createInputRefusal(
    c: Context,
    sourceSession: string,
    body: { destinationSession?: string; body?: string; targetRepo?: string | null | undefined },
  ): Response | null {
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);
    return targetRepoRefusal(c, sourceSession, body.targetRepo);
  }

  function errorResponse(c: { json: (body: unknown, status?: number) => Response }, err: unknown): Response {
    if (err instanceof QueueRepositoryError) {
      const status = err.code === "qitem_not_found" ? 404
        : err.code === "missing_closure_reason" ? 400
        : err.code === "invalid_closure_reason" ? 400
        : err.code === "missing_closure_target" ? 400
        : err.code === "invalid_state" ? 400
        : err.code === "state_or_note_required" ? 400
        : err.code === "note_append_fields_not_admitted" ? 400
        : err.code === "terminal_reopen_requires_ack" ? 409
        : err.code === "terminal_reopen_target_invalid" ? 400
        : err.code === "reopen_note_required" ? 400
        : err.code === "reopen_not_applicable" ? 400
        : err.code === "claim_destination_mismatch" ? 403
        : err.code === "prior_node_qitem" ? 409
        : err.code === "qitem_not_claimable" ? 409
        : err.code === "qitem_not_in_progress" ? 409
        : err.code === "qitem_already_terminal" ? 409
        // OPR.0.4.6.MH3 Q-a: same minted id, different destination/source =
        // caller id-reuse (a bug, not an idempotent retry) — surface as a
        // conflict, never overwrite.
        : err.code === "qitem_id_reuse" ? 409
        // OPR.0.4.6.MH3 FR-4 (C2): a cross-host source-close re-drive naming a
        // DIFFERENT closure_target than the recorded one — someone else closed
        // the source meanwhile; surfaced, never overwritten.
        : err.code === "cross_host_close_conflict" ? 409
        : err.code === "unknown_destination_rig" ? 400
        : err.code === "human_registry_unavailable" ? 400
        : err.code === "human_route_fields_required" ? 400
        : err.code === "invalid_human_notification" ? 400
        // #96: --reply-to refusals are named client errors.
        : err.code === "reply_to_requires_update" ? 400
        : err.code === "reply_to_not_found" ? 400
        : err.code === "invalid_human_questions" ? 400
        // OPR.0.4.6.WF3 FR-6: the frontier close-path guard — operator
        // misuse of a queue verb on a live workflow packet; structured
        // 400 with the what/why/fix message, never a 500.
        : err.code === "workflow_frontier_packet" ? 400
        : err.code === "invalid_steer" ? 400
        : 500;
      return c.json({ error: err.code, message: err.message, ...(err.meta ?? {}) }, status);
    }
    if (err instanceof InboxHandlerError) {
      const status = err.code === "inbox_not_found" ? 404
        : err.code === "invalid_inbox_id" ? 400
        : err.code === "auth_failed" ? 401
        : err.code === "absorb_destination_mismatch" ? 403
        : err.code === "deny_destination_mismatch" ? 403
        : err.code === "inbox_already_denied" ? 409
        : err.code === "inbox_not_pending" ? 409
        : err.code === "inbox_absorb_lost" ? 409
        : err.code === "inbox_deny_lost" ? 409
        : 500;
      return c.json({ error: err.code, message: err.message }, status);
    }
    // OF-117: a damaged saved row is a named refusal (422), the same answer the read routes give.
    if (err instanceof UnreadableRowError) return unreadableRowErrorResponse(err);
    if (err instanceof EdgContinuationError) {
      const status =
        err.code === "continuation_cross_host_unsupported" ? 501
        : err.code === "continuation_redrive_conflict" ? 409
        : 400;
      return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, status);
    }
    const message = err instanceof Error ? err.message : "internal error";
    return c.json({ error: "internal_error", message }, 500);
  }

  // OPR.0.4.6.MH3 (FR-2, C1; return shape generalized in C2): the ONE shared
  // forward-then-strip helper for the queue's cross-host coordination WRITES
  // (create + handoff both route through it — one mechanism, not two).
  // Generalizes the shipped mission-control write template
  // (routes/mission-control.ts:340-388): resolve the registry daemon-side,
  // reject ssh/unsupported-transport, forward the WHOLE body (already minted +
  // provenance-tagged + hostId-stripped by the caller) to the origin daemon
  // over the daemon-to-daemon transport, and map transport failures to the
  // structured host-named taxonomy.
  //
  // Returns a discriminated union rather than a Response so the HANDOFF
  // choreography (C2) can compose: on success it needs the origin's verbatim
  // payload to pair with the local source-close result; /create just unwraps.
  // Either way the origin's row is THE record — no local write in here, ever.
  async function forwardQueueWrite(
    c: {
      get: (key: string) => unknown;
      json: (body: unknown, status?: number) => Response;
      req: { header: (name: string) => string | undefined };
    },
    hostId: string,
    path: string,
    forwardBody: Record<string, unknown>,
  ): Promise<
    | { ok: true; payload: unknown; status: number }
    | {
        ok: false;
        response: Response;
        failureClass: string;
        detail: string;
        remoteStatus?: number | undefined;
        outcome?: "indeterminate" | undefined;
        timedOut?: boolean | undefined;
      }
  > {
    const registryLoader =
      (c.get("hostRegistryLoader") as (() => ReturnType<typeof loadHostRegistry>) | undefined) ??
      (() => loadHostRegistry(nodeCredentialFileReader, getDefaultOpenRigPath("hosts.yaml")));
    const fail = (
      detail: string,
      failureClass: string,
      remoteStatus?: number,
      outcome?: "indeterminate",
      timedOut?: boolean,
    ): {
      ok: false;
      response: Response;
      failureClass: string;
      detail: string;
      remoteStatus?: number | undefined;
      outcome?: "indeterminate" | undefined;
      timedOut?: boolean | undefined;
    } => ({
      ok: false,
      failureClass,
      detail,
      ...(remoteStatus !== undefined ? { remoteStatus } : {}),
      ...(outcome ? { outcome } : {}),
      ...(timedOut ? { timedOut } : {}),
      response: c.json(
        { error: "remote_queue_write_failed", hostId, failureClass, ...(remoteStatus !== undefined ? { remoteStatus } : {}), ...(outcome ? { outcome } : {}), detail },
        502,
      ),
    });
    const reg = registryLoader();
    if (!reg.ok) return fail(reg.error, "registry");
    const resolved = resolveHost(reg.registry, hostId);
    if (!resolved.ok) return fail(resolved.error, "unknown-host");
    if (resolved.host.transport !== "http") {
      return fail(
        `host '${hostId}' is SSH-declared; cross-host queue writes require an http-transport registry entry (url)`,
        "unsupported-transport",
      );
    }
    const res = await contextRemoteDaemonClient({ get: (key) => c.get(key) }).requestJson(resolved.host, path, {
      method: "POST",
      body: forwardBody,
      timeoutMs: QUEUE_FORWARD_TIMEOUT_MS,
      headers: c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? { [ORIGIN_UNKNOWN_HEADER]: "true" } : undefined,
    });
    if (res.ok) {
      // The origin daemon's structured response, verbatim — its row is the
      // record; no optimistic local re-shaping, no local write.
      return { ok: true, payload: res.payload, status: res.status ?? 200 };
    }
    switch (res.kind) {
      case "timeout":
        return fail(
          res.phase === "body"
            ? `remote queue write timed out: response headers arrived (HTTP ${String(res.status)}) but the body never completed`
            : `remote queue write timed out after ${String(QUEUE_FORWARD_TIMEOUT_MS)}ms`,
          "unreachable",
          res.status,
          undefined,
          true,
        );
      case "network":
        return fail(res.detail, "unreachable", res.status, res.outcome);
      case "http":
        // The origin refused (its own validation/auth/conflict) — its
        // structured error rides through; NO fake success.
        return fail(
          res.detail || `HTTP ${String(res.status)}`,
          res.status === 401 || res.status === 403 ? "auth-failed" : "remote-error",
          res.status,
        );
    }
  }

  /**
   * OPR.0.4.6.MH3 FR-4 (C2): the cross-host HANDOFF, as HTTP. The decision and its order (successor first, source close
   * second, custody key, inherited fields) are the queue domain's: QueueRepository.handoffAcrossHosts and
   * queue-handoff-successor.ts (workspaces-egy6.11). This route only translates: it builds the receiving /create's body
   * from the successor the domain decided (sender stamping, D-4 provenance tags, summary, evidence ref and nudge, which
   * the successor does not inherit), sends it through the ONE forwardQueueWrite helper (or the in-process create of a
   * self-forward retry), and maps each outcome to its response. /handoff and /handoff-and-complete differ only in the
   * terminal state.
   */
  async function crossHostHandoff(
    c: Context,
    qitemId: QitemId,
    hostId: string,
    terminalState: "handed-off" | "done",
    body: {
      fromSession: string;
      toSession: string;
      body?: string | undefined;
      transitionNote?: string | undefined;
      priority?: QueuePriority | undefined;
      tier?: string | undefined;
      tags?: string[] | undefined;
      targetRepo?: string | undefined;
      summary?: string | null | undefined;
      evidenceRef?: string | null | undefined;
      nudge?: boolean | undefined;
      steer?: boolean;
    },
    createSuccessor?: (forwardBody: QueueCreateInput) => Promise<
      | { ok: true; payload: unknown }
      | {
          ok: false;
          response: Response;
          failureClass?: string | undefined;
          detail?: string | undefined;
          remoteStatus?: number | undefined;
          outcome?: "indeterminate" | undefined;
          timedOut?: boolean | undefined;
        }
    >,
    onReceipt?: unknown,
  ): Promise<Response> {
    if (onReceipt !== undefined) {
      const contSvc = c.get("edgContinuationService");
      if (!contSvc) {
        return c.json({ error: "continuation_unavailable", message: "EDG continuation service is not wired on this daemon." }, 503);
      }
      const originUnknown = c.req.header(ORIGIN_UNKNOWN_HEADER) === "true";
      const createRemoteSuccessor = async (planned: {
        readonly successorId: QitemId;
        readonly fields: {
          readonly body: string;
          readonly priority: QueuePriority;
          readonly tier: string | null;
          readonly tags: string[] | null;
          readonly chainOfRecord: string[];
          readonly targetRepo: string | null;
        };
      }): Promise<CrossHostSuccessorCreateResult<Response>> => {
        const { fields } = planned;
        const sourceSession = originUnknown ? body.fromSession : stampSelfHostSuffix(body.fromSession);
        const provenanceTags = crossHostProvenanceTags(fields.tags ?? undefined);
        if (createSuccessor) {
          const fwd = await createSuccessor({
            qitemId: planned.successorId,
            sourceSession,
            destinationSession: body.toSession,
            body: fields.body,
            priority: fields.priority,
            ...(fields.tier !== null ? { tier: fields.tier } : {}),
            tags: provenanceTags,
            chainOfRecord: fields.chainOfRecord,
            ...(fields.targetRepo !== null ? { targetRepo: fields.targetRepo } : {}),
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
            ...(body.nudge !== undefined ? { nudge: body.nudge } : {}),
            ...(body.steer === true ? { steer: true } : {}),
          });
          if (fwd.ok) return { ok: true, payload: fwd.payload };
          return {
            ok: false,
            failureClass: fwd.failureClass ?? "unreachable",
            detail: fwd.detail ?? "self-forward create failed",
            ...(fwd.remoteStatus !== undefined ? { remoteStatus: fwd.remoteStatus } : {}),
            ...(fwd.outcome === "indeterminate" || fwd.timedOut === true ? { indeterminate: true } : {}),
            rawFailure: fwd.response,
          };
        }
        const registryLoader =
          c.get("hostRegistryLoader") ??
          (() => loadHostRegistry(nodeCredentialFileReader, getDefaultOpenRigPath("hosts.yaml")));
        const reg = registryLoader();
        if (!reg.ok) return { ok: false, failureClass: "registry", detail: reg.error };
        const resolved = resolveHost(reg.registry, hostId);
        if (!resolved.ok) return { ok: false, failureClass: "unknown-host", detail: resolved.error };
        if (resolved.host.transport !== "http") {
          return {
            ok: false,
            failureClass: "unsupported-transport",
            detail: `host '${hostId}' is SSH-declared; cross-host queue writes require an http-transport registry entry (url)`,
          };
        }
        const answer = await contextRemoteDaemonClient(c).exchange(resolved.host, {
          kind: "create-far-queue-item",
          item: {
            qitemId: planned.successorId,
            sourceSession,
            destinationSession: body.toSession,
            text: fields.body,
            priority: fields.priority,
            ...(fields.tier !== null ? { tier: fields.tier } : {}),
            tags: provenanceTags,
            chainOfRecord: fields.chainOfRecord,
            ...(fields.targetRepo !== null ? { targetRepo: fields.targetRepo } : {}),
            ...(body.summary !== undefined ? { summary: body.summary } : {}),
            ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
            ...(body.nudge !== undefined ? { nudge: body.nudge } : {}),
            ...(body.steer === true ? { steer: true } : {}),
            ...(originUnknown ? { originUnknown: true } : {}),
          },
          deadlineMs: QUEUE_FORWARD_TIMEOUT_MS,
        });
        if (answer.ok) return { ok: true, payload: answer.payload };
        if (answer.kind === "timeout") {
          return { ok: false, failureClass: "unreachable", detail: answer.diagnostic, indeterminate: true };
        }
        if (answer.kind === "unreachable") {
          return {
            ok: false,
            failureClass: "unreachable",
            detail: answer.diagnostic,
            ...(answer.reason === "delivery-indeterminate" || answer.reason === "answer-too-large"
              ? { indeterminate: true }
              : {}),
          };
        }
        return {
          ok: false,
          failureClass:
            answer.reason === "permission-denied"
              ? "auth-failed"
              : answer.reason === "redirect-refused"
                ? "redirect-refused"
                : "remote-error",
          detail: answer.diagnostic,
        };
      };
      try {
        const result = await contSvc.handoffAcrossHostsWithContinuation(
          {
            qitemId,
            fromSession: body.fromSession,
            toSession: body.toSession,
            hostId,
            terminalState,
            transitionNote: body.transitionNote,
            overrides: {
              body: body.body,
              priority: body.priority,
              tier: body.tier,
              tags: body.tags,
              targetRepo: body.targetRepo,
            },
            onReceipt,
          },
          createRemoteSuccessor,
        );
        switch (result.kind) {
          case "not_found":
            return c.json({ error: "qitem_not_found", message: `qitem ${qitemId} not found` }, 404);
          case "conflict":
            return c.json(
              {
                error: "cross_host_close_conflict",
                message: `qitem ${qitemId} is already closed toward ${result.existingClosureTarget ?? "<no closure_target>"} — this re-drive names ${result.attemptedClosureTarget}; surfacing the conflict, never overwriting`,
                existingClosureTarget: result.existingClosureTarget,
                attemptedClosureTarget: result.attemptedClosureTarget,
              },
              409,
            );
          case "indeterminate":
            return c.json(
              {
                error: "remote_queue_write_failed",
                hostId,
                failureClass: result.failureClass,
                ...(result.remoteStatus !== undefined ? { remoteStatus: result.remoteStatus } : {}),
                outcome: "indeterminate",
                detail: result.detail,
                fallbackWakeQitemId: result.fallbackWakeQitemId,
              },
              502,
            );
          case "remote_failed":
            if (result.rawFailure) return result.rawFailure;
            return c.json(
              {
                error: "remote_queue_write_failed",
                hostId,
                failureClass: result.failureClass,
                ...(result.remoteStatus !== undefined ? { remoteStatus: result.remoteStatus } : {}),
                detail: result.detail,
              },
              502,
            );
          case "ok":
            return c.json(
              { closed: result.closed, created: result.created, continuation: result.continuation },
              201,
            );
        }
      } catch (err) {
        return errorResponse(c, err);
      }
    }
    const createPlainSuccessor =
      createSuccessor ?? ((forwardBody: QueueCreateInput) => forwardQueueWrite(c, hostId, "/api/queue/create", { ...forwardBody }));
    const outcome = await getRepo(c).handoffAcrossHosts<Response>(
      {
        qitemId,
        fromSession: body.fromSession,
        toSession: body.toSession,
        hostId,
        terminalState,
        transitionNote: body.transitionNote,
        overrides: { body: body.body, priority: body.priority, tier: body.tier, tags: body.tags, targetRepo: body.targetRepo },
      },
      async (successor) => {
        const { fields } = successor;
        const forwardBody: QueueCreateInput = {
          qitemId: successor.qitemId,
          // 51-09 incr 4a — stamp-at-FORWARD: this forwarding daemon IS the origin,
          // so stamp its own self-id onto the sender identity before forwarding (the
          // remote create()'s not-bare guard then leaves it — origin never forged).
          sourceSession: c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? body.fromSession : stampSelfHostSuffix(body.fromSession),
          destinationSession: body.toSession,
          body: fields.body,
          priority: fields.priority,
          ...(fields.tier !== null ? { tier: fields.tier } : {}),
          tags: crossHostProvenanceTags(fields.tags ?? undefined),
          chainOfRecord: fields.chainOfRecord,
          ...(fields.targetRepo !== null ? { targetRepo: fields.targetRepo } : {}),
          ...(body.summary !== undefined ? { summary: body.summary } : {}),
          ...(body.evidenceRef !== undefined ? { evidenceRef: body.evidenceRef } : {}),
          ...(body.nudge !== undefined ? { nudge: body.nudge } : {}),
          ...(body.steer === true ? { steer: true } : {}),
        };
        const fwd = await createPlainSuccessor(forwardBody);
        return fwd.ok ? { ok: true, payload: fwd.payload } : { ok: false, failure: fwd.response };
      },
    );
    switch (outcome.kind) {
      case "not_found":
        return c.json({ error: "qitem_not_found", message: `qitem ${qitemId} not found` }, 404);
      case "conflict":
        return c.json(
          {
            error: "cross_host_close_conflict",
            message: `qitem ${qitemId} is already closed toward ${outcome.existingClosureTarget ?? "<no closure_target>"} — this re-drive names ${outcome.attemptedClosureTarget}; surfacing the conflict, never overwriting`,
            existingClosureTarget: outcome.existingClosureTarget,
            attemptedClosureTarget: outcome.attemptedClosureTarget,
          },
          409,
        );
      case "not_created":
        return outcome.failure;
      case "close_failed":
        return errorResponse(c, outcome.error);
      case "handed_off":
        // Same {closed, created} shape as the local transactional handoff; `created` is the origin daemon's row, verbatim.
        return c.json({ closed: outcome.closed, created: outcome.created }, 201);
    }
  }

  /**
   * A handoff addressed to this daemon's own host id is local. Before that was
   * so, a registry entry naming this daemon sent it out and back as a cross-host
   * handoff keyed by the deterministic successor id. When that successor already
   * exists, the retry runs the same cross-host choreography with the receiving
   * create done in process: the create the forward reached, so the same input
   * checks, primary-key absorb, id-reuse refusal and body-not-saved warning,
   * then the same idempotent close. A fresh self write takes the ordinary local
   * path.
   */
  function priorSelfForwardSuccessor(c: Context, qitemId: QitemId, toSession: string, hostId: string): boolean {
    return Boolean(getRepo(c).getById(deriveCrossHostSuccessorId(qitemId, toSession, hostId)));
  }
  function createSuccessorInProcess(c: Context) {
    return async (input: QueueCreateInput): Promise<{ ok: true; payload: unknown } | { ok: false; response: Response }> => {
      const refusal = createInputRefusal(c, input.sourceSession, input);
      if (refusal) return { ok: false, response: refusal };
      try {
        // Recorded as the receiving /create records a forwarded write: no transport header, so claimed:v1.
        const item = await getRepo(c).create({ ...input, identityProvenance: "claimed:v1" });
        const advisory = destinationAdvisory(c, item.destinationSession);
        return { ok: true, payload: { ...item, ...(advisory ? { advisories: [advisory] } : {}) } };
      } catch (err) {
        return { ok: false, response: errorResponse(c, err) };
      }
    };
  }

  // POST /create
  app.post("/create", async (c) => {
    const body = await jsonBody<{
      qitemId?: QitemId;
      sourceSession?: string;
      destinationSession?: string;
      body?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      expiresAt?: string;
      chainOfRecord?: string[];
      targetRepo?: string;
      humanIntent?: "decision" | "update" | null;
      humanDetail?: string | null;
      replyTo?: QitemId | null;
      humanQuestions?: HumanQuestion[] | null; // shape validated by the repository (invalid_human_questions)
      summary?: string | null;
      evidenceRef?: string | null;
      nudge?: boolean;
      steer?: boolean;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1 — the
      // session string stays member@rig; the host is NEVER in-string).
      // Absent / "" / "local" = today's local path, byte-identical.
      hostId?: string;
    }>(c);

    // P21 I3 — the source is the transport-derived sender (X-OpenRig-Session), NEVER the body claim.
    // P18 deliver-and-label: absent header + a body sourceSession → recorded as the claimed-era stamp
    // claimed:v1; absent header + no body → 400 actor_required; a body sourceSession that DIFFERS from the
    // header → the wire SUPERSEDES it (transport:v1), not a 409. `sourceSession` below is authoritative.
    const identity = requireSenderIdentity(c, { verb: "queue create", bodyClaim: body.sourceSession });
    if (!identity.ok) return identity.response;
    const sourceSession = identity.session;
    // Required destination and body, then PL-007: validate target_repo against
    // source rig's workspace.repos[].
    // GUARD FIXBACK (OPR.0.4.6.MH3 review of 86ba8b42, Finding 1): this runs
    // BEFORE the cross-host branch — the validation authority is the SOURCE
    // rig's typed workspace, which lives on THIS host; the target daemon
    // passes-through when it doesn't know the source rig, so a post-forward
    // check cannot recover it. Local ordering is unchanged (the cross-host
    // branch is a no-op without hostId).
    const refusal = createInputRefusal(c, sourceSession, body) ?? steerRefusal(c, body);
    if (refusal) return refusal;

    // OPR.0.4.6.MH3 FR-2 (C1): cross-host CREATE. A registered remote host id
    // forwards the write to that host's daemon; the qitem lives in the origin
    // host's DB (origin-owns-the-record) and its OWN maybeNudge fires on its
    // local tmux (FR-3 — forward the WHOLE body incl. nudge). Delivery is
    // at-least-once + idempotent: the FORWARDING daemon MINTS the qitemId
    // before the first forward (Q-a) so every retry carries the same id. No
    // local row is ever written on the cross-host path.
    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      const mintedId = body.qitemId ?? newQitemId();
      const rest: Record<string, unknown> = { ...body };
      delete rest["hostId"];
      const forwardBody: Record<string, unknown> = {
        ...rest,
        qitemId: mintedId,
        // 51-09 incr 4a — stamp-at-FORWARD: this forwarding daemon is the origin,
        // so it stamps its OWN self-id (overriding the bare spread) before the
        // remote create() runs — else the remote would forge member@rig@RECEIVER.
        sourceSession: c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? sourceSession : stampSelfHostSuffix(sourceSession),
        tags: crossHostProvenanceTags(body.tags),
      };
      const fwd = await forwardQueueWrite(c, body.hostId, "/api/queue/create", forwardBody);
      return fwd.ok ? c.json(fwd.payload as Record<string, unknown>, fwd.status as 200) : fwd.response;
    }

    try {
      const item = await getRepo(c).create({
        qitemId: body.qitemId,
        sourceSession,
        destinationSession: body.destinationSession!, // required by createInputRefusal
        body: body.body!,
        priority: body.priority,
        tier: body.tier,
        tags: body.tags,
        expiresAt: body.expiresAt,
        chainOfRecord: body.chainOfRecord,
        targetRepo: body.targetRepo,
        humanIntent: body.humanIntent,
        humanDetail: body.humanDetail,
        replyTo: body.replyTo,
        humanQuestions: body.humanQuestions,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        nudge: (body as { nudge?: boolean }).nudge,
        ...(body.steer === true ? { steer: true } : {}),
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
      });
      const advisory = destinationAdvisory(c, item.destinationSession);
      return c.json({ ...item, ...(advisory ? { advisories: [advisory] } : {}) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/claim
  app.post("/:qitemId/claim", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{ destinationSession?: string; adopt?: boolean }>(c);
    // P21 I3: the claimant is the transport-derived sender, never body.destinationSession.
    const identity = requireActingIdentity(c, { verb: "queue claim", route: "queue.claim", bodyClaim: body.destinationSession });
    if (!identity.ok) return identity.response;
    const destinationSession = identity.session;
    try {
      const item = getRepo(c).claim({
        qitemId,
        destinationSession,
        identityProvenance: resolveRecordedProvenance(c, identity),
        ...(body.adopt === true ? { adopt: true } : {}),
      });
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/unclaim
  app.post("/:qitemId/unclaim", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{ destinationSession?: string; reason?: string }>(c);
    // P21 I3: the claimant is the transport-derived sender, never body.destinationSession.
    const identity = requireActingIdentity(c, { verb: "queue unclaim", route: "queue.unclaim", bodyClaim: body.destinationSession });
    if (!identity.ok) return identity.response;
    const destinationSession = identity.session;
    try {
      const item = getRepo(c).unclaim(qitemId, destinationSession, body.reason ?? "manual", resolveRecordedProvenance(c, identity));
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/update — general state mutator (incl. done).
  //
  // OPR.0.3.2.21.FR-4(d-docs) — closure ≠ acceptance.
  //
  // `state=done` with `closure_reason=handed_off_to` records that the
  // source seat records a handoff claim. A row's handoffAdvisory names
  // successor custody that this daemon cannot verify. The close does NOT
  // record that the next stage has ACCEPTED the work — that's the next
  // stage's verdict on its own qitem (typically a separate close with
  // its own closure_reason).
  //
  // Closure vocabulary:
  //   - handed_off_to    delivered to next stage; acceptance pending
  //                      that stage's verdict on its own qitem
  //   - blocked_on       waiting on a named blocker (closureTarget)
  //   - denied           the source seat refuses the work
  //   - canceled         work no longer needed (no follow-on)
  //   - no-follow-on     completed in place; no further routing
  //   - escalation       routed to a higher-authority seat
  //
  // The "accepted" state IS NOT a queue state in v0.3.x — the qitem
  // model captures delivery + the receiving stage owns acceptance as
  // a separate transaction. (FR-4d-state schema change adding a
  // distinct "accepted" state is deferred to release-0.3.3.)
  app.post("/:qitemId/update", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{
      actorSession?: string;
      state?: QueueState;
      reopen?: boolean;
      transitionNote?: string;
      closureReason?: string;
      closureTarget?: string;
      blockedOn?: string;
      wakeWatchdogId?: string;
      wakeAfterSeconds?: number;
      summary?: string | null;
      evidenceRef?: string | null;
      adopt?: boolean;
    }>(c);
    // P21 I3 — the actor is the transport-derived sender (X-OpenRig-Session), NEVER a body claim.
    // P18 deliver-and-label: absent header + a body actor → claimed:v1; absent + no body → 400
    // actor_required; a differing body actorSession → the wire SUPERSEDES it (transport:v1), not a 409;
    // an equal body claim is a no-op.
    const identity = requireActingIdentity(c, { verb: "queue update", route: "queue.update", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    const actorSession = identity.session;

    try {
      const item = getRepo(c).update({
        qitemId,
        actorSession,
        state: body.state,
        reopen: body.reopen,
        transitionNote: body.transitionNote,
        closureReason: body.closureReason,
        closureTarget: body.closureTarget,
        // OPR.0.4.4.19 FR-6 — the leg-1 park surface: blockedOn plus the
        // park-time summary/evidence_ref persist inputs.
        blockedOn: body.blockedOn,
        wakeWatchdogId: body.wakeWatchdogId,
        wakeAfterSeconds: body.wakeAfterSeconds,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        ...(body.adopt === true ? { adopt: true } : {}),
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
      });
      const advisories = unstoredAdvisories(body, item);
      return c.json({ ...item, ...(advisories.length > 0 ? { advisories } : {}) });
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/handoff — transactional close+create (local); cross-host
  // message-passing choreography when a registered hostId is enveloped
  // (OPR.0.4.6.MH3 FR-4, C2).
  app.post("/:qitemId/handoff", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{
      fromSession?: string;
      toSession?: string;
      body?: string;
      transitionNote?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      targetRepo?: string;
      summary?: string | null;
      evidenceRef?: string | null;
      nudge?: boolean;
      steer?: boolean;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1). Absent /
      // "" / "local" = today's local transactional path, byte-identical.
      hostId?: string;
      /** workspaces-q0ygw.3.3 (EDG P3d): optional rig_action-only continuation EDG attached atomically to local handoffs. */
      onReceipt?: unknown;
    }>(c);
    // P21 I3: the handoff actor is the transport header, never body.fromSession.
    const identity = requireActingIdentity(c, { verb: "queue handoff", route: "queue.handoff", bodyClaim: body.fromSession });
    if (!identity.ok) return identity.response;
    const fromSession = identity.session;
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);

    // PL-007 — GUARD FIXBACK (Finding 1): an EXPLICIT targetRepo validates
    // against the SOURCE host's authority BEFORE the cross-host branch (see
    // the create-route note). An inherited source.targetRepo (no override)
    // is NOT re-validated — it was already accepted on the source row.
    const targetRepoRefused = targetRepoRefusal(c, fromSession, body.targetRepo) ?? steerRefusal(c, body);
    if (targetRepoRefused) return targetRepoRefused;

    const crossHostBody = {
      fromSession,
      toSession: body.toSession,
      body: body.body,
      transitionNote: body.transitionNote,
      priority: body.priority,
      tier: body.tier,
      tags: body.tags,
      targetRepo: body.targetRepo,
      summary: body.summary,
      evidenceRef: body.evidenceRef,
      nudge: body.nudge,
      ...(body.steer === true ? { steer: true } : {}),
    };
    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      return crossHostHandoff(c, qitemId, body.hostId, "handed-off", crossHostBody, undefined, body.onReceipt);
    }
    // Exact self id: finish a handoff that an earlier self-forward already started.
    if (typeof body.hostId === "string" && body.hostId === getSelfHostId()
      && priorSelfForwardSuccessor(c, qitemId, crossHostBody.toSession, body.hostId)) {
      return crossHostHandoff(c, qitemId, body.hostId, "handed-off", crossHostBody, createSuccessorInProcess(c), body.onReceipt);
    }

    try {
      if (body.onReceipt !== undefined) {
        const contSvc = c.get("edgContinuationService");
        if (!contSvc) {
          return c.json({ error: "continuation_unavailable", message: "EDG continuation service is not wired on this daemon." }, 503);
        }
        const attached = contSvc.handoffWithContinuation({
          qitemId,
          fromSession,
          toSession: body.toSession,
          mode: "handoff",
          body: body.body,
          transitionNote: body.transitionNote,
          priority: body.priority,
          tier: body.tier,
          tags: body.tags,
          targetRepo: body.targetRepo,
          summary: body.summary,
          evidenceRef: body.evidenceRef,
          nudge: (body as { nudge?: boolean }).nudge,
          ...(body.steer === true ? { steer: true } : {}),
          identityProvenance: resolveRecordedProvenance(c, identity),
          onReceipt: body.onReceipt,
        });
        const advisory = destinationAdvisory(c, attached.created.destinationSession);
        return c.json({ ...attached, ...(advisory ? { advisories: [advisory] } : {}) }, 201);
      }
      const result = await getRepo(c).handoff({
        qitemId,
        fromSession,
        toSession: body.toSession,
        body: body.body,
        transitionNote: body.transitionNote,
        priority: body.priority,
        tier: body.tier,
        tags: body.tags,
        targetRepo: body.targetRepo,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        nudge: (body as { nudge?: boolean }).nudge,
        ...(body.steer === true ? { steer: true } : {}),
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
      });
      const advisory = destinationAdvisory(c, result.created.destinationSession);
      return c.json({ ...result, ...(advisory ? { advisories: [advisory] } : {}) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/handoff-and-complete — variant of handoff that closes
  // source as `done` (terminal) instead of `handed-off` (intermediate).
  // Same atomic close+create + chain_of_record + default-nudge contract.
  // Cross-host: same C2 choreography with the `done` terminal state.
  app.post("/:qitemId/handoff-and-complete", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{
      fromSession?: string;
      toSession?: string;
      body?: string;
      transitionNote?: string;
      priority?: QueuePriority;
      tier?: string;
      tags?: string[];
      nudge?: boolean;
      steer?: boolean;
      targetRepo?: string;
      summary?: string | null;
      evidenceRef?: string | null;
      // OPR.0.4.6.MH3 FR-1: the out-of-band host envelope (BR-1).
      hostId?: string;
      /** workspaces-q0ygw.3.3 (EDG P3d): optional rig_action-only continuation EDG attached atomically to local handoff-and-complete. */
      onReceipt?: unknown;
    }>(c);
    // P21 I3: the handoff-and-complete actor is the transport header, never body.fromSession.
    const identity = requireActingIdentity(c, { verb: "queue handoff-and-complete", route: "queue.handoff-and-complete", bodyClaim: body.fromSession });
    if (!identity.ok) return identity.response;
    const fromSession = identity.session;
    if (!body.toSession) return c.json({ error: "toSession is required" }, 400);

    // PL-007 — GUARD FIXBACK (Finding 1): same source-host-authority ordering
    // as handoff — explicit targetRepo validates BEFORE the cross-host branch.
    const targetRepoRefused = targetRepoRefusal(c, fromSession, body.targetRepo) ?? steerRefusal(c, body);
    if (targetRepoRefused) return targetRepoRefused;

    const crossHostBody = {
      fromSession,
      toSession: body.toSession,
      body: body.body,
      transitionNote: body.transitionNote,
      priority: body.priority,
      tier: body.tier,
      tags: body.tags,
      targetRepo: body.targetRepo,
      summary: body.summary,
      evidenceRef: body.evidenceRef,
      nudge: body.nudge,
      ...(body.steer === true ? { steer: true } : {}),
    };
    if (typeof body.hostId === "string" && !resolvesToLocalHost(body.hostId, getSelfHostId())) {
      return crossHostHandoff(c, qitemId, body.hostId, "done", crossHostBody, undefined, body.onReceipt);
    }
    // Exact self id: finish a handoff that an earlier self-forward already started.
    if (typeof body.hostId === "string" && body.hostId === getSelfHostId()
      && priorSelfForwardSuccessor(c, qitemId, crossHostBody.toSession, body.hostId)) {
      return crossHostHandoff(c, qitemId, body.hostId, "done", crossHostBody, createSuccessorInProcess(c), body.onReceipt);
    }

    try {
      if (body.onReceipt !== undefined) {
        const contSvc = c.get("edgContinuationService");
        if (!contSvc) {
          return c.json({ error: "continuation_unavailable", message: "EDG continuation service is not wired on this daemon." }, 503);
        }
        const attached = contSvc.handoffWithContinuation({
          qitemId,
          fromSession,
          toSession: body.toSession,
          mode: "handoff_and_complete",
          body: body.body,
          transitionNote: body.transitionNote,
          priority: body.priority,
          tier: body.tier,
          tags: body.tags,
          targetRepo: body.targetRepo,
          summary: body.summary,
          evidenceRef: body.evidenceRef,
          nudge: body.nudge,
          ...(body.steer === true ? { steer: true } : {}),
          identityProvenance: resolveRecordedProvenance(c, identity),
          onReceipt: body.onReceipt,
        });
        const advisory = destinationAdvisory(c, attached.created.destinationSession);
        return c.json({ ...attached, ...(advisory ? { advisories: [advisory] } : {}) }, 201);
      }
      const result = await getRepo(c).handoffAndComplete({
        qitemId,
        fromSession,
        toSession: body.toSession,
        body: body.body,
        transitionNote: body.transitionNote,
        priority: body.priority,
        tier: body.tier,
        tags: body.tags,
        targetRepo: body.targetRepo,
        summary: body.summary,
        evidenceRef: body.evidenceRef,
        nudge: body.nudge,
        ...(body.steer === true ? { steer: true } : {}),
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
      });
      const advisory = destinationAdvisory(c, result.created.destinationSession);
      return c.json({ ...result, ...(advisory ? { advisories: [advisory] } : {}) }, 201);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // POST /:qitemId/fallback
  // workspaces-yet9: a reroute moves another seat's work, so it acts as a named seat, as claim, update and handoff do: the actor is the
  // transport-derived sender (or, with no header, a body-named actorSession recorded as claimed:v1), decided before anything is read or written.
  app.post("/:qitemId/fallback", async (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const body = await jsonBody<{ fallbackDestination?: string; reason?: string; actorSession?: string }>(c);
    const identity = requireActingIdentity(c, { verb: "queue fallback", route: "queue.fallback", bodyClaim: body.actorSession });
    if (!identity.ok) return identity.response;
    if (!body.fallbackDestination) return c.json({ error: "fallbackDestination is required" }, 400);
    try {
      const item = getRepo(c).routeToFallback(qitemId, body.fallbackDestination, body.reason ?? "manual", {
        actorSession: identity.session,
        identityProvenance: resolveRecordedProvenance(c, identity),
      });
      return c.json(item);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  // GET /whoami — caller's queue position from the daemon's perspective.
  // MUST precede /:qitemId so the literal path wins.
  app.get("/whoami", (c) => {
    const session = c.req.query("session");
    if (!session) return c.json({ error: "session is required" }, 400);
    const recentLimit = c.req.query("recentLimit")
      ? Number.parseInt(c.req.query("recentLimit")!, 10)
      : undefined;
    // whoami clamps any number to 1..200, but NaN passes the clamp and reaches SQL.
    if (Number.isNaN(recentLimit)) {
      return c.json({ error: "recentLimit must be a number" }, 400);
    }
    const repo = getRepo(c);
    const position = repo.whoami(session, { recentLimit });
    // OPR.0.5.8.14: the derived work node rides the verb that already answers "what does
    // the daemon think I hold". Same DI style as the sibling routes; a missing store means
    // no configured root, which the derivation reports as a refusal rather than a guess.
    const store = c.get("settingsStore");
    let missionsRoot: string | null;
    try {
      const value = store?.resolveOne("workspace.slices_root").value;
      missionsRoot = value ? String(value) : null;
    } catch {
      missionsRoot = null;
    }
    // Deliberately NOT position.asDestination.recent: that is a capped, mixed-state display
    // projection, so a second in-progress baton past the cap would be invisible and the
    // ambiguity refusal would degrade into a confident wrong answer. The derivation reads
    // the unbounded in-progress set, which makes it independent of recentLimit.
    const enrichedRecent = withDestinationNodeMeta(repo, position.asDestination.recent);
    const currentRecent = enrichedRecent.filter((item) => !isPriorNodeDestination(item.destinationNodeStatus));
    const enrichedInProgress = withDestinationNodeMeta(repo, repo.listInProgressForDestination(session));
    const currentInProgress = enrichedInProgress.filter((item) => !isPriorNodeDestination(item.destinationNodeStatus));

    const priorById: Map<QitemId, QueueItem & QueueDestinationNodeMeta> = new Map();
    for (const item of [...enrichedRecent, ...enrichedInProgress]) {
      if (isPriorNodeDestination(item.destinationNodeStatus) && !priorById.has(item.qitemId)) {
        priorById.set(item.qitemId, item);
      }
    }

    // workspaces-43k2.65 F429: the counts are the domain's (whoami answers QueueRepository.currentDestinationCounts, the countOpenFor rule).
    const currentCounts = position.asDestination;

    const derived = deriveCurrentWork(currentInProgress, missionsRoot, nodeCurrentWorkFiles);
    let role: RoleOrientation = { state: "unknown", reason: "calling node unavailable", files: [] };
    try {
      const identity = c.get("whoamiService")
        ?.resolve({ sessionName: transportSenderSession(c) ?? session, compact: true });
      role = deriveRole(c.get("savedStartupContexts"), identity?.identity.nodeId ?? null, nodeCurrentWorkFiles);
    } catch { /* Ambiguous/unavailable identity is not an absent role declaration. */ }
    // OPR.0.7.0.12: labelled work candidates for the refocus packet, only on request, so the
    // default answer is unchanged. In-progress rows are the candidate evidence, so they come
    // from the same unbounded read as the derivation; held and next work are bounded display lists.
    // Each list gets its own bound, so newer pending rows can never push a set-aside row out of
    // "held" (a parked row silently missing there is the costliest miss).
    // workspaces-ldf4.4: exclude removed/replaced prior-seat rows from current-seat next/held/recent
    // and surface them explicitly in priorSeatItems with destinationNodeId + destinationNodeStatus.
    if (c.req.query("candidates") === "1") {
      const heldRaw = withDestinationNodeMeta(repo, repo.list({ destinationSession: session, state: ["blocked"], limit: WORK_CANDIDATE_LIST_LIMIT + 1 }));
      const nextRaw = withDestinationNodeMeta(repo, repo.list({ destinationSession: session, state: ["pending"], limit: WORK_CANDIDATE_LIST_LIMIT + 1 }));
      for (const item of [...heldRaw, ...nextRaw]) {
        if (isPriorNodeDestination(item.destinationNodeStatus) && !priorById.has(item.qitemId)) {
          priorById.set(item.qitemId, item);
        }
      }
      const currentHeld = heldRaw.filter((item) => !isPriorNodeDestination(item.destinationNodeStatus));
      const currentNext = nextRaw.filter((item) => !isPriorNodeDestination(item.destinationNodeStatus));
      const heldTruncated = currentHeld.length > WORK_CANDIDATE_LIST_LIMIT;
      const nextTruncated = currentNext.length > WORK_CANDIDATE_LIST_LIMIT;
      const candidateMetaById: Map<QitemId, QueueDestinationNodeMeta> = new Map();
      for (const item of [...currentInProgress, ...currentHeld, ...currentNext]) {
        candidateMetaById.set(item.qitemId, {
          destinationNodeId: item.destinationNodeId,
          destinationNodeStatus: item.destinationNodeStatus,
        });
      }
      const workCandidates = deriveWorkCandidates(
        [...currentInProgress, ...currentHeld.slice(0, WORK_CANDIDATE_LIST_LIMIT), ...currentNext.slice(0, WORK_CANDIDATE_LIST_LIMIT)],
        missionsRoot,
        {
          getRow: (qitemId) => repo.getById(qitemId) ?? null,
          continuationOf: (qitemId) => repo.currentParkContinuation(qitemId),
        },
        nodeCurrentWorkFiles,
      );
      const priorSeatItems = [...priorById.values()];
      const adjustedPosition = {
        ...position,
        asDestination: {
          pending: currentCounts.pending,
          inProgress: currentCounts.inProgress,
          blocked: currentCounts.blocked,
          recent: currentRecent,
        },
      };
      return c.json({
        ...adjustedPosition,
        ...derived,
        role,
        priorSeatItems,
        // heldAndNextTruncated stays for trace scripts that predate the per-list flags.
        workCandidates: {
          ...workCandidates,
          held: workCandidates.held.map((entry) => {
            const meta = entry.qitemId ? candidateMetaById.get(entry.qitemId) : undefined;
            return meta ? { ...entry, ...meta } : entry;
          }),
          next: workCandidates.next.map((entry) => {
            const meta = entry.qitemId ? candidateMetaById.get(entry.qitemId) : undefined;
            return meta ? { ...entry, ...meta } : entry;
          }),
          heldTruncated,
          nextTruncated,
          heldAndNextTruncated: heldTruncated || nextTruncated,
        },
      });
    }
    const priorSeatItems = [...priorById.values()];
    const adjustedPosition = {
      ...position,
      asDestination: {
        pending: currentCounts.pending,
        inProgress: currentCounts.inProgress,
        blocked: currentCounts.blocked,
        recent: currentRecent,
      },
    };
    return c.json({ ...adjustedPosition, ...derived, role, priorSeatItems });
  });

  // GET /list — list with filters. MUST precede /:qitemId so the literal path wins.
  //
  // OPR.0.3.2.20 — `?attention=1` filter for the For You priority
  // windowing slice. Returns OPEN attention-class qitems (the durable
  // source of truth for the UI Action-required + Approval lenses) so
  // those surfaces don't depend on the lossy ephemeral client event
  // FIFO. Class membership matches the mission-control read layer
  // semantics: tier='human-gate' OR the ONE contract predicate
  // isHumanSeatSessionRef (human-seat /^human…@(kernel|host)$/ OR the A2
  // virtual-domain leg <local>@external). Open state defaults
  // to pending|in-progress|blocked (callers can still override via
  // `state=...`). Composable with destinationSession/sourceSession/
  // targetRepo/limit.
  // OPR.0.4.4.15 FR-1 — the aggregated attention read: ONE payload in the
  // shared P4 fanout contract ({items, hosts}), local always included,
  // subscribed remote hosts fanned out DAEMON-SIDE (the browser never
  // contacts a remote host). A NEW sibling endpoint by arch ruling 3 — the existing
  // /list?attention=1 wire below stays byte-preserved (the strongest form
  // of the zero-config negative AC).
  app.get("/attention-aggregate", async (c) => {
    const repo = getRepo(c);
    const store = c.get("settingsStore");
    // Same DI style as every other context dep — tests/QA inject a loader;
    // production falls back to the shared S11 reader over the operator's
    // real hosts.yaml.
    const registryLoader = c.get("hostRegistryLoader") ?? (() => loadHostRegistry(nodeCredentialFileReader, getDefaultOpenRigPath("hosts.yaml")));
    const payload = await aggregateAttention({
      // The SAME repo query the /list attention path runs, same open-state
      // default — invoked, not duplicated.
      listLocalAttention: () => repo.listAttention({ state: ["pending", "in-progress", "blocked"] }).map((item): AttentionItem => ({ ...item })),
      listSubscriptions: () => (store ? store.listFeedHostSubscriptions() : []),
      loadRegistry: registryLoader,
      remoteDaemons: nodeRemoteDaemonClient(),
    });
    return c.json(payload);
  });

  app.get("/human-updates", (c) => {
    const raw = Number(c.req.query("limit") ?? 20);
    if (!Number.isInteger(raw) || raw < 1 || raw > 100) return c.json({ error: "limit must be an integer from 1 to 100" }, 400);
    const rows = getRepo(c).listDeliveredHumanUpdates({ limit: raw + 1 });
    return c.json({ items: rows.slice(0, raw), limit: raw, truncated: rows.length > raw });
  });

  app.get("/list", (c) => {
    const destinationSession = c.req.query("destinationSession") || undefined;
    const sourceSession = c.req.query("sourceSession") || undefined;
    const stateRaw = c.req.query("state") || undefined;
    const targetRepo = c.req.query("targetRepo") || undefined;
    const parsedLimit = queryLimit(c);
    if (!parsedLimit.ok) return parsedLimit.response;
    const userLimit = parsedLimit.limit;
    const asSession = c.req.query("as") || undefined;
    const compact = c.req.query("compact") === "1";
    const rig = c.req.query("rig") || undefined;
    const activeOnly = c.req.query("activeOnly") === "1";
    const attention = c.req.query("attention") === "1";

    const state: QueueState[] | undefined = stateRaw
      ? (stateRaw.split(",") as QueueState[])
      : attention
        ? ["pending", "in-progress", "blocked"]
        : undefined;

    const repo = getRepo(c);
    if (!attention) {
      const items = repo.list({
        destinationSession,
        sourceSession,
        state,
        targetRepo,
        limit: userLimit,
        asSession,
        compact,
        rig,
        activeOnly,
      });
      return c.json(withDestinationNodeMeta(repo, items));
    }

    // OPR.0.3.2.20 — attention path goes through
    // QueueRepository.listAttention, which pushes the attention
    // predicate INTO the SQL WHERE clause so the LIMIT applies AFTER
    // attention filtering. Window-independent by construction: an
    // old human-gate item is never evicted by routine open qitems,
    // however many of them land after it (guard re-verify
    // qitem-20260518190827 BLOCKER 1). The earlier fetch-then-filter
    // shape (ATTENTION_FETCH_BOUND) is gone — the LIMIT bound is the
    // user-facing one only, applied at the SQL layer post-predicate.
    //
    // destinationSession/sourceSession/targetRepo are composable with
    // the attention predicate at the SQL layer (guard re-verify
    // qitem-20260518192210 BLOCKER 1 — the previous forward-fix
    // dropped composition). Scoped attention queries (e.g.,
    // attention=1&destinationSession=...) return ONLY the matching
    // attention items.
    const items = repo.listAttention({
      limit: userLimit,
      state,
      destinationSession,
      sourceSession,
      targetRepo,
    });
    // The domain rule again over what the port returned (the SQL stage runs the same function before LIMIT).
    return c.json(withDestinationNodeMeta(repo, items.filter(isHumanAttention)));
  });

  // Hono query parameters are an open map; these two routes use these names.
  type AttentionQuery = Record<string, string> & Partial<Record<"rig" | "limit" | "compact", string>>;

  // GET /overdue — surfaces in-progress qitems past closure_required_at.
  // MUST precede /:qitemId.
  app.get("/overdue", (c) => {
    // Slice 15 (finding 2): rig-scoped + bounded + compact-by-default, mirroring
    // /list — so `rig queue overdue` no longer dumps every rig's full bodies.
    const q: AttentionQuery = c.req.query();
    const rig = q.rig || undefined;
    const limitRaw = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const limit = limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    const compact = q.compact === "1" || q.compact === "true";
    const items = getRepo(c).findOverdue({ rig, limit, compact, damage: "mark" });
    return c.json(items);
  });

  // GET /undelivered — surfaces pending create-path nudge failures plus active
  // human-notification episodes whose gateway delivery ledger failed or never posted.
  // Rig-scoped + bounded + compact-by-default, mirroring /overdue.
  // MUST precede /:qitemId. READ-only (no retry — DR-2 is PM-gated on this surface's measurement).
  app.get("/undelivered", (c) => {
    const q: AttentionQuery = c.req.query();
    const rig = q.rig || undefined;
    const limitRaw = q.limit !== undefined ? Number.parseInt(q.limit, 10) : undefined;
    const limit = limitRaw !== undefined && Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
    const compact = q.compact === "1" || q.compact === "true";
    const items = getRepo(c).findUndelivered({ rig, limit, compact, damage: "mark" });
    // 0.5.1-54 classifier fold (PM ruling): LABEL each strand transient vs permanent-topology so the
    // count is actionable — permanent-topology (destination unresolvable on this daemon) routes to the
    // addressing family, not retry; transient is the only class a future DR-2 (held n=1) would touch.
    // OPR.0.5.6.14 — the LEDGER class wins when the repo derived one
    // (transport-failed / never-posted); a pane-bound strand shows the class
    // stored when its failure was written (workspaces-tb12y), never one read
    // out of the result text here.
    const classified = items.map((it) => ({ ...it, deliveryFailureClass: it.deliveryFailureClass ?? null }));
    return c.json(classified);
  });

  // GET /recent-transitions — one bounded, read-only topology chronology over
  // typed queue state/closure facts. `scope=instance` spans local rigs in ONE
  // read; a rig query stays backward-compatible. MUST precede /:qitemId.
  app.get("/recent-transitions", (c) => {
    const scopeKind = c.req.query("scope")?.trim();
    const rig = c.req.query("rig")?.trim();
    if (scopeKind && scopeKind !== "instance" && scopeKind !== "rig") {
      return c.json({ error: "invalid_scope", message: "scope must be instance or rig" }, 400);
    }
    if (scopeKind !== "instance" && !rig) {
      return c.json({ error: "rig_required", message: "rig is required for a rig RECENT read" }, 400);
    }
    const raw = c.req.query("limit");
    const parsed = raw == null ? 20 : Number.parseInt(raw, 10);
    const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : 20;
    const scope = scopeKind === "instance"
      ? { kind: "instance" } as const
      : { kind: "rig", rig: rig! } as const;
    return c.json(getRepo(c).listRecentTransitions(scope, limit));
  });

  // ---- SSE watch over coordination events ----
  // MUST precede /:qitemId so the literal `watch` and `sse` paths win
  // over the bare-param route (otherwise GET /api/queue/sse resolves as
  // /:qitemId with qitemId="sse" and returns 404 qitem_not_found).
  // Mounted at both /watch (legacy alias) and /sse (Phase A contract per IMPL).
  // Same handler; either path emits the identical event stream.
  const sseHandler = (c: Parameters<typeof streamSSE>[0]) => {
    const eventBus = getEventBus(c);
    return streamSSE(c, async (stream) => {
      const unsubscribe = eventBus.subscribe((event) => {
        if (
          event.type !== "queue.created" &&
          event.type !== "queue.handed_off" &&
          event.type !== "queue.claimed" &&
          event.type !== "queue.unclaimed" &&
          event.type !== "qitem.fallback_routed" &&
          event.type !== "qitem.closure_overdue" &&
          event.type !== "inbox.absorbed" &&
          event.type !== "inbox.denied"
        ) return;
        const sse = { id: String(event.seq), data: JSON.stringify(event) };
        stream.writeSSE(sse).catch(() => {});
      });

      try {
        await new Promise<void>((resolve) => {
          stream.onAbort(() => resolve());
        });
      } finally {
        unsubscribe();
      }
    });
  };

  app.get("/watch", sseHandler);
  app.get("/sse", sseHandler);

  // GET /:qitemId/transitions — registered before /:qitemId so the literal
  // suffix wins over the bare param route.
  app.get("/:qitemId/transitions", (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const repo = getRepo(c);
    if (!repo.getById(qitemId)) return c.json({ error: "qitem_not_found" }, 404);
    return c.json(repo.listTransitions(qitemId));
  });

  // GET /:qitemId — show one
  app.get("/:qitemId", (c) => {
    const qitemId = mintQitemId(c.req.param("qitemId"));
    const repo = getRepo(c);
    const item = repo.getById(qitemId);
    if (!item) return c.json({ error: "qitem_not_found" }, 404);
    // #1029: the wake path's own routing decision, so a reader never guesses a registered
    // person's alias from its spelling (there may be no wake result yet, e.g. --no-nudge).
    // The owner notification level is what the Slack selector keys on: a registered person who
    // is also a seat with a pane is pane-bound, yet the gateway may still post the row to them.
    return c.json({
      ...item,
      ...destinationNodeMetaFor(repo, item),
      destinationClass: repo.classifyDestinationOf(item.destinationSession).class,
      ownerNotificationLevel: repo.transitionLog.latestOwnerNotificationForQitem(qitemId)?.ownerNotificationLevel ?? null,
      wakeReturnNotice: repo.transitionLog.listForQitem(qitemId).reverse().find((transition) =>
        transition.actorSession === "queue@system" && transition.transitionNote?.startsWith("Wake target replaced:")
      )?.transitionNote ?? null,
    });
  });

  // ---- Inbox routes (mailbox) ----

  app.post("/inbox/drop", async (c) => {
    // P18 sender-provenance: the sender is DERIVED from the authenticated transport header (stamped
    // once by the CLI from the seat env), NEVER from the request body. senderSession/authenticatedSender
    // are intentionally NOT read from the body — a body-supplied identity is forgeable false history in
    // the channel of record (inbox_entries.sender_session → absorb → the receiver's queue).
    const body = await jsonBody<{
      inboxId?: string;
      destinationSession?: string;
      body?: string;
      tags?: string[];
      urgency?: string;
      auditPointer?: string;
    }>(c);
    // P18 SWEEP (actor-to-label test): the sender is DERIVED from the transport header, NEVER the body
    // — a body-supplied identity is forgeable false history. No body claim is read, so with no header
    // there is no actor at all to LABEL → 400 actor_required (parameter completeness, the queue.ts:215
    // class), NOT the retired 401 refusal-of-an-uncertifiable-sender. Converges on the shape
    // resolveActorWithDeferral already uses for nothing-to-record.
    const identity = requireSenderIdentity(c, { verb: "inbox drop" });
    if (!identity.ok) return identity.response;
    const senderSession = identity.session; // transport-derived, authoritative
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);
    if (body.inboxId !== undefined && typeof body.inboxId !== "string") {
      return c.json({ error: "invalid_inbox_id", message: "inboxId must be a string" }, 400);
    }

    try {
      const { entry, created } = getInbox(c).dropWithOutcome({
        inboxId: body.inboxId,
        destinationSession: body.destinationSession,
        senderSession, // transport-derived, authoritative
        body: body.body,
        tags: body.tags,
        urgency: body.urgency,
        auditPointer: body.auditPointer,
        identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 (or relay:v1 on a relayed hop) — no body sender is read, so claimed:v1 cannot arise here
      });
      // A drop of an id that already exists wrote nothing: say so (200, alreadyDropped) with the stored entry, whose state shows what became of it.
      return created ? c.json(entry, 201) : c.json({ ...entry, alreadyDropped: true }, 200);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/inbox/:inboxId/absorb", async (c) => {
    const inboxId = c.req.param("inboxId");
    const body = await jsonBody<{ receiverSession?: string }>(c);
    // P21 I3: the receiver is the transport-derived sender, never body.receiverSession.
    const identity = requireActingIdentity(c, { verb: "inbox absorb", route: "inbox.absorb", bodyClaim: body.receiverSession });
    if (!identity.ok) return identity.response;
    try {
      const result = await getInbox(c).absorb(inboxId, identity.session, resolveRecordedProvenance(c, identity));
      return c.json(result);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.post("/inbox/:inboxId/deny", async (c) => {
    const inboxId = c.req.param("inboxId");
    const body = await jsonBody<{ receiverSession?: string; reason?: string }>(c);
    // P21 I3: the receiver is the transport-derived sender, never body.receiverSession.
    const identity = requireActingIdentity(c, { verb: "inbox deny", route: "inbox.deny", bodyClaim: body.receiverSession });
    if (!identity.ok) return identity.response;
    if (!body.reason) return c.json({ error: "reason is required" }, 400);
    try {
      const entry = getInbox(c).deny(inboxId, identity.session, body.reason);
      return c.json(entry);
    } catch (err) {
      return errorResponse(c, err);
    }
  });

  app.get("/inbox/pending", (c) => {
    const destinationSession = c.req.query("destinationSession");
    if (!destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    // workspaces-4lga: the bodies go only to the seat the list is about (message-body-access.ts).
    return c.json(messageBodiesForReader(getInbox(c).listPending(destinationSession), transportSenderSession(c), destinationSession));
  });

  app.get("/inbox/list", (c) => {
    const destinationSession = c.req.query("destinationSession");
    if (!destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    const parsed = queryLimit(c);
    if (!parsed.ok) return parsed.response;
    return c.json(messageBodiesForReader(getInbox(c).listForDestination(destinationSession, parsed.limit), transportSenderSession(c), destinationSession));
  });

  // ---- Outbox routes ----

  app.post("/outbox/record", async (c) => {
    const body = await jsonBody<{
      outboxId?: string;
      senderSession?: string;
      destinationSession?: string;
      body?: string;
      tags?: string[];
      urgency?: string;
      auditPointer?: string;
    }>(c);
    // P21 I3: the outbox sender is the transport-derived identity, never body.senderSession.
    const identity = requireSenderIdentity(c, { verb: "outbox record", bodyClaim: body.senderSession });
    if (!identity.ok) return identity.response;
    if (!body.destinationSession) return c.json({ error: "destinationSession is required" }, 400);
    if (!body.body) return c.json({ error: "body is required" }, 400);
    if (body.tags != null && !Array.isArray(body.tags)) return c.json({ error: "tags must be an array of strings" }, 400);
    if (typeof body.outboxId === "string" && admitCallerOutboxId(body.outboxId)) {
      return c.json({ error: `outboxId may not start with a daemon-reserved prefix (${DAEMON_OUTBOX_ID_PREFIXES.join(", ")})` }, 400);
    }

    let target;
    try { target = getRepo(c).targetAtAdmission(body.destinationSession); }
    catch (error) {
      if (error instanceof TargetNodeAdmissionError) return c.json({ ok: false, reason: error.code, error: error.message }, 409);
      throw error;
    }
    const entry = getOutbox(c).record({
      outboxId: body.outboxId,
      senderSession: identity.session,
      destinationSession: body.destinationSession,
      body: body.body,
      tags: body.tags,
      urgency: body.urgency,
      auditPointer: body.auditPointer,
      messageClass: "content", // workspaces-865n: an audit row of a plain send
      origin: "manual-record", // OF-77: daemon-written, so RSI D8 can tell audit rows from send rows
      identityProvenance: resolveRecordedProvenance(c, identity), // P21 §4 era-stamp: transport:v1 if the header proved it here, else claimed:v1 (resolveRecordedProvenance degrades)
    }, target);
    return c.json(entry, 201);
  });

  app.get("/outbox/list", (c) => {
    const senderSession = c.req.query("senderSession");
    if (!senderSession) return c.json({ error: "senderSession is required" }, 400);
    const parsed = queryLimit(c);
    if (!parsed.ok) return parsed.response;
    return c.json(messageBodiesForReader(getOutbox(c).listForSender(senderSession, parsed.limit).map(publicOutboxEntry), transportSenderSession(c), senderSession));
  });

  return app;
}
