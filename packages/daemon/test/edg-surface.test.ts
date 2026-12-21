// workspaces-q0ygw.1.1: `@openrig/daemon/edg` is a narrow *-surface entry. Pins the package export, the names it carries, and what it
// imports (the EDG context's own contract only).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/edg-surface.js";
import * as ports from "../src/domain/edg/ports.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/edg surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./edg"]).toEqual({ types: "./dist/edg-surface.d.ts", import: "./dist/edg-surface.js" });
  });

  it("carries exactly the core's values, the context's own", () => {
    expect(Object.keys(surface).sort()).toEqual([
      "BYPASSED_BOUNDARIES", "EDG_LIMITS", "EDG_QUEUE_CLOSE_STATES", "EDG_QUEUE_STATES", "EDG_SPEC_VERSION", "EDG_WALL_CEILING_MS", "EDG_WORKFLOW_EXIT_KINDS",
      "EdgRunner", "EdgWallPolicy", "FALLBACK_CAUSES", "GRAPH_ID_PATTERN", "SELF_STEP_ID", "STEP_ID_PATTERN", "SUCCESSOR_REF_PREFIX",
      "actionOf", "canonicalHash", "canonicalJson", "certificateFor", "decideNext", "evaluateGuard", "fallbackCauseOfHalt", "isFallbackCause", "lastBytes", "receiptPacket",
      "resolveQueueItemTarget", "resolveRigAction", "resumeStepOf", "runFromDocument", "runToDocument",
      "validateContinuationGraph", "validateGraph", "validateGuardedExecGuard",
    ]);
    expect(surface.EdgRunner).toBe(ports.EdgRunner);
    expect(surface.validateGraph).toBe(ports.validateGraph);
    expect(surface.validateContinuationGraph).toBe(ports.validateContinuationGraph);
    expect(surface.validateGuardedExecGuard).toBe(ports.validateGuardedExecGuard);
    expect(surface.evaluateGuard).toBe(ports.evaluateGuard);
    expect(surface.fallbackCauseOfHalt).toBe(ports.fallbackCauseOfHalt);
    expect(surface.FALLBACK_CAUSES).toBe(ports.FALLBACK_CAUSES);
  });

  it("imports only the EDG context's contract", () => {
    const imports = [...readFileSync(new URL("../src/edg-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/edg/ports.js"]);
  });
});
