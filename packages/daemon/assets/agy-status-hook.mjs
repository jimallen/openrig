#!/usr/bin/env node

// OpenRig Antigravity (agy) lifecycle hook — writes atomic, symlink-confined per-seat status.json
// (outside the agent's `--add-dir` workspace) for SessionStart, PreInvocation, PostInvocation, and Stop.
// launchId and sessionName are taken strictly from CLI argv, never from stdin payload.
// Always prints `{}` to stdout and exits 0 so hook errors never block agy.

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

/**
 * @param {...unknown} values
 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

function loadActivityRelay() {
  try {
    return require("./plugins/openrig-core/hooks/scripts/activity-relay.cjs");
  } catch {
    return null;
  }
}

/**
 * @param {string} event
 * @param {string | null} terminationReason
 * @param {string} sessionName
 * @param {NodeJS.ProcessEnv} env
 * @param {number} nowMs
 */
function buildAgyActivityPayload(event, terminationReason, sessionName, env, nowMs) {
  let hookEvent = null;
  let subtype = null;
  if (event === "PreInvocation" || event === "PostInvocation") {
    hookEvent = "active";
    subtype = event;
  } else if (event === "Stop") {
    hookEvent = "Stop";
    subtype = terminationReason || null;
  } else if (event === "SessionStart") {
    hookEvent = "SessionStart";
  }
  if (!hookEvent) return null;
  // H3: sessionName comes from CLI argv (or daemon-seeded env fallback), never from stdin payload.
  const resolvedSessionName = firstString(sessionName, env["OPENRIG_SESSION_NAME"], env["RIGGED_SESSION_NAME"]);
  const nodeId = firstString(env["OPENRIG_NODE_ID"], env["RIGGED_NODE_ID"]);
  if (!resolvedSessionName && !nodeId) return null;
  return {
    runtime: "agy",
    sessionName: resolvedSessionName,
    nodeId,
    generation: firstString(env["OPENRIG_OCCUPANT_GENERATION"], env["RIGGED_OCCUPANT_GENERATION"]),
    hookEvent,
    subtype,
    occurredAt: new Date(nowMs).toISOString(),
  };
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const out = { statusPath: "", stateRoot: "", launchId: "", sessionName: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--status" && i + 1 < argv.length) {
      out.statusPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--state-root" && i + 1 < argv.length) {
      out.stateRoot = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--launch-id" && i + 1 < argv.length) {
      out.launchId = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--session" && i + 1 < argv.length) {
      out.sessionName = argv[i + 1] ?? "";
      i += 1;
    }
  }
  return out;
}

/**
 * @param {{ [key: string]: unknown } | null | undefined} obj
 * @param {string} key
 */
function stringField(obj, key) {
  return obj && typeof obj[key] === "string" ? obj[key] : undefined;
}

/**
 * @param {string} targetPath
 */
function lstatKind(targetPath) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "directory";
  return st.isFile() ? "file" : "other";
}

/**
 * @param {string} root
 * @param {string} targetDir
 */
function ensureConfinedDir(root, targetDir) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(targetDir);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refused: ${targetDir} escapes state root ${root}`);
  }
  const rootKind = lstatKind(resolvedRoot);
  if (rootKind === null) {
    fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  } else if (rootKind !== "directory") {
    throw new Error(`Refused: state root ${resolvedRoot} is ${rootKind}, not a real directory`);
  }
  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = resolvedRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const kind = lstatKind(current);
    if (kind === null) {
      fs.mkdirSync(current, { mode: 0o700 });
    } else if (kind !== "directory") {
      throw new Error(`Refused: ancestor ${current} is ${kind}, not a real directory`);
    }
  }
}

/**
 * @param {string} statusPath
 */
function readExisting(statusPath) {
  try {
    if (lstatKind(statusPath) !== "file") return {};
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

/**
 * @param {string} statusPath
 * @param {string} stateRoot
 * @param {string} content
 */
function writeAtomicConfined(statusPath, stateRoot, content) {
  const dir = path.dirname(statusPath);
  if (stateRoot) {
    ensureConfinedDir(stateRoot, dir);
  } else {
    const dirKind = lstatKind(dir);
    if (dirKind === null) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else if (dirKind !== "directory") {
      throw new Error(`Refused: status directory ${dir} is ${dirKind}`);
    }
  }
  const targetKind = lstatKind(statusPath);
  if (targetKind !== null && targetKind !== "file") {
    throw new Error(`Refused: status path ${statusPath} is ${targetKind}`);
  }
  const tmpPath = path.join(dir, `.${path.basename(statusPath)}.openrig-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = fs.openSync(tmpPath, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, content, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, statusPath);
    created = false;
  } finally {
    if (created) {
      try { fs.unlinkSync(tmpPath); } catch { /* best-effort cleanup */ }
    }
  }
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const statusPath = args.statusPath || process.env["OPENRIG_AGY_STATUS_PATH"] || "";
    const input = readStdin();

    /** @type {{ fullyIdle?: unknown }} */
    let payload = {};
    if (input.trim().length > 0) {
      try {
        const parsed = JSON.parse(input);
        if (parsed && typeof parsed === "object") payload = parsed;
      } catch {
        payload = {};
      }
    }

    if (statusPath && args.launchId && args.sessionName) {
      const event = stringField(payload, "hookEventName") || "unknown";
      const terminationReason = stringField(payload, "terminationReason") || null;
      const nowMs = Date.now();

      try {
        const prev = readExisting(statusPath);
        const sameLaunch = prev.launchId === args.launchId && prev.sessionName === args.sessionName;
        const conversationId = stringField(payload, "conversationId") || (sameLaunch ? stringField(prev, "conversationId") : undefined) || null;
        const transcriptPath = stringField(payload, "transcriptPath") || (sameLaunch ? stringField(prev, "transcriptPath") : undefined) || null;
        const modelName = stringField(payload, "modelName") || (sameLaunch ? stringField(prev, "modelName") : undefined) || null;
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

        const record = {
          version: 1,
          sessionName: args.sessionName,
          launchId: args.launchId,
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

        writeAtomicConfined(statusPath, args.stateRoot, JSON.stringify(record));
      } catch {
        // Fail open: never block agy execution on hook I/O failure.
      }

      // workspaces-lhmu: reuse activity-relay.cjs for URL resolution, own-host check, redirect refusal, and 1.5s timeout.
      try {
        const activityPayload = buildAgyActivityPayload(event, terminationReason, args.sessionName, process.env, nowMs);
        const relay = activityPayload ? loadActivityRelay() : null;
        if (activityPayload && relay && typeof relay.postHookPayload === "function") {
          await relay.postHookPayload(activityPayload, process.env);
        }
      } catch {
        // Fail open: never block agy execution on daemon activity POST failure.
      }
    }
  } catch {
    // Fail open: never block agy execution on unexpected hook failure.
  } finally {
    process.stdout.write("{}\n");
  }
}

main().catch(() => {});
