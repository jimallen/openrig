import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { deriveRelayEvents, relayEventNames } from "../src/domain/provider/claude/claude-activity-hooks.js";

describe("restore-check Claude activity-hook contract", () => {
  it("derives the required event set from the daemon-shipped Claude plugin manifest", () => {
    const manifestPath = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/claude.json");
    const events = relayEventNames({
      exists: existsSync,
      readFile: (file) => readFileSync(file, "utf-8"),
    }, manifestPath);

    // Native comms step 2 adds PostToolUse and PostToolUseFailure: a seat projected before it shows yellow (missing relay
    // entries) until relaunched, which is true of that seat.
    // OF-278 adds PermissionRequest (scoped to AskUserQuestion), once: the question-wait hook beside the relay is not a second relay entry.
    // workspaces-o9o.4 adds PreToolUse (async): a seat projected before it is yellow, missing PreToolUse, until relaunched.
    expect(events).toEqual(["SessionStart", "UserPromptSubmit", "Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Notification"]);
  });

  it("does not claim hook readiness when the canonical manifest is unavailable", () => {
    expect(deriveRelayEvents({ exists: () => false, readFile: () => "{}" }, "/missing/claude.json")).toEqual([]);
  });
});
