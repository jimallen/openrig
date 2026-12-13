import { describe, expect, it } from "vitest";
import * as ports from "../src/domain/seat/ports.js";
import * as beadsActor from "../src/domain/seat/seat-beads-actor.js";
import * as gitEditor from "../src/domain/seat/seat-git-editor.js";
import * as identityVerdict from "../src/domain/seat/seat-identity-verdict.js";
import * as lifecycle from "../src/domain/seat/seat-lifecycle-decisions.js";
import * as restart from "../src/domain/seat/seat-restart-result.js";
import * as spec from "../src/domain/seat/seat-spec-apply.js";
import * as seat from "../src/domain/seat/seat.js";

describe("seat contract for core consumers", () => {
  it("publishes the same runtime values as their owning seat modules", () => {
    const contracts = [
      [beadsActor, ["seatBeadsActor"]],
      [gitEditor, ["seatGitEditorEnv"]],
      [identityVerdict, ["identityVerdictConfirmsSessionMissing"]],
      [lifecycle, ["planOlderSessionEnds"]],
      [restart, ["SEAT_RESTART_FINISHED_EVENT", "lastRestartBySeat", "readSeatLastRestart"]],
      [spec, ["allowedSeatEnvPassthroughNames", "checkSeatEnvPassthroughAllowed", "diffRetainedClaudeFields", "diffRetainedPiEnvPassthrough", "diffRetainedPiFields", "diffSeatIdentity", "envNameChanges", "hasRetainedSpecFields", "isApplySpecIdentityRuntime", "specClaudeFields", "specRetainedFields", "validateSeatEnvPassthroughNames"]],
      [seat, ["identityOfVerdict", "liveSessions", "planFreshLaunch", "seatId"]],
    ] as const;
    for (const [owner, names] of contracts) {
      for (const name of names) {
        expect(Reflect.has(owner, name), `${name} exists in its owner`).toBe(true);
        expect(Reflect.has(ports, name), `${name} is published`).toBe(true);
        expect(Reflect.get(ports, name)).toBe(Reflect.get(owner, name));
      }
    }
  });
});
