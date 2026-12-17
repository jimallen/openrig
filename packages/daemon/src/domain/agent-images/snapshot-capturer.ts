// Fork Primitive + Starter Agent Images v0 (PL-016) — snapshot capturer.
//
// Captures a productive seat's resumable state into a new agent_image:
// runtime-specific resume token + manifest + optional cwd-deltas. Used
// by `rig agent-image create <source-session> --name <name>` and the
// daemon HTTP route /api/agent-images/snapshot.
//
// Resume-token discovery routes through resume-token-discovery.ts so
// the same logic is shared with the /api/agent-images/fork route.
//
// Failure modes surface honest errors per
// docs/as-built/architecture/adapters-and-runtimes.md § Resume
// honesty (no fabricated tokens; no auto-fallback to fresh).

import type { Clock } from "../time-values.js";
import type { ResumeTokenFacts } from "./resume-token-facts.js";
import {
  AgentImageError,
  type AgentImageManifest,
} from "./agent-image-types.js";
import type { AgentImageLibraryService, PendingImageInstall } from "./agent-image-library-service.js";
import { discoverResumeToken } from "./resume-token-discovery.js";

export interface CaptureSnapshotOpts {
  sourceSession: string;
  name: string;
  version?: string | undefined;
  notes?: string | undefined;
  estimatedTokens?: number | undefined;
  lineage?: string[] | undefined;
  files?: Map<string, string>;
}

export interface CaptureSnapshotResult {
  imageId: string;
  imagePath: string;
  manifest: AgentImageManifest;
}

export interface PendingCaptureSnapshotResult extends CaptureSnapshotResult {
  installReceipt: PendingImageInstall;
}

export interface SnapshotCapturerDeps {
  resumeFacts: ResumeTokenFacts;
  agentImageLibrary: AgentImageLibraryService;
  /** Target install root — typically ~/.openrig/agent-images/. */
  targetRoot: string;
  /** Wall clock for captured manifest createdAt timestamps. */
  clock: Clock;
}

export class SnapshotCapturer {
  private readonly deps: SnapshotCapturerDeps;
  private readonly clock: Clock;

  constructor(deps: SnapshotCapturerDeps) {
    this.deps = deps;
    this.clock = deps.clock;
  }

  /** The library root where this capturer installs snapshots. */
  get targetRoot(): string { return this.deps.targetRoot; }

  capture(opts: CaptureSnapshotOpts): CaptureSnapshotResult {
    const plan = this.capturePlan(opts);
    const imagePath = this.deps.agentImageLibrary.install(this.deps.targetRoot, plan.manifest, plan.fileContents);
    this.deps.agentImageLibrary.scan();
    return { imageId: `agent-image:${plan.name}:${plan.version}`, imagePath, manifest: plan.manifest };
  }

  /** A fork may roll back only the image this capture just installed, until it commits that image. */
  captureForFork(opts: CaptureSnapshotOpts): PendingCaptureSnapshotResult {
    const plan = this.capturePlan(opts);
    const installReceipt = this.deps.agentImageLibrary.installPending(this.deps.targetRoot, plan.manifest, plan.fileContents);
    this.deps.agentImageLibrary.scan();
    return { imageId: `agent-image:${plan.name}:${plan.version}`, imagePath: installReceipt.imagePath, manifest: plan.manifest, installReceipt };
  }

  private capturePlan(opts: CaptureSnapshotOpts): { name: string; version: string; manifest: AgentImageManifest; fileContents: Map<string, string> } {
    const { sourceSession, name } = opts;
    const version = opts.version ?? "1";

    const discovery = discoverResumeToken(this.deps.resumeFacts, sourceSession);
    if (!discovery.ok) {
      throw new AgentImageError(
        discovery.failure.code === "session_not_found" ? "image_not_found" : "runtime_mismatch",
        discovery.failure.message,
        { sourceSession },
      );
    }
    const { runtime, nativeId, nodeCwd } = discovery.result;
    if (!nativeId) {
      throw new AgentImageError(
        "image_not_found",
        `Could not discover a resume token for ${runtime} source session '${sourceSession}'. The session may not have a native conversation id yet — try again after the seat has produced output, or use rig context --refresh to re-sample.`,
        { sourceSession, runtime },
      );
    }

    const manifest: AgentImageManifest = {
      name,
      version,
      runtime,
      sourceSeat: sourceSession,
      sourceSessionId: nativeId,
      sourceResumeToken: nativeId,
      // PL-016 source-cwd behavior:
      // capture source seat's resolved cwd so the Use-as-starter
      // snippet can emit `cwd: <source_cwd>`. nodeCwd may be null when
      // the source node has no recorded cwd (legacy fixture or seat
      // pre-cwd-capture); manifest field is omitted in that case.
      ...(nodeCwd ? { sourceCwd: nodeCwd } : {}),
      createdAt: this.clock.now(),
      ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
      files: [],
      ...(opts.estimatedTokens !== undefined ? { estimatedTokens: opts.estimatedTokens } : {}),
      ...(opts.lineage !== undefined ? { lineage: [...opts.lineage] } : {}),
    };
    const fileContents = opts.files ?? new Map<string, string>();
    return { name, version, manifest, fileContents };
  }
}
