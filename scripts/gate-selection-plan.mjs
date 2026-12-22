#!/usr/bin/env node
// Thin CLI adapter around scripts/gate-selector-core.mjs for gate-selection.json
// contract operations (write-full, validate, append-excluded, summarize).
// Kept separate from scripts/gate-selector.mjs so selector failures never compromise
// plan validation or fail-closed fallback (workspaces-w0jx7).
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendExcludedFlagsToCommand,
  makeFullSelectionPlan,
  resolveGateMode,
  summarizeSelectionPlan,
  validateSelectionPlan,
} from "./gate-selector-core.mjs";

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = {
    planPath: "",
    jsonOut: "",
    expectHead: "",
    base: "",
    reason: "",
    pkg: "",
    baseCmd: "",
    requestedFull: false,
    /** @type {string | undefined} */
    envReachOnly: undefined,
    sawFull: false,
    sawReachOnly: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--plan") opts.planPath = rest[++i] ?? "";
    else if (arg === "--json-out") opts.jsonOut = rest[++i] ?? "";
    else if (arg === "--expect-head") opts.expectHead = rest[++i] ?? "";
    else if (arg === "--base") opts.base = rest[++i] ?? "";
    else if (arg === "--reason") opts.reason = rest[++i] ?? "";
    else if (arg === "--pkg") opts.pkg = rest[++i] ?? "";
    else if (arg === "--base-cmd") opts.baseCmd = rest[++i] ?? "";
    else if (arg === "--requested-full") opts.requestedFull = true;
    else if (arg === "--env-reach-only") opts.envReachOnly = rest[++i] ?? "";
    else if (arg === "--saw-full") opts.sawFull = true;
    else if (arg === "--saw-reach-only") opts.sawReachOnly = true;
    else throw new Error(`gate-selection-plan: unknown argument: ${arg}`);
  }
  return { command, opts };
}

/**
 * @param {readonly string[]} argv
 * @returns {number} process exit code
 */
export function runPlanCli(argv) {
  const { command, opts } = parseArgs(argv);
  if (command === "resolve-mode") {
    const res = resolveGateMode({
      envReachOnly: opts.envReachOnly,
      sawFull: opts.sawFull,
      sawReachOnly: opts.sawReachOnly,
    });
    if (!res.ok) {
      process.stderr.write(`${res.error}\n`);
      return 2;
    }
    process.stdout.write(res.full ? "0\n" : "1\n");
    return 0;
  }
  if (command === "write-full") {
    if (!opts.jsonOut) throw new Error("gate-selection-plan: write-full requires --json-out");
    const plan = makeFullSelectionPlan({
      headRef: opts.expectHead || null,
      baseRef: opts.base || null,
      reason: opts.reason || "full suite",
    });
    mkdirSync(dirname(resolve(opts.jsonOut)), { recursive: true });
    writeFileSync(resolve(opts.jsonOut), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    return 0;
  }
  if (command === "validate") {
    if (!opts.planPath) throw new Error("gate-selection-plan: validate requires --plan");
    const plan = JSON.parse(readFileSync(resolve(opts.planPath), "utf8"));
    const res = validateSelectionPlan(plan, opts.expectHead);
    if (!res.ok) {
      process.stderr.write(`${res.error}\n`);
      return 1;
    }
    return 0;
  }
  if (command === "append-excluded") {
    if (!opts.planPath) throw new Error("gate-selection-plan: append-excluded requires --plan");
    const plan = JSON.parse(readFileSync(resolve(opts.planPath), "utf8"));
    const res = appendExcludedFlagsToCommand(opts.baseCmd, plan, opts.pkg, opts.expectHead);
    if (!res.ok) {
      process.stderr.write(`${res.error}\n`);
      return 1;
    }
    process.stdout.write(res.command);
    return 0;
  }
  if (command === "summarize") {
    if (opts.requestedFull) {
      process.stdout.write(`${summarizeSelectionPlan(null, { requestedFull: true }).gateModeLine}\n`);
      return 0;
    }
    const resolvedPath = opts.planPath ? resolve(opts.planPath) : "";
    if (!resolvedPath || !existsSync(resolvedPath)) {
      process.stdout.write(`${summarizeSelectionPlan(null, { missing: true }).gateModeLine}\n`);
      return 0;
    }
    let plan;
    try {
      plan = JSON.parse(readFileSync(resolvedPath, "utf8"));
    } catch {
      process.stdout.write(`${summarizeSelectionPlan(null, { unreadable: true }).gateModeLine}\n`);
      return 0;
    }
    process.stdout.write(`${summarizeSelectionPlan(plan, { expectedHead: opts.expectHead }).gateModeLine}\n`);
    return 0;
  }
  throw new Error(`gate-selection-plan: unknown command: ${String(command ?? "")}`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    process.exitCode = runPlanCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
