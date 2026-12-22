#!/usr/bin/env node
"use strict";

// OpenRig question-wait hook (OF-278). Claude Code runs it as a PermissionRequest hook for the AskUserQuestion dialog, WHILE the
// dialog is open (measured on 2.1.319: the human's answer wins, and a hook that fails or is killed leaves the dialog open).
//
// It asks the daemon, in a long-poll, whether the question should take its "(Recommended)" answer. The daemon owns the wait and the log;
// this script only enacts. It prints a decision only when the daemon sends an answer. Anything else (the daemon down, a refusal, a
// question with no safe answer, an answer from the human) prints nothing and leaves the dialog to the human. It never guesses.

/**
 * What this hook uses of activity-relay.cjs.
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} Transport
 * @typedef {object} RelayExports
 * @property {(env: NodeJS.ProcessEnv, event: unknown, script: string, self: string) => boolean} defersToManagedCopy
 * @property {(payload: unknown) => unknown} hookEventOf
 * @property {(text: string) => HookPayload} parseJson
 * @property {(fetchImpl: typeof fetch, protection?: unknown) => Promise<Transport | null>} [protectedFetch]
 * @property {(env: NodeJS.ProcessEnv) => { baseUrl?: string | null }} resolveEndpoint
 */
/** @typedef {{ tool_name?: unknown, tool_input?: unknown }} HookPayload */
/** @typedef {NonNullable<ReturnType<typeof buildRequest>>} QuestionRequest */
/**
 * Injected for the tests.
 * @typedef {{ fetch?: typeof fetch, sleep?: (ms: number) => Promise<unknown>, now?: () => number, requestId?: string, protection?: unknown }} RunDeps
 */

// TypeScript leaves module.require out of the type of module in JavaScript, so its calls are narrowed.
/** @param {string} spec */
const loadLocal = (spec) => (typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:module").createRequire(__filename)(spec) : "require" in module && typeof module.require === "function" ? module.require(spec) : undefined);
if (!("require" in module) || typeof module.require !== "function") throw new Error("module.require is not available");
/** @type {typeof import("node:crypto")} */
const crypto = module.require("node:crypto");
/** @type {RelayExports} */
const { defersToManagedCopy, hookEventOf, parseJson, protectedFetch, resolveEndpoint } = loadLocal("./activity-relay.cjs");

// Same number as QUESTION_HOOK_TIMEOUT_SECONDS (domain/seat-question-policy.ts) and this hook's `timeout` in hooks/claude.json (pinned by test).
const HOOK_TIMEOUT_SECONDS = 1500;
const RETRY_MS = 5000;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === "object";
}

/** @param {unknown[]} values */
function firstString(...values) {
  for (const value of values) if (typeof value === "string" && value.trim().length > 0) return value.trim();
  return null;
}

/**
 * @param {HookPayload} providerPayload
 * @param {NodeJS.ProcessEnv} env
 * @param {string} requestId
 * @param {number} askedAtMs
 */
function buildRequest(providerPayload, env, requestId, askedAtMs) {
  if (providerPayload.tool_name !== "AskUserQuestion") return null;
  const sessionName = firstString(env["OPENRIG_SESSION_NAME"], env["RIGGED_SESSION_NAME"]);
  const nodeId = firstString(env["OPENRIG_NODE_ID"], env["RIGGED_NODE_ID"]);
  if (!sessionName && !nodeId) return null;
  return {
    requestId, askedAtMs, sessionName, nodeId,
    generation: firstString(env["OPENRIG_OCCUPANT_GENERATION"], env["RIGGED_OCCUPANT_GENERATION"]),
    toolInput: providerPayload.tool_input,
  };
}

/** @param {object} updatedInput */
function decisionOutput(updatedInput) {
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput } } };
}

/**
 * @param {QuestionRequest} request
 * @param {NodeJS.ProcessEnv} env
 * @param {typeof fetch} fetchImpl
 * @param {unknown} [protection]
 * @returns {Promise<unknown>} the daemon's reply, or null when there is none
 */
async function ask(request, env, fetchImpl, protection) {
  const { baseUrl } = resolveEndpoint(env);
  if (!baseUrl || typeof protectedFetch !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const transport = await protectedFetch(fetchImpl, protection);
    if (!transport) return null;
    const res = await transport(new URL("/api/activity/question-wait", baseUrl).toString(), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(request), signal: controller.signal,
    });
    // A request the daemon refused as malformed or unauthorised will be refused again: stop, leaving the dialog to the human. Anything else (a
    // restart, a 5xx, the daemon's cap of 429) is asked again.
    if (res.status === 400 || res.status === 401) return { ok: true, action: "none" };
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the long-poll; resolves the decision to print, or null for "print nothing". `sleep` and `now` are injected for the tests.
 * @param {HookPayload} providerPayload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {RunDeps} [deps]
 */
async function run(providerPayload, env = process.env, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const sleep = deps.sleep || ((/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now || (() => Date.now());
  const startedAt = now();
  const request = buildRequest(providerPayload, env, deps.requestId || crypto.randomUUID(), startedAt);
  if (!request) return null;
  while (now() - startedAt < HOOK_TIMEOUT_SECONDS * 1000) {
    const reply = await ask(request, env, fetchImpl, deps.protection);
    if (isRecord(reply) && reply["ok"] === true) {
      if (reply["action"] === "answer" && reply["updatedInput"] && typeof reply["updatedInput"] === "object") return decisionOutput(reply["updatedInput"]);
      if (reply["action"] === "none") return null;
      continue;  // "wait": ask again at once, under the same request id
    }
    await sleep(RETRY_MS);  // the daemon did not answer: it may be restarting. Same request id, so it answers nothing twice.
  }
  return null;
}

async function main() {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  const providerPayload = parseJson(data);
  // workspaces-o9o.33: the plugin's copy steps aside where the managed copy runs, or one question is held twice under two request ids.
  if (defersToManagedCopy(process.env, hookEventOf(providerPayload), "question-wait.cjs", __filename)) return;
  const decision = await run(providerPayload);
  if (decision) process.stdout.write(JSON.stringify(decision) + "\n");
}

if (require.main === module) main().catch(() => {});

module.exports = { buildRequest, decisionOutput, run, HOOK_TIMEOUT_SECONDS };
