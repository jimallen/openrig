// HarnessTax U7b: managed OpenRig Pi extension for full interactive Pi TUI seats.
//
// Runs inside interactive `pi` (`pi --extension <this file>`, spawned by `pi-tui-runner.js`)
// so operators get the full native Pi TUI while OpenRig keeps exact structured sidecar state
// (`runner-state.json`) AND full S2 seat-gate parity (`seat-gate.log`, `seatGate: 1`):
// - ready + launchId + sessionFile + sessionId + seatGate (checkReady, resume, Roadmap #41)
// - busy + aliveAt heartbeat (sendReadiness / `rig send` gating without pane scraping)
// - seat-gate admission on `input` (duplicate suppression + fsync intent before model runs)
//   and settlement (`seen` on user `message_start` / `message_end`)
// - modelErrorLoop tracking (`rig ps` / `rig health`)
// - exited record on shutdown (honest failure / exit detection)
//
// Standalone ESM (Node built-ins only; zero @earendil-works/* imports).
// Never throws: a bridge fault must never disrupt interactive Pi usage.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SIDECAR_TICK_MS = 60_000;
const ERROR_LOOP_THRESHOLD = 3;
const ERROR_LOOP_WINDOW_MS = 300_000;
const SEAT_GATE_VERSION = 1;
const MARKER_LINE = /^\[openrig-msg ([A-Za-z0-9._:-]+):([a-f0-9]{16,64})\]$/;

/**
 * The sidecar and marker shapes are the daemon's own, so a field it does not read as written here fails the type check.
 * @typedef {import("../../../../src/adapters/pi-runner-protocol.js").PiRunnerState} PiRunnerState
 * @typedef {import("../../../../src/domain/seat-gate-marker.js").SeatMarker} SeatMarker
 */

/**
 * The parts of the Pi API this extension reads. Pi is not a dependency here, so every field is checked before use.
 * @typedef {{ type?: unknown, text?: unknown } | null | undefined} PiContentPart
 * @typedef {{ role?: unknown, content?: unknown, stopReason?: unknown, errorMessage?: unknown } | null | undefined} PiMessage
 * @typedef {{ text?: unknown, message?: PiMessage, toolName?: unknown, toolCallId?: unknown, isError?: unknown } | null | undefined} PiEvent
 * @typedef {{ sessionManager?: { getSessionFile?: () => unknown, getSessionId?: () => unknown } | null } | null | undefined} PiContext
 * @typedef {{ on?: (event: string, handler: (event: PiEvent, ctx: PiContext) => unknown) => void } | null | undefined} PiApi
 * @typedef {{ kind: "ignore" | "incomplete" | "clean" } | { kind: "error", message: string, providerRejected: boolean }} MessageVerdict
 */

/** @param {SeatMarker} marker */
function seatMarkerKey(marker) {
  return `${marker.id}:${marker.nonce}`;
}

/** @param {string} text */
function gateTextSha(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * @param {string} block
 * @returns {{ text: string, markers: SeatMarker[] }}
 */
function splitMarkedBlock(block) {
  const lines = String(block).split("\n");
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? "").trim() === "") end -= 1;
  /** @type {SeatMarker[]} */
  const markers = [];
  let start = end;
  while (start > 0) {
    const match = MARKER_LINE.exec((lines[start - 1] ?? "").replace(/\r$/, ""));
    if (!match) break;
    const [, id, nonce] = match;
    if (id === undefined || nonce === undefined) break;
    markers.unshift({ id, nonce });
    start -= 1;
  }
  if (markers.length === 0) return { text: String(block), markers };
  while (start > 0 && (lines[start - 1] ?? "").trim() === "") start -= 1;
  return { text: lines.slice(0, start).join("\n"), markers };
}

/** @param {string} logPath */
function replayGateLog(logPath) {
  /** @type {Map<string, "intent" | "seen">} */
  const states = new Map();
  if (!fs.existsSync(logPath)) return states;
  const text = fs.readFileSync(logPath, "utf8");
  for (const line of text.split("\n")) {
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== "object" || !Array.isArray(rec.markers)) continue;
    for (const m of rec.markers) {
      if (!m || typeof m.id !== "string" || typeof m.nonce !== "string") continue;
      const key = seatMarkerKey(m);
      if (rec.op === "intent") states.set(key, "intent");
      else if (rec.op === "seen") states.set(key, "seen");
      else if (rec.op === "cleared") states.delete(key);
    }
  }
  return states;
}

/**
 * @param {string} logPath
 * @param {Record<string, unknown>} record
 */
function appendActivityLine(logPath, record) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, "a", 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* best-effort activity log — never disrupts interactive Pi */
  }
}

/**
 * @param {string} logPath
 * @param {Record<string, unknown>} record
 */
function appendGateRecord(logPath, record) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const fd = fs.openSync(logPath, "a", 0o600);
    try {
      fs.writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}

/** @param {PiMessage} msg */
function userMessageText(msg) {
  if (!msg || msg.role !== "user") return null;
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return null;
  /** @type {PiContentPart[]} */
  const content = msg.content;
  const parts = [];
  for (const part of content) {
    if (part && part.type === "text" && typeof part.text === "string") parts.push(part.text);
  }
  return parts.length > 0 ? parts.join("") : null;
}

/**
 * @param {string} sidecarPath
 * @returns {{ lastEntryId?: unknown } | null}
 */
function readExistingSidecar(sidecarPath) {
  try {
    if (!fs.existsSync(sidecarPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} sidecarPath
 * @param {PiRunnerState} state
 */
function writeSidecarAtomic(sidecarPath, state) {
  try {
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    const tmp = `${sidecarPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
    fs.renameSync(tmp, sidecarPath);
  } catch {
    /* best-effort sidecar write */
  }
}

/** @param {PiContext} ctx */
function extractSessionInfo(ctx) {
  const sm = ctx && ctx.sessionManager;
  const sessionFile = sm && typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  const sessionId = sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : undefined;
  return {
    sessionFile: typeof sessionFile === "string" && sessionFile.length > 0 ? sessionFile : undefined,
    sessionId: typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined,
  };
}

/**
 * @param {PiMessage} msg
 * @returns {MessageVerdict}
 */
function classifyAssistantMessage(msg) {
  if (!msg || msg.role !== "assistant") return { kind: "ignore" };
  const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
  const errMsg = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
  if (stopReason === "error" || errMsg.length > 0) {
    const isRefusal = /\b4\d\d\b|content.?filter|policy.?refus|invalid.?request|bad.?request/i.test(errMsg);
    return { kind: "error", message: ((errMsg || "model error").split(/\r?\n/)[0] ?? "").slice(0, 240), providerRejected: isRefusal };
  }
  const content = Array.isArray(msg.content) ? msg.content : [];
  if (stopReason === "stop" && content.length === 0) {
    return { kind: "incomplete" };
  }
  if (stopReason === "stop" || stopReason === "toolUse" || stopReason === "length" || stopReason === "deferred") {
    return { kind: "clean" };
  }
  return { kind: "ignore" };
}

/** @param {PiApi} pi */
export default function openrigTuiBridge(pi) {
  const sidecarPath = process.env["OPENRIG_PI_SIDECAR_PATH"];
  if (!sidecarPath || !pi || typeof pi.on !== "function") return;

  const launchId = process.env["OPENRIG_PI_LAUNCH_ID"] || undefined;
  const seatRoot = process.env["OPENRIG_PI_SEAT_ROOT"] || path.dirname(sidecarPath);
  const gateLogPath = path.join(seatRoot, "seat-gate.log");
  const activityLogPath = path.join(seatRoot, "tui-activity.jsonl");
  const prior = readExistingSidecar(sidecarPath);
  const lastEntryId = prior && typeof prior.lastEntryId === "string" ? prior.lastEntryId : undefined;

  /** @type {PiRunnerState} */
  const state = {
    ready: false,
    ...(launchId ? { launchId } : {}),
    ...(lastEntryId ? { lastEntryId } : {}),
    busy: false,
    seatGate: SEAT_GATE_VERSION,
    updatedAt: new Date().toISOString(),
    aliveAt: new Date().toISOString(),
  };

  /** Pending in-flight intents keyed by textSha so user message_start/message_end settles them `seen`.
   * @type {{ markers: SeatMarker[], textSha: string }[]} */
  const inFlightIntents = [];
  /** @type {number[]} */
  let errorTimestamps = [];
  let errorTotal = 0;
  /** @type {string | null} */
  let errorSince = null;
  let turnHadError = false;
  let shutdownRecorded = false;

  const flush = () => {
    const now = new Date().toISOString();
    state.updatedAt = now;
    state.seatGate = SEAT_GATE_VERSION;
    if (!state.exited) state.aliveAt = now;
    writeSidecarAtomic(sidecarPath, state);
  };

  /**
   * @param {string} hookEvent
   * @param {string} subtype
   * @param {string} [toolCallId]
   */
  const emitActivity = (hookEvent, subtype, toolCallId) => {
    appendActivityLine(activityLogPath, {
      ...(launchId ? { launchId } : {}),
      hookEvent,
      subtype: subtype ?? null,
      ...(typeof toolCallId === "string" && toolCallId.length > 0 ? { toolCallId } : {}),
      occurredAt: new Date().toISOString(),
    });
  };

  /** @param {PiContext} ctx */
  const syncSession = (ctx) => {
    const info = extractSessionInfo(ctx);
    if (info.sessionFile) state.sessionFile = info.sessionFile;
    if (info.sessionId) state.sessionId = info.sessionId;
    state.ready = true;
    delete state.exited;
    flush();
  };

  /**
   * @param {PiMessage} msg
   * @param {string} via
   */
  const settleUserMessage = (msg, via) => {
    const body = userMessageText(msg);
    if (body === null || inFlightIntents.length === 0) return;
    const sha = gateTextSha(body);
    const idx = inFlightIntents.findIndex((item) => item.textSha === sha);
    if (idx === -1) return;
    const [matched] = inFlightIntents.splice(idx, 1);
    if (!matched) return;
    appendGateRecord(gateLogPath, {
      op: "seen",
      markers: matched.markers,
      via,
      at: new Date().toISOString(),
    });
  };

  /** @param {unknown} code */
  const recordShutdown = (code) => {
    if (shutdownRecorded) return;
    shutdownRecorded = true;
    clearInterval(heartbeat);
    state.ready = false;
    state.busy = false;
    state.exited = { code: typeof code === "number" ? code : 0, at: new Date().toISOString() };
    flush();
  };

  const heartbeat = setInterval(() => {
    if (state.ready && !state.exited) flush();
  }, SIDECAR_TICK_MS);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  pi.on("session_start", (_event, ctx) => {
    try {
      syncSession(ctx);
      emitActivity("SessionStart", "session_start");
    } catch { /* ignore */ }
  });
  pi.on("session_switch", (_event, ctx) => {
    try { syncSession(ctx); } catch { /* ignore */ }
  });
  pi.on("session_fork", (_event, ctx) => {
    try { syncSession(ctx); } catch { /* ignore */ }
  });

  // S2 Seat Gate admission: deduplicate marked `rig send` deliveries and fsync intent before model execution.
  pi.on("input", (event, ctx) => {
    try {
      const rawText = event && typeof event.text === "string" ? event.text : null;
      if (rawText === null) return undefined;
      const { text, markers } = splitMarkedBlock(rawText);
      if (markers.length === 0) return undefined;

      const states = replayGateLog(gateLogPath);
      const alreadySeenOrInFlight = markers.some((m) => {
        const s = states.get(seatMarkerKey(m));
        return s === "intent" || s === "seen";
      });
      if (alreadySeenOrInFlight) {
        return { action: "handled" };
      }

      const info = extractSessionInfo(ctx);
      const sessionFile = info.sessionFile || state.sessionFile || null;
      let sessionOffset = 0;
      if (sessionFile) {
        try { sessionOffset = fs.statSync(sessionFile).size; } catch { sessionOffset = 0; }
      }
      const textSha = gateTextSha(text);
      const recorded = appendGateRecord(gateLogPath, {
        op: "intent",
        at: new Date().toISOString(),
        markers,
        textSha,
        sessionFile,
        sessionOffset,
      });
      if (!recorded) return { action: "handled" };
      inFlightIntents.push({ markers, textSha });
      return { action: "transform", text };
    } catch {
      // Fail closed on gate fault: never admit a potentially marked delivery without a recorded gate decision.
      return { action: "handled" };
    }
  });

  pi.on("message_start", (event) => {
    try {
      if (event && event.message && event.message.role === "user") {
        settleUserMessage(event.message, "tui_message_start");
      }
    } catch { /* ignore */ }
  });

  pi.on("agent_start", (_event, ctx) => {
    try {
      turnHadError = false;
      const info = extractSessionInfo(ctx);
      if (info.sessionFile) state.sessionFile = info.sessionFile;
      if (info.sessionId) state.sessionId = info.sessionId;
      state.ready = true;
      state.busy = true;
      flush();
      emitActivity("active", "agent_start");
    } catch { /* ignore */ }
  });
  pi.on("tool_execution_start", (event) => {
    try {
      const toolName = event && typeof event.toolName === "string" && event.toolName.length > 0 ? event.toolName : "tool";
      const toolCallId = event && typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
      emitActivity("PreToolUse", toolName, toolCallId);
    } catch { /* ignore */ }
  });
  pi.on("tool_execution_end", (event) => {
    try {
      const toolName = event && typeof event.toolName === "string" && event.toolName.length > 0 ? event.toolName : "tool";
      const toolCallId = event && typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
      emitActivity(event && event.isError === true ? "PostToolUseFailure" : "PostToolUse", toolName, toolCallId);
    } catch { /* ignore */ }
  });
  pi.on("message_end", (event) => {
    try {
      if (event && event.message && event.message.role === "user") {
        settleUserMessage(event.message, "tui_message_end");
        return;
      }
      const verdict = classifyAssistantMessage(event && event.message);
      if (verdict.kind === "error") {
        turnHadError = true;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        errorTimestamps = errorTimestamps.filter((ts) => nowMs - ts <= ERROR_LOOP_WINDOW_MS);
        errorTimestamps.push(nowMs);
        errorTotal += 1;
        if (!errorSince) errorSince = nowIso;
        if (verdict.providerRejected || errorTimestamps.length >= ERROR_LOOP_THRESHOLD) {
          state.modelErrorLoop = {
            count: errorTimestamps.length,
            total: errorTotal,
            since: errorSince,
            lastAt: nowIso,
            lastError: verdict.message,
            ...(verdict.providerRejected ? { gaveUpAt: nowIso, reason: "provider-rejected" } : {}),
          };
          flush();
        }
      } else if (verdict.kind === "clean") {
        errorTimestamps = [];
        errorTotal = 0;
        errorSince = null;
        if (state.modelErrorLoop) {
          delete state.modelErrorLoop;
          flush();
        }
      }
    } catch { /* ignore */ }
  });
  pi.on("agent_end", (_event, ctx) => {
    try {
      const info = extractSessionInfo(ctx);
      if (info.sessionFile) state.sessionFile = info.sessionFile;
      if (info.sessionId) state.sessionId = info.sessionId;
      state.busy = false;
      if (turnHadError && state.modelErrorLoop && !state.modelErrorLoop.gaveUpAt) {
        state.modelErrorLoop = { ...state.modelErrorLoop, gaveUpAt: new Date().toISOString() };
      }
      flush();
      emitActivity("Stop", "agent_end");
    } catch { /* ignore */ }
  });
  pi.on("session_shutdown", () => {
    try { recordShutdown(0); } catch { /* ignore */ }
  });

  process.on("exit", (code) => {
    recordShutdown(code);
  });
}
