// workspaces-43k2.89 (U12 F229): seat-forking workflow domain service.
//
// Owns attribute inheritance, early task refusal, one-shot resume-honesty guard,
// pre-capture admission, --keep-image capture/pin/commit/discard compensation,
// and fork_launch_failed reclassification — independent of HTTP transport.

import type { AgentImageLibraryService, PendingImageInstall } from "./agent-image-library-service.js";
import type { SnapshotCapturer } from "./snapshot-capturer.js";
import type { ForkSources, ForkSourceShape } from "./fork-sources.js";
import { AgentImageError } from "./agent-image-types.js";
import {
  chooseForkImageNames,
  decideForkImageRetention,
  decideForkImageTarget,
  type ForkTargetLookup,
} from "./fork-image-decision.js";
import { qualifyLogicalId } from "../logical-id.js";
import { deriveCanonicalSessionName } from "../session-name.js";
import type { RigId } from "../rig-id.js";
import type { AddMemberOutcome, AddMemberResult } from "../rigspec-instantiator.js";
import {
  admitSeat,
  noAdmissionWired,
  type SeatAdmission,
  type SeatAdmissionRefusalCode,
  type SeatAdmissionVerdict,
} from "../seat-tasks/ports.js";

export interface ForkMemberEdge {
  from: string;
  to: string;
  kind: string;
}

export interface ForkAddMemberRequest {
  rigId: RigId;
  pod: string;
  member: Record<string, unknown>;
  edges?: ForkMemberEdge[] | undefined;
  task?: unknown;
  rigRoot: string;
}

export type ForkAddMemberResult =
  | { supported: false }
  | { supported: true; outcome: AddMemberOutcome };

export type ForkAddMemberPort = (request: ForkAddMemberRequest) => Promise<ForkAddMemberResult>;

export type ForkSnapshotCapturer = Pick<SnapshotCapturer, "targetRoot" | "captureForFork">;

export type ForkImageLibrary = Pick<
  AgentImageLibraryService,
  "assertCaptureUnambiguous" | "pinPending" | "commitPending" | "unpinPending" | "discardPending"
>;

export interface SeatForkDeps {
  forkSources: ForkSources;
  addMember: ForkAddMemberPort;
  validateTaskRef: (raw: unknown) => string | null;
  targetRig?: ForkTargetLookup | undefined;
  seatAdmission?: SeatAdmission | undefined;
  snapshotCapturer?: ForkSnapshotCapturer | undefined;
  agentImageLibrary?: ForkImageLibrary | undefined;
}

export interface SeatForkCommand {
  sourceSession: string;
  rigId: RigId;
  pod: string;
  member: string;
  rigRoot: string;
  keepImage?: boolean | undefined;
  imageName?: string | undefined;
  imageVersion?: string | undefined;
  edges?: ForkMemberEdge[] | undefined;
  task?: unknown;
}

export interface ForkImageRecord {
  id: string;
  name: string;
  version: string;
  pinned: boolean;
}

export interface ForkImageCleanupFailure extends ForkImageRecord {
  discardFailed: string;
  unpinFailed?: string;
}

export type ForkImageAttachment = ForkImageRecord | ForkImageCleanupFailure;

export type SeatForkOutcome =
  | { kind: "forked"; outcome: Extract<AddMemberOutcome, { ok: true }>; image?: ForkImageRecord }
  | { kind: "source_not_found"; message: string }
  | { kind: "task_required"; message: string }
  | { kind: "resume_discovery_failed"; code: "session_not_found" | "runtime_unsupported"; message: string }
  | { kind: "resume_token_unavailable"; message: string }
  | { kind: "target_unavailable"; message: string }
  | { kind: "rig_not_found"; message: string }
  | { kind: "member_conflict"; message: string }
  | { kind: "admission_refused"; code: SeatAdmissionRefusalCode; message: string }
  | { kind: "snapshot_capturer_unavailable" }
  | { kind: "image_ambiguous"; code: string; message: string; details: Record<string, unknown> | null }
  | {
      kind: "snapshot_failed";
      code: string;
      message: string;
      details?: Record<string, unknown> | null;
      okFalse?: boolean;
      retainedSeat?: string;
      image?: ForkImageAttachment;
    }
  | {
      kind: "fork_launch_failed";
      message: string;
      result: AddMemberResult;
      retainedSeat?: string;
      image?: ForkImageAttachment;
    }
  | {
      kind: "add_member_refused";
      outcome: Extract<AddMemberOutcome, { ok: false }>;
      message?: string;
      retainedSeat?: string;
      image?: ForkImageAttachment;
    }
  | {
      kind: "fork_failed";
      message: string;
      okFalse?: boolean;
      retainedSeat?: string;
      image?: ForkImageAttachment;
    }
  | {
      kind: "seat_state_unknown";
      message: string;
      priorOutcome?: Exclude<SeatForkOutcome, { kind: "seat_state_unknown" }>;
      image?: ForkImageCleanupFailure;
    };

/** The image a --keep-image fork installed and its pending cleanup capability. */
interface KeptImage {
  dir: string;
  receipt: PendingImageInstall;
  image: ForkImageRecord;
}

/** Why a kept image could not be removed: the removal's own failure, and the unpin's when that failed first. */
interface KeptImageCleanup {
  discardFailed: string;
  unpinFailed?: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAmbiguous(err: unknown): err is AgentImageError {
  return err instanceof AgentImageError && err.code === "image_ambiguous";
}

/** Unpin, then remove, only the image this fork installed. Never throws: undefined when it is gone, else what failed. */
function discardKeptImage(lib: ForkImageLibrary, kept: KeptImage): KeptImageCleanup | undefined {
  let unpinFailed: string | undefined;
  if (kept.image.pinned) {
    try {
      lib.unpinPending(kept.receipt);
      kept.image.pinned = false;
    } catch (err) {
      unpinFailed = errorMessage(err);
    }
  }
  try {
    lib.discardPending(kept.receipt);
    return undefined;
  } catch (err) {
    return { discardFailed: errorMessage(err), ...(unpinFailed !== undefined ? { unpinFailed } : {}) };
  }
}

function classifySnapshotFailure(err: unknown): Extract<SeatForkOutcome, { kind: "snapshot_failed" }> {
  if (err instanceof AgentImageError) {
    return { kind: "snapshot_failed", code: err.code, message: err.message, details: err.details ?? null };
  }
  return { kind: "snapshot_failed", code: "fork_snapshot_failed", message: errorMessage(err) };
}

/** Build the successor member specification mirroring the source seat's launch attributes. */
export function buildForkMemberFragment(
  member: string,
  source: ForkSourceShape,
  sessionSource: Record<string, unknown>,
): Record<string, unknown> {
  return {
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
  };
}

type ConvergedAttempt =
  | Extract<SeatForkOutcome, { kind: "forked" }>
  | Extract<SeatForkOutcome, { kind: "fork_launch_failed" }>
  | Extract<SeatForkOutcome, { kind: "add_member_refused" }>
  | Extract<SeatForkOutcome, { kind: "fork_failed" }>
  | Extract<SeatForkOutcome, { kind: "snapshot_failed" }>;

function attemptFailureMessage(attempt: ConvergedAttempt): string {
  if (attempt.kind === "add_member_refused") {
    if (attempt.message !== undefined) return attempt.message;
    return "message" in attempt.outcome ? attempt.outcome.message : "Fork failed";
  }
  if (attempt.kind === "forked") return "Fork failed";
  return attempt.message;
}

function attachImage(attempt: ConvergedAttempt, image: ForkImageAttachment): ConvergedAttempt {
  if (attempt.kind === "forked") {
    return "discardFailed" in image ? attempt : { ...attempt, image };
  }
  return { ...attempt, image };
}

function attachRetainedFailure(attempt: ConvergedAttempt, logicalId: string, image: ForkImageRecord): ConvergedAttempt {
  const failure = attemptFailureMessage(attempt);
  const message = `${failure}${/[.!?]$/.test(failure) ? "" : "."} Kept seat ${logicalId} and image ${image.name} v${image.version} pinned for retry.`;
  switch (attempt.kind) {
    case "forked":
      return { ...attempt, image };
    case "fork_launch_failed":
      return { ...attempt, retainedSeat: logicalId, message, image };
    case "add_member_refused":
      return { ...attempt, retainedSeat: logicalId, message, image };
    case "fork_failed":
      return { ...attempt, okFalse: true, retainedSeat: logicalId, message, image };
    case "snapshot_failed":
      return { ...attempt, okFalse: true, retainedSeat: logicalId, message, image };
  }
}

export class SeatForkService {
  private readonly deps: SeatForkDeps;

  constructor(deps: SeatForkDeps) {
    this.deps = deps;
  }

  async fork(cmd: SeatForkCommand): Promise<SeatForkOutcome> {
    const { sourceSession, rigId, pod, member, rigRoot } = cmd;

    // Resolve the source seat's launch shape so the successor mirrors it
    // (agent_ref / profile / cwd / codex profile). The native resume id is
    // NOT read here — it is resolved separately below and kept daemon-local.
    const source = this.deps.forkSources.source(sourceSession);
    if (!source) {
      return {
        kind: "source_not_found",
        message: `Source session '${sourceSession}' not found. Run 'rig ps --nodes' to see what's running.`,
      };
    }

    // workspaces-gy8r: refuse a fork with no well-formed task after the read-only source lookup and BEFORE any snapshot or image pin,
    // so a refused fork leaves nothing behind and an unknown source is still session_not_found.
    if (this.deps.validateTaskRef(cmd.task) === null) {
      return {
        kind: "task_required",
        message: "A seat is forked only for a task: name it with --task <ref> (an open task id: letters, digits and . _ : / # -, at most 200 characters). Nothing was created.",
      };
    }

    const logicalId = qualifyLogicalId(pod, member);
    const addForkedSeat = async (
      sessionSource: Record<string, unknown>,
    ): Promise<{ attempt: ConvergedAttempt; outcome?: AddMemberOutcome }> => {
      const added = await this.deps.addMember({
        rigId,
        pod,
        member: buildForkMemberFragment(member, source, sessionSource),
        edges: cmd.edges,
        task: cmd.task,
        rigRoot,
      });
      if (!added.supported) {
        return {
          attempt: { kind: "fork_failed", message: "Unexpected converge result for fork add_member" },
        };
      }
      const outcome = added.outcome;
      if (outcome.ok && outcome.result.node.status === "failed") {
        const node = outcome.result.node;
        return {
          attempt: {
            kind: "fork_launch_failed",
            message: `Fork created seat ${node.logicalId}, but launch failed: ${node.error ?? "unknown error"}. The seat remains for inspection.`,
            result: outcome.result,
          },
          outcome,
        };
      }
      if (outcome.ok) {
        return { attempt: { kind: "forked", outcome }, outcome };
      }
      return { attempt: { kind: "add_member_refused", outcome }, outcome };
    };

    if (!cmd.keepImage) {
      // Default one-shot: resolve the native resume id server-side. Honest
      // rejection on terminal / no-token — NEVER fabricate (resume-honesty).
      const discovery = this.deps.forkSources.resumeToken(sourceSession);
      if (!discovery.ok) {
        return {
          kind: "resume_discovery_failed",
          code: discovery.failure.code,
          message: discovery.failure.message,
        };
      }
      const nativeId = discovery.result.nativeId;
      if (!nativeId) {
        return {
          kind: "resume_token_unavailable",
          message: `Could not discover a resume token for ${discovery.result.runtime} source session '${sourceSession}'. The seat may not have a native conversation id yet — try again after it has produced output. No token was fabricated and no fresh seat was cold-started.`,
        };
      }
      const { attempt } = await addForkedSeat({ mode: "fork", ref: { kind: "native_id", value: nativeId } });
      return attempt;
    }

    // --keep-image: full target & admission check BEFORE any capture or pin, so a refusal leaves no image.
    const targetDecision = decideForkImageTarget(this.deps.targetRig ? this.deps.targetRig(rigId) : undefined, logicalId);
    if (targetDecision.kind === "unavailable") {
      return {
        kind: "target_unavailable",
        message: "The fork cannot check its seat's task before keeping an image.",
      };
    }
    if (targetDecision.kind === "not_found") {
      return {
        kind: "rig_not_found",
        message: `Rig "${rigId}" not found. Nothing was created.`,
      };
    }
    if (targetDecision.kind === "conflict") {
      return {
        kind: "member_conflict",
        message: `Member "${logicalId}" already exists in rig "${targetDecision.target.name}". Pick a different member id, or remove the existing seat first. Nothing was created.`,
      };
    }
    const target = targetDecision.target;
    const seat = { rigName: target.name, logicalId, sessionName: deriveCanonicalSessionName(pod, member, target.name) };
    const verdict: SeatAdmissionVerdict = this.deps.seatAdmission
      ? await admitSeat(seat, cmd.task, this.deps.seatAdmission)
      : noAdmissionWired(seat);
    if (!verdict.admitted) {
      return {
        kind: "admission_refused",
        code: verdict.code,
        message: verdict.message,
      };
    }
    const capturer = this.deps.snapshotCapturer;
    const lib = this.deps.agentImageLibrary;
    if (!capturer || !lib) {
      return { kind: "snapshot_capturer_unavailable" };
    }
    const { name: imageName, version } = chooseForkImageNames(member, cmd.imageName, cmd.imageVersion);

    try {
      lib.assertCaptureUnambiguous(imageName, version, capturer.targetRoot);
    } catch (err) {
      if (isAmbiguous(err)) {
        return {
          kind: "image_ambiguous",
          code: "image_ambiguous",
          message: `image_ambiguous: ${err.message}`,
          details: err.details ?? null,
        };
      }
      return {
        kind: "snapshot_failed",
        code: "fork_snapshot_failed",
        message: errorMessage(err),
        okFalse: true,
      };
    }

    // workspaces-0zo6: once the capture has returned, every exit passes the one `finally` below.
    // The image stays only when this fork created its seat; otherwise it is unpinned and discarded
    // through its pending-install receipt.
    let installed: KeptImage | undefined;
    let attempt: ConvergedAttempt | undefined;
    let unknownSeatOutcome: Extract<SeatForkOutcome, { kind: "seat_state_unknown" }> | undefined;
    let keep = false;
    let cleanup: KeptImageCleanup | undefined;
    try {
      let converging = false;
      let addOutcome: AddMemberOutcome | undefined;
      try {
        const cap = capturer.captureForFork({ sourceSession, name: imageName, version });
        installed = {
          dir: cap.imagePath,
          receipt: cap.installReceipt,
          image: { id: cap.imageId, name: imageName, version, pinned: false },
        };
        lib.pinPending(cap.installReceipt);
        installed.image.pinned = true;
        converging = true;
        const added = await addForkedSeat({ mode: "agent_image", ref: { kind: "image_name", value: imageName, version } });
        attempt = added.attempt;
        addOutcome = added.outcome;
      } catch (err) {
        attempt = converging
          ? { kind: "fork_failed", message: errorMessage(err) }
          : classifySnapshotFailure(err);
      }
      const retention = decideForkImageRetention(
        { installed, outcome: addOutcome, rigId, logicalId },
        (id) => this.deps.targetRig?.(id),
      );
      if (retention.kind === "unknown") throw retention.error;
      if (retention.kind === "retain" && installed) {
        lib.commitPending(installed.receipt);
        keep = true;
      }
    } catch (err) {
      unknownSeatOutcome = {
        kind: "seat_state_unknown",
        message: `The state of seat ${logicalId} in rig ${target.name} (${rigId}) is unknown: the forked seat could not be checked after the fork: ${errorMessage(err)}. Check the rig and seat.`,
        ...(attempt ? { priorOutcome: attempt } : {}),
      };
    } finally {
      if (installed && !keep) cleanup = discardKeptImage(lib, installed);
    }

    if (unknownSeatOutcome) {
      return cleanup && installed
        ? { ...unknownSeatOutcome, image: { ...installed.image, ...cleanup } }
        : unknownSeatOutcome;
    }

    const finalAttempt: ConvergedAttempt = attempt ?? { kind: "fork_failed", message: "Fork failed" };
    if (!installed || keep) {
      if (installed && keep && finalAttempt.kind !== "forked") {
        return attachRetainedFailure(finalAttempt, logicalId, installed.image);
      }
      return installed ? attachImage(finalAttempt, installed.image) : finalAttempt;
    }
    if (cleanup) {
      return attachImage(finalAttempt, { ...installed.image, ...cleanup });
    }
    return finalAttempt;
  }
}
