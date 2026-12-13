import { describe, expect, it, vi } from "vitest";
import { decideApplySeatSpec, decideSetSeatEnvPassthrough } from "../src/domain/seat/ports.js";

describe("seat specification application decisions", () => {
  it("classifies supported runtimes before reading the specification", () => {
    expect(decideApplySeatSpec({ phase: "eligibility", runtime: "terminal" })).toEqual({ ok: false });
    expect(decideApplySeatSpec({ phase: "eligibility", runtime: "agy" })).toEqual({ ok: true, claude: false, identityOnly: true });
    expect(decideApplySeatSpec({ phase: "eligibility", runtime: "pi" })).toEqual({ ok: true, claude: false, identityOnly: false });
  });

  it("decides retained and identity changes for Pi, surge and identity-only seats", () => {
    const member = { id: "impl", cwd: ".", runtime: "pi", agentRef: "local:new", profile: "default", envPassthrough: ["SAFE_NAME"] };
    const retainedIdentity = { agentRef: "local:old", profile: "default" };
    const pi = decideApplySeatSpec({ phase: "decision", member, retainedIdentity,
      facts: { kind: "pi", retained: { envPassthrough: ["OLD_NAME"], modelOverrides: undefined, piLinkOperatorModels: false }, unreadable: new Set(["model_overrides"] as const) } });
    expect(pi.fields).toContainEqual({ field: "model_overrides", retained: ["unreadable (damaged stored value)"], spec: [], changed: true });
    expect(pi.identity).toContainEqual({ field: "agent_ref", retained: "local:old", spec: "local:new", changed: true });
    expect(pi).toMatchObject({ envAdded: ["SAFE_NAME"], envRemoved: ["OLD_NAME"], retainedWrite: { runtime: "pi" } });
    const surge = decideApplySeatSpec({ phase: "decision", member, retainedIdentity, facts: { kind: "pi-env-only", retained: ["OLD_NAME"] } });
    expect(surge).toMatchObject({ retainedWrite: { runtime: "pi-env-only", envPassthrough: ["SAFE_NAME"] }, envAdded: ["SAFE_NAME"], envRemoved: ["OLD_NAME"] });
    const identityOnly = decideApplySeatSpec({ phase: "decision", member, retainedIdentity, facts: { kind: "identity-only" } });
    expect(identityOnly).toMatchObject({ fields: [], retainedWrite: { runtime: "none" }, envAdded: [], envRemoved: [] });
  });

  it("decides the Claude retained-field changes without changing identity", () => {
    const member = { id: "impl", cwd: ".", runtime: "claude-code", agentRef: "local:agent", profile: "default", codeMode: true };
    const result = decideApplySeatSpec({ phase: "decision", member, retainedIdentity: { agentRef: member.agentRef, profile: member.profile },
      facts: { kind: "claude-code", retained: { remoteControl: false, askInModal: false, codeMode: false } } });
    expect(result.fields).toContainEqual({ field: "code_mode", retained: [], spec: ["true"], changed: true });
    expect(result.identity.every((field) => !field.changed)).toBe(true);
    expect(result.retainedWrite).toMatchObject({ runtime: "claude-code", fields: { codeMode: true } });
  });

  it("rejects unsafe env names and avoids stored reads for undeclared names", () => {
    expect(decideSetSeatEnvPassthrough({ phase: "validate", names: ["PATH"], clear: false })).toMatchObject({ ok: false, code: "invalid_env_passthrough" });
    const readCurrent = vi.fn(() => ["OLD_NAME"]);
    const result = decideSetSeatEnvPassthrough({ phase: "decision", names: ["OTHER_NAME"], member: { runtime: "pi", envPassthrough: ["SAFE_NAME"] }, spec: { pods: [] }, readCurrent });
    expect(result).toMatchObject({ ok: false, scope: "member", disallowed: ["OTHER_NAME"], allowed: ["SAFE_NAME"] });
    expect(readCurrent).not.toHaveBeenCalled();
  });

  it("returns the stored transition and audit names after authorization", () => {
    const result = decideSetSeatEnvPassthrough({ phase: "decision", names: ["SAFE_NAME"], member: { runtime: "pi", envPassthrough: ["SAFE_NAME"] }, spec: { pods: [] }, readCurrent: () => ["OLD_NAME"] });
    expect(result).toEqual({ ok: true, from: ["OLD_NAME"], to: ["SAFE_NAME"], added: ["SAFE_NAME"], removed: ["OLD_NAME"], changed: true });
  });
});
