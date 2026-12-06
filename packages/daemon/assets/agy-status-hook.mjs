#!/usr/bin/env node

// OpenRig Antigravity (agy) lifecycle hook — writes atomic per-seat status.json
// for SessionStart, PreInvocation, PostInvocation, and Stop events.
// Always prints `{}` to stdout and exits 0 so hook errors never block agy.

import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = { statusPath: "", launchId: "", sessionName: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--status" && i + 1 < argv.length) {
      out.statusPath = argv[i + 1];
      i += 1;
    } else if (arg === "--launch-id" && i + 1 < argv.length) {
      out.launchId = argv[i + 1];
      i += 1;
    } else if (arg === "--session" && i + 1 < argv.length) {
      out.sessionName = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

function stringField(obj, key) {
  return obj && typeof obj[key] === "string" ? obj[key] : undefined;
}

function readExisting(statusPath) {
  try {
    const raw = fs.readFileSync(statusPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readStdin() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const statusPath = args.statusPath || process.env.OPENRIG_AGY_STATUS_PATH || "";
  const input = readStdin();

  let payload = {};
  if (input.trim().length > 0) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object") payload = parsed;
    } catch {
      payload = {};
    }
  }

  if (statusPath) {
    try {
      const prev = readExisting(statusPath);
      const event = stringField(payload, "hookEventName") || "unknown";
      const conversationId = stringField(payload, "conversationId") || stringField(prev, "conversationId") || null;
      const transcriptPath = stringField(payload, "transcriptPath") || stringField(prev, "transcriptPath") || null;
      const modelName = stringField(payload, "modelName") || stringField(prev, "modelName") || null;
      const terminationReason = stringField(payload, "terminationReason") || null;
      const errorText = stringField(payload, "error") || "";
      const fullyIdle = typeof payload.fullyIdle === "boolean" ? payload.fullyIdle : undefined;

      let state = "busy";
      let busy = true;
      if (event === "Stop") {
        const errored = errorText.length > 0 || terminationReason === "ERROR";
        state = errored ? "error" : "idle";
        busy = false;
      } else if (event === "SessionStart" || event === "PreInvocation" || event === "PostInvocation") {
        state = "busy";
        busy = true;
      }

      const nowMs = Date.now();
      const record = {
        version: 1,
        sessionName: args.sessionName || stringField(prev, "sessionName") || "",
        launchId: args.launchId || stringField(prev, "launchId") || "",
        ready: true,
        event,
        state,
        busy,
        conversationId,
        transcriptPath,
        modelName,
        ...(terminationReason ? { terminationReason } : {}),
        ...(fullyIdle !== undefined ? { fullyIdle } : {}),
        ...(errorText ? { error: errorText.slice(0, 500) } : {}),
        updatedAt: new Date(nowMs).toISOString(),
        statusUpdatedAt: nowMs,
      };

      fs.mkdirSync(path.dirname(statusPath), { recursive: true, mode: 0o700 });
      const tmpPath = `${statusPath}.tmp.${process.pid}.${nowMs}`;
      fs.writeFileSync(tmpPath, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, statusPath);
    } catch {
      // Fail open: never block agy execution on hook I/O failure.
    }
  }

  process.stdout.write("{}\n");
}

main();
