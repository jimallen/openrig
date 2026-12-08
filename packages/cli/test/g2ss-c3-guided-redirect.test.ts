import { expect, it } from "vitest";
import { guidedRefusalDaemon, GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

const perMode = { autonomy_scope: "full", heartbeat_cadence: "normal", inspection_depth: "normal", update_detail: "normal", escalation_threshold: "normal", concurrency_limit: "serial", permission_prompt_posture: "normal" };
const modes = ["sleep", "desk", "mobile", "away", "focus", "debug", "human-led", "delegated"];
const defaults = { recommendedDefaultScope: Object.fromEntries(modes.map((mode) => [mode, "global_host"])), recommendedModeDefaults: Object.fromEntries(modes.map((mode) => [mode, perMode])), defaultStaleRule: "reconfirm" };
const binding = { id: "global_host", mode: "desk", record: perMode, setBy: "test", setAt: "now" };
const FULL_GUIDED_REFUSAL = {
  error: "outside_tailnet",
  message: "peer trust check failed",
  what_failed: "the request did not come from this host or a tailnet peer",
  what_to_do: "Connect to the trusted tailnet.",
} as const;
const guidedBody = { ...FULL_GUIDED_REFUSAL, ...defaults, binding, bindings: [], posture: "unknown_posture", effective: null, removed: true };
const defaultsTarget = "GET /api/rig-mode/defaults";
const setTarget = "PUT /api/rig-mode/bindings/global_host";
const rows: Array<{ name: string; args: string[]; target: string; prefix: string[]; humanOnly?: boolean }> = [
  { name: "defaults pre-read", args: ["mode", "set", "desk", "--scope", "global_host", "--confirm"], target: defaultsTarget, prefix: [] },
  { name: "set", args: ["mode", "set", "desk", "--scope", "global_host", "--confirm"], target: setTarget, prefix: [defaultsTarget] },
  { name: "show", args: ["mode", "show"], target: "GET /api/rig-mode/bindings", prefix: [] },
  { name: "effective", args: ["mode", "effective"], target: "GET /api/rig-mode/effective", prefix: [] },
  { name: "cite", args: ["mode", "cite"], target: "GET /api/rig-mode/effective", prefix: [], humanOnly: true },
  { name: "unset", args: ["mode", "unset", "global_host"], target: "DELETE /api/rig-mode/bindings/global_host", prefix: [] },
  { name: "defaults", args: ["mode", "defaults"], target: defaultsTarget, prefix: [] },
];

it.each(rows.flatMap((row) => (row.humanOnly ? [false] : [false, true]).map((json) => ({ ...row, json }))))("mode $name stops on a guided redirect (json=$json)", async ({ args, target, prefix, json }) => {
  const responses = {
    [defaultsTarget]: { status: 200, body: defaults },
    [setTarget]: { status: 200, body: { binding } },
    [target]: { status: 302, body: guidedBody, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: { ok: true } },
  };
  const daemon = await guidedRefusalDaemon({ responses });
  try {
    const result = await daemon.run(args, undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", ...prefix, target]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    if (json) {
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
    } else {
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_failed);
      expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.error);
    }
  } finally { await daemon.close(); }
}, 20_000);

it.each([false, true])("mode set follows an unguided defaults redirect (json=%s)", async (json) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [defaultsTarget]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: defaults },
    [setTarget]: { status: 200, body: { binding } },
  } });
  try {
    const result = await daemon.run(["mode", "set", "desk", "--scope", "global_host", "--confirm"], undefined, { json });
    expect(daemon.requests).toEqual(["GET /healthz", defaultsTarget, "GET /redirect-target", setTarget]);
    expect(result.exit).toBe(0);
  } finally { await daemon.close(); }
}, 20_000);

it.each([301, 303, 307, 308])("mode defaults reports guided HTTP %s", async (status) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [defaultsTarget]: { status, body: guidedBody, headers: { location: "/redirect-target" } },
    "GET /redirect-target": { status: 200, body: defaults },
  } });
  try {
    const result = await daemon.run(["mode", "defaults"]);
    expect(daemon.requests).toEqual(["GET /healthz", defaultsTarget]);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
    expect(result.stderr).toContain(FULL_GUIDED_REFUSAL.what_to_do);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...FULL_GUIDED_REFUSAL });
  } finally { await daemon.close(); }
}, 20_000);

it.each([false, true])("mode set handles guided 201 defaults behavior (json=%s)", async (json) => {
  const daemon = await guidedRefusalDaemon({ responses: {
    [defaultsTarget]: { status: 201, body: { ...defaults, ...GUIDED_REFUSAL } },
    [setTarget]: { status: 200, body: { binding } },
  } });
  try {
    const result = await daemon.run(["mode", "set", "desk", "--scope", "global_host", "--confirm"], undefined, { json });
    if (json) {
      expect(daemon.requests).toEqual(["GET /healthz", defaultsTarget]);
      expect(result.exit).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } else {
      expect(daemon.requests).toEqual(["GET /healthz", defaultsTarget]);
      expect(result.exit).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    }
  } finally { await daemon.close(); }
}, 20_000);
