#!/usr/bin/env node

import { spawnSync } from "node:child_process";

const rig = process.env["OPENRIG_RIG_BIN"] || "rig";

/**
 * @param {string} name
 * @param {string[]} args
 * @param {string} next
 */
function probe(name, args, next) {
  const result = spawnSync(rig, args, { encoding: "utf8" });
  const stdout = result.stdout?.trim() || "";
  const stderr = result.stderr?.trim() || "";
  if (result.status === 0) {
    /** @type {unknown} */
    let value = stdout;
    try {
      value = JSON.parse(stdout);
    } catch {
      // Versions and older surfaces may intentionally return plain text.
    }
    return { name, ok: true, command: [rig, ...args], value };
  }
  return {
    name,
    ok: false,
    command: [rig, ...args],
    exitCode: result.status,
    error: stderr || stdout || result.error?.message || "command produced no diagnostic",
    next,
  };
}

const rigVersion = probe("rigVersion", ["--version"], `run ${rig} --version directly and verify the installed wrapper`);
const daemonStatus = probe("daemonStatus", ["daemon", "status"], `run ${rig} daemon status and inspect daemon state and logs`);
const nodes = probe("nodes", ["ps", "--nodes", "-A", "--json"], `run ${rig} ps --nodes -A --json and resolve control-plane reachability before mutation`);
const plugins = probe("plugins", ["plugin", "list", "--json"], `run ${rig} plugin list --json and derive the installed plugin roots before refresh`);
const report = {
  schema: "openrig-upgrade-inspection/v1",
  generatedAt: new Date().toISOString(),
  rigVersion,
  daemonStatus,
  nodes,
  plugins,
  ready: [rigVersion, daemonStatus, nodes, plugins].every((item) => item.ok),
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
