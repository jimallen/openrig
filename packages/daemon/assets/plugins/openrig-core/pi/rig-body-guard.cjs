"use strict";

// OF-249: the Pi half of the rig-body guard. Pi loads this file as an extension (`pi --extension <this file>`,
// added by the pi-runner for every seat) and calls it on every tool call BEFORE the tool runs. A bash command
// whose text would let the shell run a command substitution inside a `rig send` / `rig queue ... --body` is
// refused with a reason the model reads as the tool result; the shell never sees the command.
// The parser and the rules are in ../hooks/scripts/rig-body-guard.cjs, shared with the Claude PreToolUse hook.
//
// Never throws: a Pi `tool_call` handler that throws blocks the tool (Pi's fail-safe), which would stop every
// bash call of the seat on a guard bug. check() has its own fail-closed fallback for the commands that matter.

// TypeScript leaves module.require out of the type of module in JavaScript, so its call is narrowed.
/** @param {string} spec */
const loadLocal = (spec) => (typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:module").createRequire(__filename)(spec) : "require" in module && typeof module.require === "function" ? module.require(spec) : undefined);
/** @type {typeof import("../hooks/scripts/rig-body-guard.cjs")} */
const { check, checkCodeModeExec } = loadLocal("../hooks/scripts/rig-body-guard.cjs");

/**
 * The part of a Pi tool call this extension reads, and of the Pi API it uses.
 * @typedef {{ toolName?: string, input?: { command?: unknown, code?: unknown } } | undefined} PiToolCall
 * @typedef {{ block: true, reason: string } | undefined} PiToolCallAnswer
 * @typedef {{ on: (event: "tool_call", handler: (event: PiToolCall) => Promise<PiToolCallAnswer>) => void }} PiApi
 */

/** @param {PiApi} pi */
module.exports = function rigBodyGuard(pi) {
  pi.on("tool_call", async (event) => {
    try {
      if (!event) return undefined;
      if (event.toolName === "bash") {
        const command = event.input && event.input.command;
        const verdict = check(command);
        if (verdict.block) return { block: true, reason: verdict.reason };
        return undefined;
      }
      if (event.toolName === "openrig_code_exec") {
        const code = event.input && event.input.code;
        const verdict = checkCodeModeExec(code);
        if (verdict.block) return { block: true, reason: verdict.reason };
        return undefined;
      }
    } catch {
      /* a guard fault must not stop the seat's other bash calls */
    }
    return undefined;
  });
};
