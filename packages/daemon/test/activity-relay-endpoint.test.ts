// OPR.0.4.3.28 B1+B3 — the relay resolves the ingest URL without the operator seeding OPENRIG_URL into the shell.
// workspaces-06u5 (D3, D6): there is no token to resolve, and no 127.0.0.1 default (the daemon has no loopback listener).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";

const require = createRequire(import.meta.url);
const relay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  resolveEndpoint: (env: Record<string, string | undefined>) => { baseUrl?: string };
  buildOpenRigPayload: (
    providerPayload: Record<string, unknown>,
    env: Record<string, string | undefined>,
    now?: () => Date,
  ) => Record<string, unknown> | null;
};

describe("activity-relay resolveEndpoint (OPR.0.4.3.28 B1+B3, workspaces-06u5)", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-relay-")); });
  afterEach(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } });

  it("fast path: env OPENRIG_URL is used verbatim, and a leftover token in the env is not carried", () => {
    const r = relay.resolveEndpoint({ OPENRIG_URL: "http://100.64.0.5:9999", OPENRIG_ACTIVITY_HOOK_TOKEN: "tok" });
    expect(r).toEqual({ baseUrl: "http://100.64.0.5:9999" });
  });

  it("B1: synthesizes the base URL from OPENRIG_HOST + OPENRIG_PORT when URL is absent", () => {
    expect(relay.resolveEndpoint({ OPENRIG_HOST: "100.64.0.5", OPENRIG_PORT: "7433", OPENRIG_HOME: home })).toEqual({ baseUrl: "http://100.64.0.5:7433" });
  });

  it("B1: brackets an IPv6 host", () => {
    expect(relay.resolveEndpoint({ OPENRIG_HOST: "fd7a:115c:a1e0::1", OPENRIG_PORT: "7433", OPENRIG_HOME: home }).baseUrl).toBe("http://[fd7a:115c:a1e0::1]:7433");
  });

  it("workspaces-06u5: a PORT with no HOST gives no URL, never a 127.0.0.1 default", () => {
    expect(relay.resolveEndpoint({ OPENRIG_PORT: "7433", OPENRIG_HOME: home }).baseUrl).toBeFalsy();
  });

  it("B3: file-discovery supplies the URL for a reconcile/restored seat (no env vars); a token in the file is ignored", () => {
    fs.writeFileSync(nodePath.join(home, "activity-endpoint.json"), JSON.stringify({ baseUrl: "http://100.64.0.5:7433", token: "filetok" }), { mode: 0o600 }); // o9o.151: the daemon writes it 0600; others-readable is refused
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home })).toEqual({ baseUrl: "http://100.64.0.5:7433" });
  });

  it("B3: an env URL wins over the file", () => {
    fs.writeFileSync(nodePath.join(home, "activity-endpoint.json"), JSON.stringify({ baseUrl: "http://file:1" }), { mode: 0o600 });
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home, OPENRIG_URL: "http://env:2" })).toEqual({ baseUrl: "http://env:2" });
  });

  it("safe no-op: nothing in env and no discoverable file → no url", () => {
    expect(relay.resolveEndpoint({ OPENRIG_HOME: home }).baseUrl).toBeFalsy(); // home has no endpoint.json
  });
});

describe("activity-relay occupant generation carry (W2a producer)", () => {
  const identity = {
    OPENRIG_SESSION_NAME: "dev-qa@producer-rig",
    OPENRIG_NODE_ID: "node-1",
    OPENRIG_RUNTIME: "codex",
  };

  it("carries the exact launch generation", () => {
    const payload = relay.buildOpenRigPayload(
      { hookEvent: "Stop" },
      { ...identity, OPENRIG_OCCUPANT_GENERATION: "generation-A" },
      () => new Date("2026-08-09T00:00:00.000Z"),
    );
    expect(payload).toMatchObject({ generation: "generation-A" });
  });

  it("emits explicit null when the launch generation is absent", () => {
    const payload = relay.buildOpenRigPayload(
      { hookEvent: "Stop" },
      identity,
      () => new Date("2026-08-09T00:00:00.000Z"),
    );
    expect(payload).toHaveProperty("generation", null);
  });
});
