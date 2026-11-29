import { terminalAuthGuard } from "../middleware/terminal-auth-guard.js";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import type { RigRepository } from "../domain/rig-repository.js";
import { describeAmbiguousSessionName, distinctRigIds, findSessionNameMatches } from "../domain/session-name-matches.js";
import type { TranscriptIngestHealth, TranscriptStore } from "../domain/transcript-store.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import { startTmuxTranscriptCapture } from "../domain/transcript-capture.js";
import { isTerminalAttachment } from "../domain/binding-pane.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";

interface SessionRow {
  node_id: NodeId;
}

interface NodeRow {
  rig_id: RigId;
  runtime: string | null;
}

interface BindingRow {
  attachment_type: string | null;
  tmux_session: SessionName | null;
}

const CAPTURE_WARMUP_MS = 150;

function resolveSessionToRig(
  db: Database.Database,
  rigRepo: RigRepository,
  sessionName: string,
): { rigName: string; nodeId: NodeId; runtime: string | null } | { error: string; status: number } {
  // Find ALL sessions with this name to detect ambiguity. Live rigs answer before archived
  // ones (findSessionNameMatches).
  const sessionRows = findSessionNameMatches(db, sessionName);

  if (sessionRows.length === 0) {
    return {
      error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      status: 404,
    };
  }

  // Ambiguity is counted over distinct rig IDS: two live rigs may share a rig NAME.
  if (distinctRigIds(sessionRows).length > 1) {
    return { error: describeAmbiguousSessionName(db, sessionName, sessionRows), status: 409 };
  }

  const nodeId = sessionRows[0]!.node_id;
  const nodeRow = db
    .prepare("SELECT rig_id, runtime FROM nodes WHERE id = ?")
    .get(nodeId) as NodeRow | undefined;
  const rig = nodeRow ? rigRepo.getRig(nodeRow.rig_id) : null;
  if (!nodeRow || !rig) {
    return {
      error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      status: 404,
    };
  }
  return { rigName: rig.rig.name, nodeId, runtime: nodeRow.runtime };
}

async function tryStartCaptureForSession(
  db: Database.Database,
  transcriptStore: TranscriptStore,
  tmuxAdapter: TmuxAdapter | undefined,
  rigName: string,
  nodeId: NodeId,
  sessionName: string,
): Promise<boolean> {
  const binding = db
    .prepare("SELECT attachment_type, tmux_session FROM bindings WHERE node_id = ?")
    .get(nodeId) as BindingRow | undefined;
  if (!binding) return false;
  if (!isTerminalAttachment(binding.attachment_type)) return false;
  if (!binding.tmux_session || binding.tmux_session !== sessionName) return false;
  const result = await startTmuxTranscriptCapture(tmuxAdapter, transcriptStore, rigName, sessionName);
  return result.started;
}

type RouteIngestHealth = TranscriptIngestHealth & { runtime: string | null };

async function ensureTranscriptIngest(
  db: Database.Database,
  transcriptStore: TranscriptStore,
  tmuxAdapter: TmuxAdapter | undefined,
  resolution: { rigName: string; nodeId: NodeId; runtime: string | null },
  sessionName: string,
): Promise<{ health: RouteIngestHealth; started: boolean }> {
  let health = transcriptStore.getIngestHealth(resolution.rigName, sessionName);
  let started = false;
  if (health.state !== "live") {
    started = await tryStartCaptureForSession(
      db,
      transcriptStore,
      tmuxAdapter,
      resolution.rigName,
      resolution.nodeId,
      sessionName,
    );
    if (started) {
      await new Promise((resolve) => setTimeout(resolve, CAPTURE_WARMUP_MS));
      health = transcriptStore.getIngestHealth(resolution.rigName, sessionName);
    }
  }
  return { health: { ...health, runtime: resolution.runtime }, started };
}

function transcriptIngestError(sessionName: string, health: RouteIngestHealth, started = false): string {
  const runtime = health.runtime ?? "unknown runtime";
  if (health.reason === "capture_missing") {
    if (started) {
      return `No transcript for '${sessionName}' yet (${runtime}). Transcript capture was missing and has been started now. Retry after the session emits new output.`;
    }
    return `No transcript for '${sessionName}' (${runtime}; ingest unavailable: ${health.reason}). Transcripts start automatically on next rig up.`;
  }
  return `Transcript ingest degraded for '${sessionName}' (${runtime}; state=${health.state}; reason=${health.reason}). Do not conclude the session was quiet from this transcript.`;
}

export function transcriptRoutes(): Hono {
  const router = new Hono();
  // workspaces-o9o.78 (Jim, 2026-11-17): a transcript is a seat's screen history, so it is a terminal-class read: the terminal token is
  // required from every peer, since every daemon holds one (workspaces-lxf5; terminalAuthGuard).
  router.use("*", terminalAuthGuard());

  router.get("/:session/tail", async (c) => {
    const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore;
    const db = c.get("db" as never) as Database.Database;
    const rigRepo = c.get("rigRepo" as never) as RigRepository;
    const tmuxAdapter = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
    const sessionName = c.req.param("session");
    const rawLines = parseInt(c.req.query("lines") ?? "50", 10);
    const lines = isNaN(rawLines) || rawLines < 1 ? 50 : rawLines;

    if (!transcriptStore?.enabled) {
      return c.json(
        { error: "Transcripts are disabled. Enable with: rig config set transcripts.enabled true" },
        404,
      );
    }

    const resolution = resolveSessionToRig(db, rigRepo, sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const ingest = await ensureTranscriptIngest(
      db, transcriptStore, tmuxAdapter, resolution, sessionName,
    );
    const ingestHealth = ingest.health;
    if (ingestHealth.state !== "live") {
      return c.json(
        { error: transcriptIngestError(sessionName, ingestHealth, ingest.started), ingestHealth },
        ingestHealth.state === "unavailable" ? 404 : 503,
      );
    }

    const content = transcriptStore.readTail(resolution.rigName, sessionName, lines);
    if (content === null || content === "") {
      const emptyHealth: RouteIngestHealth = {
        ...ingestHealth,
        state: "degraded",
        reason: "capture_empty",
      };
      return c.json(
        { error: transcriptIngestError(sessionName, emptyHealth), ingestHealth: emptyHealth },
        503,
      );
    }

    return c.json({ session: sessionName, lines, content, ingestHealth });
  });

  router.get("/:session/grep", async (c) => {
    const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore;
    const db = c.get("db" as never) as Database.Database;
    const rigRepo = c.get("rigRepo" as never) as RigRepository;
    const tmuxAdapter = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
    const sessionName = c.req.param("session");
    const pattern = c.req.query("pattern");

    if (!pattern) {
      return c.json({ error: "Missing required query parameter: pattern" }, 400);
    }

    // Pre-validate regex
    try {
      new RegExp(pattern);
    } catch (err) {
      return c.json(
        { error: `Invalid grep pattern: ${(err as Error).message}` },
        400,
      );
    }

    if (!transcriptStore?.enabled) {
      return c.json(
        { error: "Transcripts are disabled. Enable with: rig config set transcripts.enabled true" },
        404,
      );
    }

    const resolution = resolveSessionToRig(db, rigRepo, sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const ingest = await ensureTranscriptIngest(
      db, transcriptStore, tmuxAdapter, resolution, sessionName,
    );
    const ingestHealth = ingest.health;
    if (ingestHealth.state !== "live") {
      return c.json(
        { error: transcriptIngestError(sessionName, ingestHealth, ingest.started), ingestHealth },
        ingestHealth.state === "unavailable" ? 404 : 503,
      );
    }

    const matches = transcriptStore.grep(resolution.rigName, sessionName, pattern);
    if (matches === null) {
      return c.json({ error: transcriptIngestError(sessionName, ingestHealth), ingestHealth }, 503);
    }

    return c.json({ session: sessionName, pattern, matches, ingestHealth });
  });

  // GET /:session/full — return the full transcript content for a session.
  //
  // Per orch decision approved-option-a (escalation
  // qitem-20260502020833-68e4eca3): this route adopts the existing
  // tail/grep posture (open route, daemon-local trust boundary). No
  // session-scoped auth is enforced because no caller-identity primitive
  // exists in the daemon today. Route-level redaction (M1 contract § 4 /
  // openrig-v0 policy) is the protective primitive — credential-shaped
  // patterns are scrubbed from the wire payload BEFORE serialization.
  //
  // A future slice may layer a coherent transcript-read auth policy
  // across tail/grep/full; that work is out of scope for M2c-Daemon and
  // tracked as a Product Lab follow-up signal.
  //
  // Residual R6 (workspaces-lxf5, transcripts readable): workspaces-70be closed the file-route path to the transcripts folders
  // (domain/instance-credential-paths.ts). These transcript routes still serve a session's output, redacted, to any loopback
  // caller; that open read class is workspaces-uxth.
  router.get("/:session/full", async (c) => {
    const transcriptStore = c.get("transcriptStore" as never) as TranscriptStore;
    const db = c.get("db" as never) as Database.Database;
    const rigRepo = c.get("rigRepo" as never) as RigRepository;
    const tmuxAdapter = c.get("tmuxAdapter" as never) as TmuxAdapter | undefined;
    const sessionName = c.req.param("session");

    if (!transcriptStore?.enabled) {
      return c.json(
        { error: "Transcripts are disabled. Enable with: rig config set transcripts.enabled true" },
        404,
      );
    }

    const resolution = resolveSessionToRig(db, rigRepo, sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const ingest = await ensureTranscriptIngest(
      db, transcriptStore, tmuxAdapter, resolution, sessionName,
    );
    const ingestHealth = ingest.health;
    if (ingestHealth.state !== "live") {
      return c.json(
        { error: transcriptIngestError(sessionName, ingestHealth, ingest.started), ingestHealth },
        ingestHealth.state === "unavailable" ? 404 : 503,
      );
    }

    const raw = transcriptStore.readFull(resolution.rigName, sessionName);
    if (raw === null || raw === "") {
      const emptyHealth: RouteIngestHealth = { ...ingestHealth, state: "degraded", reason: "capture_empty" };
      return c.json({ error: transcriptIngestError(sessionName, emptyHealth), ingestHealth: emptyHealth }, 503);
    }

    // The wire payload is already redacted (Quality Lesson v9 + orch decision approved-option-a): every TranscriptStore
    // read redacts (workspaces-o9o.47), so this route, /tail and /grep share that one site. Never rely on the client.
    return c.json({ session: sessionName, content: raw, ingestHealth });
  });

  return router;
}
