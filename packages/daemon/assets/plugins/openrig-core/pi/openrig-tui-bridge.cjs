"use strict";

// HarnessTax 3B-tui: managed OpenRig Pi extension for full interactive Pi TUI seats.
//
// Runs inside interactive `pi` (`pi --extension <this file>`) so operators get the
// full native Pi TUI while OpenRig keeps exact structured sidecar state (`runner-state.json`):
// - ready + launchId + sessionFile + sessionId (for checkReady, resume, Roadmap #41)
// - busy + aliveAt heartbeat (for sendReadiness / `rig send` gating without pane scraping)
// - modelErrorLoop tracking (for `rig ps` / `rig health`)
// - exited record on shutdown (for honest failure / exit detection)
//
// Intentionally omits `seatGate` so SessionTransport delivers text directly to Pi's
// interactive TUI pane (the same native surface used for Claude Code and Codex).
//
// Standalone CommonJS (Node built-ins only; zero @earendil-works/* imports).
// Never throws: a bridge fault must never disrupt interactive Pi usage.

const fs = require("node:fs");
const path = require("node:path");

const SIDECAR_TICK_MS = 60_000;
const ERROR_LOOP_THRESHOLD = 3;
const ERROR_LOOP_WINDOW_MS = 300_000;

function readExistingSidecar(sidecarPath) {
  try {
    if (!fs.existsSync(sidecarPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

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

function extractSessionInfo(ctx) {
  const sm = ctx && ctx.sessionManager;
  const sessionFile = sm && typeof sm.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  const sessionId = sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : undefined;
  return {
    sessionFile: typeof sessionFile === "string" && sessionFile.length > 0 ? sessionFile : undefined,
    sessionId: typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined,
  };
}

function classifyAssistantMessage(msg) {
  if (!msg || msg.role !== "assistant") return { kind: "ignore" };
  const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
  const errMsg = typeof msg.errorMessage === "string" ? msg.errorMessage.trim() : "";
  if (stopReason === "error" || errMsg.length > 0) {
    const isRefusal = /\b4\d\d\b|content.?filter|policy.?refus|invalid.?request|bad.?request/i.test(errMsg);
    return { kind: "error", message: (errMsg || "model error").split(/\r?\n/)[0].slice(0, 240), providerRejected: isRefusal };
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

module.exports = function openrigTuiBridge(pi) {
  const sidecarPath = process.env.OPENRIG_PI_SIDECAR_PATH;
  if (!sidecarPath || !pi || typeof pi.on !== "function") return;

  const launchId = process.env.OPENRIG_PI_LAUNCH_ID || undefined;
  const prior = readExistingSidecar(sidecarPath);
  const lastEntryId = prior && typeof prior.lastEntryId === "string" ? prior.lastEntryId : undefined;

  const state = {
    ready: false,
    ...(launchId ? { launchId } : {}),
    ...(lastEntryId ? { lastEntryId } : {}),
    busy: false,
    updatedAt: new Date().toISOString(),
    aliveAt: new Date().toISOString(),
  };

  let errorTimestamps = [];
  let errorTotal = 0;
  let errorSince = null;
  let turnHadError = false;
  let shutdownRecorded = false;

  const flush = () => {
    const now = new Date().toISOString();
    state.updatedAt = now;
    if (!state.exited) state.aliveAt = now;
    writeSidecarAtomic(sidecarPath, state);
  };

  const syncSession = (ctx) => {
    const info = extractSessionInfo(ctx);
    if (info.sessionFile) state.sessionFile = info.sessionFile;
    if (info.sessionId) state.sessionId = info.sessionId;
    state.ready = true;
    delete state.exited;
    flush();
  };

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

  pi.on("session_start", async (_event, ctx) => {
    try { syncSession(ctx); } catch { /* ignore */ }
  });
  pi.on("session_switch", async (_event, ctx) => {
    try { syncSession(ctx); } catch { /* ignore */ }
  });
  pi.on("session_fork", async (_event, ctx) => {
    try { syncSession(ctx); } catch { /* ignore */ }
  });
  pi.on("agent_start", async (_event, ctx) => {
    try {
      turnHadError = false;
      const info = extractSessionInfo(ctx);
      if (info.sessionFile) state.sessionFile = info.sessionFile;
      if (info.sessionId) state.sessionId = info.sessionId;
      state.ready = true;
      state.busy = true;
      flush();
    } catch { /* ignore */ }
  });
  pi.on("message_end", async (event) => {
    try {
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
  pi.on("agent_end", async (_event, ctx) => {
    try {
      const info = extractSessionInfo(ctx);
      if (info.sessionFile) state.sessionFile = info.sessionFile;
      if (info.sessionId) state.sessionId = info.sessionId;
      state.busy = false;
      if (turnHadError && state.modelErrorLoop && !state.modelErrorLoop.gaveUpAt) {
        state.modelErrorLoop = { ...state.modelErrorLoop, gaveUpAt: new Date().toISOString() };
      }
      flush();
    } catch { /* ignore */ }
  });
  pi.on("session_shutdown", async () => {
    try { recordShutdown(0); } catch { /* ignore */ }
  });

  process.on("exit", (code) => {
    recordShutdown(code);
  });
};
