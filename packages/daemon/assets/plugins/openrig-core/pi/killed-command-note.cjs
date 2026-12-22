"use strict";

// workspaces-tafm: Pi's bash tool ends a command that runs past the model's own `timeout`, or that is aborted, by killing the
// shell's process group (SIGKILL), and the model reads only "Command timed out after N seconds" or "Command aborted" with the
// output seen so far. What the command had already done stays done, and work it handed to another process outside that
// group (systemd for `systemctl --user restart`, the OpenRig daemon behind `rig`, a setsid or double-forked job) keeps
// running and may complete. A Pi seat reported twice that it had not run an action that its own run had completed.
// Pi loads this file as an extension (`pi --extension <this file>`, added by the pi-runner for every seat beside the rig-body
// guard) and calls it on every tool result. For a killed bash command it adds one sentence saying so, so the model checks
// the effect before it reports the action as not run. Nothing else is changed: the result stays an error, its text stays.
//
// Never throws: a fault here must not change any tool result.

/** The ending Pi 1.4's bash tool writes for a killed command (dist/core/tools/bash.js), timed out or aborted. */
const KILLED = /(?:Command timed out after \d+(?:\.\d+)? seconds|Command aborted)\s*$/;

// Conditional (verify-sec, tafm review): Pi also says "Command aborted" when the abort came before any shell started, and an ordinary
// error can end in the same words, so the note never states that a shell was killed.
const NOTE = "OpenRig: if the shell had started, it was killed at that point, not the work it started. What the command had already done stays done, "
  + "and anything it handed to another process (systemd, the OpenRig daemon, a detached or setsid job) may still be running "
  + "or may have completed. Check the effect (its log, the target's state) before reporting the action as not run.";

/**
 * The part of a Pi tool result this extension reads, and of the Pi API it uses.
 * @typedef {{ type?: unknown, text?: unknown } | null | undefined} PiContentPart
 * @typedef {{ toolName?: string, isError?: boolean, content?: PiContentPart[], structuredContent?: unknown } | undefined} PiToolResult
 * @typedef {{ content: PiContentPart[], structuredContent?: unknown } | undefined} PiToolResultChange
 * @typedef {{ on: (event: "tool_result", handler: (event: PiToolResult) => Promise<PiToolResultChange>) => void }} PiApi
 */

/**
 * @param {PiContentPart} part
 * @returns {part is { type: "text", text: string }}
 */
function isTextPart(part) {
  return !!part && part.type === "text" && typeof part.text === "string";
}

/** The replacement content for a bash tool result that ends in a killed command, or null to leave the result alone. Pure.
 * @param {PiToolResult} event */
function killedCommandNote(event) {
  if (!event || event.toolName !== "bash" || event.isError !== true || !Array.isArray(event.content)) return null;
  const texts = event.content.filter(isTextPart);
  const last = texts[texts.length - 1];
  if (!last || !KILLED.test(last.text)) return null;
  return [...event.content, { type: "text", text: NOTE }];
}

/** @param {PiApi} pi */
module.exports = function killedCommandNoteExtension(pi) {
  pi.on("tool_result", async (event) => {
    try {
      const content = killedCommandNote(event);
      if (content === null) return undefined;
      return { content, ...(event?.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
    } catch {
      return undefined;
    }
  });
};
module.exports.killedCommandNote = killedCommandNote;
module.exports.KILLED_COMMAND_NOTE = NOTE;
