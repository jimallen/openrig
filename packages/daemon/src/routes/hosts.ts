// OPR.0.4.6.MH1 FR-5 — the narrow named host route family (arch B1 ruling, pin P1: host add ONLY — no generic registry-write route
// exists, remove/edit stay out of scope; the daemon reader module stays read-only-forever).
//
// Surface map:
//   GET  /api/hosts      Pointers-only read for the dashboard host-config component.
//   POST /api/hosts/add  The dashboard's manual-add seam: delegates to the parity-pinned writer twin (P3); never accepts secret VALUES (P2).
//
// workspaces-06u5 decision D4 (Jim, 2026-12-03: "Trust the tailnet"): the pairing handshake (pair-request, its poll, the pair-client seam)
// is deleted. It handed out the operator token, and the daemon holds no token now: a host is added by URL alone. Every route here is
// reached only by a trusted peer (the /api peer-trust gate).

import type { Hono } from "hono";
import { createRouteApp } from "../middleware/json-body-error.js";
import { connect } from "node:net";
import { existsSync } from "node:fs";
import { addHostEntry } from "../domain/hosts/hosts-registry-writer.js";
import { nodeHostRegistryFileWriter } from "../adapters/node-host-registry-writer.js";
import { loadHostRegistry, type HostEntry } from "../domain/hosts/hosts-registry-reader.js";
import { nodeCredentialFileReader } from "../adapters/node-credential-file-reader.js";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { publicHostEntry } from "../domain/hosts/host-url-display.js";

// P2 — hosts.yaml carries no secret; any secret-value-shaped field on the
// add body is rejected loudly BEFORE any write. Since workspaces-06u5 it
// carries no bearer pointer either (addHostEntry refuses bearer_env / bearer_file).
const SECRET_SHAPED_FIELDS = ["bearer_value", "bearer_token", "token", "secret", "password"];

export function hostsRoutes(): Hono {
  const router = createRouteApp();

  // ---------------------------------------------------------------------
  // Pointers-only READ for the dashboard host-config component (FR-5).
  // Not a write surface (P1's cap is the write family); rows mirror the
  // CLI's `rig host ls --json` additive shape: entry fields (no
  // secret by construction) + `selected` + a bounded coarse `status`.
  // ---------------------------------------------------------------------

  function probeHost(host: HostEntry, timeoutMs = 1500): Promise<"reachable" | "unreachable" | "unknown"> {
    try {
      let target: string;
      let port: number;
      if (host.transport === "ssh") {
        target = host.target;
        port = 22;
      } else {
        const u = new URL(host.url);
        target = u.hostname;
        port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      }
      return new Promise((resolve) => {
        const sock = connect({ host: target, port, timeout: timeoutMs });
        sock.on("connect", () => { sock.destroy(); resolve("reachable"); });
        sock.on("timeout", () => { sock.destroy(); resolve("unreachable"); });
        sock.on("error", () => { sock.destroy(); resolve("unreachable"); });
      });
    } catch {
      return Promise.resolve("unknown");
    }
  }

  router.get("/", async (c) => {
    const store = c.get("settingsStore");
    const selected = (store?.resolveOne("host.selected").value as string | undefined) ?? "local";
    const ownName = (store?.resolveOne("host.name").value as string | undefined) ?? "localhost";
    const registryPath = getDefaultOpenRigPath("hosts.yaml");
    if (!existsSync(registryPath)) {
      return c.json({ ownName, selected, hosts: [] });
    }
    const loaded = loadHostRegistry(nodeCredentialFileReader, registryPath);
    if (!loaded.ok) {
      return c.json({ error: "invalid_registry", message: loaded.error }, 500);
    }
    const statuses = await Promise.all(loaded.registry.hosts.map((h) => probeHost(h)));
    return c.json({
      ownName,
      selected,
      hosts: loaded.registry.hosts.map((h, i) => ({ ...publicHostEntry(h), selected: h.id === selected, status: statuses[i] })),
    });
  });

  // ---------------------------------------------------------------------
  // The dashboard's add seam.
  // ---------------------------------------------------------------------

  router.post("/add", async (c) => {
    const body = (await c.req.json<Record<string, unknown>>().catch(() => null));
    if (!body || typeof body !== "object") {
      return c.json({ error: "invalid_host_entry", message: "body must be a host entry object" }, 400);
    }
    const secretField = SECRET_SHAPED_FIELDS.find((f) => f in body);
    if (secretField) {
      return c.json({
        error: "no_secret_values",
        message: `field '${secretField}' looks like a secret VALUE — hosts.yaml carries no secrets (a host is added by its URL alone). Nothing was written.`,
      }, 400);
    }
    const res = addHostEntry(nodeCredentialFileReader, body, getDefaultOpenRigPath("hosts.yaml"), nodeHostRegistryFileWriter);
    if (!res.ok) {
      return c.json({ error: "invalid_host_entry", message: res.error }, 400);
    }
    return c.json({ ok: true, entry: publicHostEntry(res.entry), path: res.path });
  });

  return router;
}
