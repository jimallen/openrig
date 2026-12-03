// OPR.0.4.3.28 B2 — the daemon self-provisioned activity-hook token + endpoint.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { deriveActivityUrl, seatDaemonUrlOfBindPlan } from "../src/domain/activity-endpoint.js";
import { ensureActivityHookToken, readActivityEndpointFile, writeActivityEndpointFile } from "../src/adapters/activity-endpoint-file.js";

describe("activity-endpoint (OPR.0.4.3.28 B2)", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-s28-"));
  });
  afterEach(() => {
    try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("generates a token when none is persisted, and persists it mode-0600", () => {
    const token = ensureActivityHookToken(stateDir);
    expect(token).toMatch(/^[0-9a-f]{64}$/); // 32 random bytes hex
    const tokenPath = nodePath.join(stateDir, "activity-hook-token");
    expect(fs.existsSync(tokenPath)).toBe(true);
    expect(fs.readFileSync(tokenPath, "utf-8").trim()).toBe(token);
    // mode-guarded (owner-only)
    expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
  });

  it("REUSES the persisted token across calls (stable across daemon restarts)", () => {
    const first = ensureActivityHookToken(stateDir);
    const second = ensureActivityHookToken(stateDir); // simulates a later daemon boot
    expect(second).toBe(first);
  });

  it("writes + reads back the endpoint snapshot {baseUrl, token}", () => {
    writeActivityEndpointFile(stateDir, { baseUrl: "http://127.0.0.1:7433", token: "abc123" });
    const endpointPath = nodePath.join(stateDir, "activity-endpoint.json");
    expect(fs.statSync(endpointPath).mode & 0o777).toBe(0o600);
    const read = readActivityEndpointFile(stateDir);
    expect(read).toEqual({ baseUrl: "http://127.0.0.1:7433", token: "abc123" });
  });

  // OPR.0.4.3.28 Blocker 2 — the URL must honor an explicit daemon bind host
  // (the daemon binds only that host), with wildcard/absent → loopback.
  it("deriveActivityUrl uses an explicit (tailnet/hostname) host verbatim", () => {
    expect(deriveActivityUrl("100.64.0.5", "7433")).toBe("http://100.64.0.5:7433");
    expect(deriveActivityUrl("my-box.tail-scale.ts.net", "7433")).toBe("http://my-box.tail-scale.ts.net:7433");
    expect(deriveActivityUrl("localhost", "7433")).toBe("http://localhost:7433");
  });

  it("deriveActivityUrl brackets specific IPv6 hosts (#493)", () => {
    expect(deriveActivityUrl("::1", "7433")).toBe("http://[::1]:7433");
    expect(deriveActivityUrl("2001:db8::1", "9000")).toBe("http://[2001:db8::1]:9000");
    expect(deriveActivityUrl("[::1]", "7433")).toBe("http://[::1]:7433");
  });

  it("deriveActivityUrl maps wildcard/bind-all hosts to loopback (not connectable)", () => {
    expect(deriveActivityUrl("0.0.0.0", "7433")).toBe("http://127.0.0.1:7433");
    expect(deriveActivityUrl("::", "7433")).toBe("http://127.0.0.1:7433");
  });

  it("deriveActivityUrl falls back to loopback + DEFAULT_PORT when host/port absent", () => {
    expect(deriveActivityUrl(undefined, undefined)).toBe("http://127.0.0.1:7433");
    expect(deriveActivityUrl(undefined, "9001")).toBe("http://127.0.0.1:9001");
  });

  it("readActivityEndpointFile returns null when absent or malformed", () => {
    expect(readActivityEndpointFile(stateDir)).toBeNull();
    // 0600, so null comes from the malformed content and not from the credential rule (o9o.151).
    fs.writeFileSync(nodePath.join(stateDir, "activity-endpoint.json"), "{not json", { mode: 0o600 });
    expect(readActivityEndpointFile(stateDir)).toBeNull();
    fs.rmSync(nodePath.join(stateDir, "activity-endpoint.json"));
    fs.writeFileSync(nodePath.join(stateDir, "activity-endpoint.json"), JSON.stringify({ baseUrl: "" }), { mode: 0o600 });
    expect(readActivityEndpointFile(stateDir)).toBeNull();
  });
});

// workspaces-06u5 C2: a seat's daemon URL is the bind plan's first host; a plan with no listener yet gives none (D6).
describe("seatDaemonUrlOfBindPlan (workspaces-06u5)", () => {
  it("the plan's first host and the listen port", () => {
    expect(seatDaemonUrlOfBindPlan({ mode: "default", hosts: ["100.76.25.39"], tailscaleDetected: true, tailnet: "bound" }, 7433)).toBe("http://100.76.25.39:7433");
  });
  it("an IPv6 host is bracketed", () => {
    expect(seatDaemonUrlOfBindPlan({ mode: "explicit", hosts: ["fd7a:115c:a1e0::1234"], tailscaleDetected: true, tailnet: "bound" }, 7533)).toBe("http://[fd7a:115c:a1e0::1234]:7533");
  });
  it("a waiting plan (no host) gives no URL, never a loopback fallback", () => {
    expect(seatDaemonUrlOfBindPlan({ mode: "default", hosts: [], tailscaleDetected: false, tailnet: "waiting" }, 7433)).toBeUndefined();
  });
});
