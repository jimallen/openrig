import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { TranscriptReadService } from "../domain/transcript-read-service.js";
import type { TranscriptSessions } from "../domain/transcript-sessions.js";

const waitForCapture = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export function transcriptRoutes(sessions?: TranscriptSessions): Hono {
  const router = createRouteApp();
  // workspaces-o9o.78 (Jim, 2026-11-17): a transcript is a seat's screen history. workspaces-06u5: it is reached only by a trusted peer (the
  // /api peer-trust gate); a proxy-marked request is outside.

  router.get("/:session/tail", async (c) => {
    const transcriptStore = c.get("transcriptStore");
    const tmuxAdapter = c.get("tmuxAdapter");
    const sessionName = c.req.param("session");
    const rawLines = parseInt(c.req.query("lines") ?? "50", 10);
    const lines = isNaN(rawLines) || rawLines < 1 ? 50 : rawLines;

    if (!transcriptStore?.enabled) {
      return c.json(
        { error: "Transcripts are disabled. Enable with: rig config set transcripts.enabled true" },
        404,
      );
    }

    if (!sessions) throw new Error("transcript session lookup unavailable");
    const resolution = sessions.resolve(sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const read = new TranscriptReadService(sessions, transcriptStore, tmuxAdapter, waitForCapture);
    const result = await read.tail(resolution, sessionName, lines);
    if (!result.ok) {
      return c.json({ error: result.error, ingestHealth: result.ingestHealth }, result.status);
    }
    return c.json({ session: sessionName, lines, content: result.value, ingestHealth: result.ingestHealth });
  });

  router.get("/:session/grep", async (c) => {
    const transcriptStore = c.get("transcriptStore");
    const tmuxAdapter = c.get("tmuxAdapter");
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

    if (!sessions) throw new Error("transcript session lookup unavailable");
    const resolution = sessions.resolve(sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const read = new TranscriptReadService(sessions, transcriptStore, tmuxAdapter, waitForCapture);
    const result = await read.grep(resolution, sessionName, pattern);
    if (!result.ok) {
      return c.json({ error: result.error, ingestHealth: result.ingestHealth }, result.status);
    }
    return c.json({ session: sessionName, pattern, matches: result.value, ingestHealth: result.ingestHealth });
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
    const transcriptStore = c.get("transcriptStore");
    const tmuxAdapter = c.get("tmuxAdapter");
    const sessionName = c.req.param("session");

    if (!transcriptStore?.enabled) {
      return c.json(
        { error: "Transcripts are disabled. Enable with: rig config set transcripts.enabled true" },
        404,
      );
    }

    if (!sessions) throw new Error("transcript session lookup unavailable");
    const resolution = sessions.resolve(sessionName);
    if ("error" in resolution) {
      return c.json({ error: resolution.error }, resolution.status as 404);
    }

    const read = new TranscriptReadService(sessions, transcriptStore, tmuxAdapter, waitForCapture);
    const result = await read.full(resolution, sessionName);
    if (!result.ok) {
      return c.json({ error: result.error, ingestHealth: result.ingestHealth }, result.status);
    }

    // The wire payload is already redacted (Quality Lesson v9 + orch decision approved-option-a): every TranscriptStore
    // read redacts (workspaces-o9o.47), so this route, /tail and /grep share that one site. Never rely on the client.
    return c.json({ session: sessionName, content: result.value, ingestHealth: result.ingestHealth });
  });

  return router;
}
