import { nodeCodexAuthFiles } from "../../src/adapters/node-provider-files.js";
// Slice 01 — loopback hosts for usage across hosts. Each host is the daemon's real provider routes and config route
// over a real ProviderServiceImpl with real Codex and Claude usage windows, served over HTTP on 127.0.0.1 (ephemeral
// port). Only the native readers are scripted: they count their reads and never start a process, so no codex or
// claude binary, login or PATH is involved. Homes are temp folders under os.tmpdir() (usage-hosts-*), removed on
// close. A hub is a host given a host registry naming the others.
import { nodeCredentialFileReader } from "../../src/adapters/node-credential-file-reader.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { providerRoutes, type ProviderRoutesOptions } from "../../src/routes/provider.js";
import { configRoutes } from "../../src/routes/config.js";
import { ProviderServiceImpl } from "../../src/domain/provider/provider-service-impl.js";
import { sqliteProviderSeatClaudeHome } from "../../src/adapters/sqlite-provider-seat-homes.js";
import { CodexUsageWindows } from "../../src/domain/provider/codex-usage-windows.js";
import { ClaudeUsageWindows, type ClaudeWindowSample } from "../../src/domain/provider/claude-usage-windows.js";
import { parseInstant } from "../../src/domain/time-values.js";
import { SettingsStore } from "../../src/domain/user-settings/settings-store.js";
import { openSettingsStore } from "../../src/adapters/node-settings-file.js";
import { loadHostRegistry, type HostEntry, type HostRegistryLoadResult } from "../../src/domain/hosts/hosts-registry-reader.js";
import type { ProviderService } from "../../src/domain/provider/provider-service.js";
import type { CodexUsageReadOutcome } from "../../src/domain/provider/codex-usage-reader.js";
import type { UsageReadOutcome } from "../../src/domain/provider/usage-windows.js";
import type { ClaudeAuthAnswer } from "../../src/domain/provider/claude-auth-status-reader.js";
import { createFullTestDb } from "./test-app.js";
import { claimTestPort } from "./test-ports.js";
import { fixedHostEnvironment } from "./host-environment.js";
import { inventoryOver } from "./seat-inventory.js";

export interface CodexPlan {
  accountId?: string | null;
  workspaceId?: string | null;
  email?: string | null;
  limitId?: string;
  primaryUsed?: number;
  secondaryUsed?: number;
  /** ISO time; the weekly (secondary) window's reset. */
  secondaryResetsAt?: string;
  fail?: { reason: "timeout" | "rpc_error"; detail: string };
  /** Answer after this long (real time). */
  delayMs?: number;
  /** Never answer until the host closes. */
  hang?: boolean;
}

export interface ClaudePlan {
  orgId?: string | null;
  email?: string | null;
  fail?: { reason: "binary_not_found" | "not_logged_in" | "auth_status_failed"; detail: string };
  /** Answer after this long (real time). */
  delayMs?: number;
}

export type HostShape =
  /** Today's daemon. */
  | "current"
  /** A daemon with no /api/provider/status route at all. */
  | "no-provider-routes"
  /** A daemon that serves status without usage windows and doesn't know the provider.usage_windows setting. */
  | "predates-usage-windows";

export interface UsageHostOptions {
  usageWindows?: boolean;
  codex?: CodexPlan;
  claude?: ClaudePlan;
  samples?: ClaudeWindowSample[];
  shape?: HostShape;
  /** For a hub: the registry entries it reads (urls of other hosts), or a hosts.yaml path read by the real reader. */
  registry?: HostEntry[] | { path: string };
  routes?: ProviderRoutesOptions;
  now?: () => string;
  /** Answer GET /api/provider/status and /api/config only after this long (real time). */
  slowReadMs?: number;
  /** For a hub: the fetch its calls to other hosts go through (the daemon's remoteFetchImpl seam). */
  remoteFetch?: typeof fetch;
  /** Rewrite this host's JSON answers on /api/provider/* and /api/config (a malformed, oversized or echoing host). */
  rewrite?: ((path: string, body: unknown) => unknown) | undefined;
}

const toEpoch = (iso: string) => Math.floor(Date.parse(iso) / 1000);
export const DEFAULT_RESET = "2026-10-20T00:00:00.000Z";

export class UsageHost {
  readonly id: string;
  readonly home: string;
  private readonly opts: UsageHostOptions;
  /** The requests the host's own routes served (`/api/...`): what a test asserts about the daemon's behaviour. */
  readonly requests: { method: string; path: string }[] = [];
  /** Anything else that reached this loopback port, e.g. another process probing `/healthz` on a port number the host got from the OS
   *  (workspaces-tg3o: a stray probe under load is not a request the daemon under test made, so it must not look like one). */
  readonly strays: { method: string; path: string }[] = [];
  codexReads = 0;
  claudeReads = 0;
  codex: CodexPlan;
  claude: ClaudePlan;
  samples: ClaudeWindowSample[];
  readonly settings: SettingsStore;
  /** False: the provider service is unwired, so its routes answer 503. */
  wired = true;
  private readonly hangs: (() => void)[] = [];
  private server!: ServerType;
  url = "";

  private constructor(id: string, home: string, opts: UsageHostOptions) {
    this.id = id;
    this.home = home;
    this.opts = opts;
    this.codex = opts.codex ?? {};
    this.claude = opts.claude ?? {};
    this.samples = opts.samples ?? [];
    this.settings = openSettingsStore(path.join(home, "config.json"));
    this.settings.set("provider.usage_windows", String(opts.usageWindows ?? true));
  }

  static async start(id: string, opts: UsageHostOptions = {}): Promise<UsageHost> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `usage-hosts-${id}-`));
    const host = new UsageHost(id, home, opts);
    await host.listen();
    return host;
  }

  /** The registry entry another daemon would have for this host. */
  entry(extra: Partial<HostEntry> = {}): HostEntry {
    return { id: this.id, transport: "http", url: this.url, ...extra } as HostEntry;
  }

  private now(): string {
    return (this.opts.now ?? (() => new Date().toISOString()))();
  }

  private async readCodex(): Promise<CodexUsageReadOutcome> {
    this.codexReads += 1;
    const plan = this.codex;
    if (plan.hang) await new Promise<void>((resolve) => this.hangs.push(resolve));
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    if (plan.fail) return { ok: false, at: this.now(), reason: plan.fail.reason, detail: plan.fail.detail };
    const limitId = plan.limitId ?? "codex";
    return {
      ok: true,
      observedAt: this.now(),
      account: {
        account: { email: plan.email === undefined ? "dev@example.com" : plan.email, planType: "team" },
        ...(plan.workspaceId ? { workspaceRouting: { chatgptAccountId: plan.workspaceId } } : {}),
      },
      rateLimits: {
        ...(plan.accountId === null ? {} : { accountId: plan.accountId ?? "acct-1" }),
        rateLimits: {
          limitId,
          primary: { usedPercent: plan.primaryUsed ?? 10, windowDurationMins: 300, resetsAt: toEpoch("2026-10-14T05:00:00.000Z") },
          secondary: { usedPercent: plan.secondaryUsed ?? 40, windowDurationMins: 10080, resetsAt: toEpoch(plan.secondaryResetsAt ?? DEFAULT_RESET) },
        },
      },
    };
  }

  private async readClaude(): Promise<UsageReadOutcome<ClaudeAuthAnswer>> {
    this.claudeReads += 1;
    const plan = this.claude;
    if (plan.delayMs) await new Promise((r) => setTimeout(r, plan.delayMs));
    if (plan.fail) return { ok: false, at: this.now(), reason: plan.fail.reason, detail: plan.fail.detail };
    return {
      ok: true,
      observedAt: this.now(),
      auth: {
        loggedIn: true,
        authMethod: "claude.ai",
        email: plan.email === undefined ? "dev@example.com" : plan.email,
        orgId: plan.orgId === undefined ? "org-1" : plan.orgId,
        orgName: "Example",
        subscriptionType: "max",
      },
    };
  }

  private service(): ProviderService {
    const clock = { now: () => parseInstant(this.now()) };
    const codexHome = path.join(this.home, "codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const db = createFullTestDb();
    return new ProviderServiceImpl({ codexAuthFiles: nodeCodexAuthFiles, host: fixedHostEnvironment(),
      seatClaudeHome: sqliteProviderSeatClaudeHome(db), inventory: inventoryOver(db),
      listRigs: () => [],
      env: { HOME: this.home, CODEX_HOME: codexHome },
      clock,
      usageWindows: {
        enabled: () => this.settings.resolveOne("provider.usage_windows").value === true,
        windows: new CodexUsageWindows({ read: () => this.readCodex(), clock }),
        claude: new ClaudeUsageWindows({ readIdentity: () => this.readClaude(), listSamples: () => this.samples, clock }),
      },
    });
  }

  private app(): Hono<{ Variables: Record<string, unknown> }> {
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    const shape = this.opts.shape ?? "current";
    const svc = this.service();
    const registry = this.opts.registry;
    app.use("*", async (c, next) => {
      (c.req.path.startsWith("/api/") ? this.requests : this.strays).push({ method: c.req.method, path: `${c.req.path}${new URL(c.req.url).search}` });
      const slow = this.opts.slowReadMs;
      if (slow && c.req.method === "GET" && (c.req.path === "/api/provider/status" || c.req.path === "/api/config")) {
        await new Promise((r) => setTimeout(r, slow));
      }
      if (this.wired) c.set("providerService", svc);
      if (this.opts.remoteFetch) c.set("remoteFetchImpl", this.opts.remoteFetch);
      c.set("settingsStore", this.settings);
      if (registry) {
        c.set("hostRegistryLoader", (): HostRegistryLoadResult =>
          Array.isArray(registry) ? { ok: true, registry: { hosts: registry } } : loadHostRegistry(nodeCredentialFileReader, registry.path));
      }
      await next();
      if (this.opts.rewrite && (c.req.path.startsWith("/api/provider/") || c.req.path === "/api/config") && c.res.headers.get("content-type")?.includes("json")) {
        const body = await c.res.clone().json();
        c.res = new Response(JSON.stringify(this.opts.rewrite(c.req.path, body)), { status: c.res.status, headers: { "content-type": "application/json" } });
      }
    });
    if (shape === "predates-usage-windows") {
      // An older daemon: status without usage windows, and settings that don't include the key.
      app.get("/api/provider/status", async (c) => {
        const rest = { ...(await svc.getReadModel()) };
        Reflect.deleteProperty(rest, "usage");
        Reflect.deleteProperty(rest, "seatAccounts");
        return c.json(rest);
      });
      app.get("/api/config", (c) => c.json({ entries: [{ key: "agents.default", value: "x", source: "default" }] }));
      return app;
    }
    app.route("/api/config", configRoutes({ home: this.home }));
    if (shape === "current") app.route("/api/provider", providerRoutes(this.opts.routes));
    return app;
  }

  private async listen(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server = serve({ fetch: this.app().fetch, hostname: "127.0.0.1", port: 0 }, (info: AddressInfo) => {
        this.url = `http://127.0.0.1:${String(info.port)}`;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const release of this.hangs.splice(0)) release();
    if ("closeAllConnections" in this.server && typeof this.server.closeAllConnections === "function") {
      this.server.closeAllConnections();
    }
    await new Promise<void>((resolve) => this.server.close(() => { resolve(); }));
    fs.rmSync(this.home, { recursive: true, force: true });
  }

  /** The requests this host received for these path prefixes. */
  seen(prefix: string): { method: string; path: string }[] {
    return this.requests.filter((r) => r.path.startsWith(prefix));
  }
}

/** A loopback relay that answers every request with a 307 to the same path on `target`. */
export async function redirectingRelay(target: string): Promise<{ url: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method ?? "undefined"} ${req.url ?? "undefined"}`);
    res.writeHead(307, { Location: `${target}${req.url ?? "undefined"}` });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { resolve(); }));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    hits,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }),
  };
}

/** A loopback port that refuses connections: never bound, and claimed so no other test process's server takes it (workspaces-o9o.81). */
export async function closedPortUrl(): Promise<string> {
  return `http://127.0.0.1:${String(await claimTestPort())}`;
}

/** The served facts a person must see, in the CLI and the TUI alike: identities, hosts, times, levels and freshness with reasons, notes, failures. */
export function usageAcrossHostsFacts(view: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => { if (typeof v === "string" && v.length > 0) out.push(v); };
  for (const h of view["hosts"] as Record<string, unknown>[]) {
    for (const k of ["hostId", "error", "usageReason", "readAt"]) add(h[k]);
    for (const leg of Object.values((h["lastRefresh"] ?? {}) as Record<string, Record<string, unknown>>)) for (const k of ["at", "reason", "detail"]) add(leg[k]);
  }
  for (const s of view["skipped"] as Record<string, unknown>[]) { add(s["hostId"]); add(s["reason"]); }
  for (const g of view["items"] as Record<string, unknown>[]) {
    for (const n of g["notes"] as string[]) add(n);
    for (const o of g["observations"] as Record<string, unknown>[]) {
      add(o["hostId"]);
      add(o["readAt"]);
      const row = o["row"] as Record<string, unknown>;
      const id = (row["identity"] ?? {}) as Record<string, unknown>;
      for (const k of ["accountId", "workspaceId", "limitId", "email", "orgId"]) add(id[k]);
      add(row["unavailableReason"]);
      for (const w of row["windows"] as Record<string, unknown>[]) for (const k of ["window", "resetsAt", "observedAt", "level", "levelReason", "freshness", "freshnessReason"]) add(w[k]);
      const last = row["lastRefresh"] as Record<string, unknown> | null;
      if (last?.["outcome"] === "failed") for (const k of ["at", "reason", "detail"]) add(last[k]);
    }
  }
  for (const group of (view["seatAccounts"] ?? []) as Record<string, unknown>[]) {
    add(group["hostId"]);
    for (const seat of group["seats"] as Record<string, unknown>[]) {
      for (const k of ["seatSession", "runtime"]) add(seat[k]);
      const c = seat["configured"] as Record<string, unknown>;
      for (const k of ["profileRef", "recordedAt", "home", "homeNote", "reason"]) add(c[k]);
      for (const n of (seat["registryNotes"] ?? []) as string[]) add(n);
      add((seat["allowance"] as Record<string, unknown>)["reason"]);
      // The observed line as the CLI chooses it: a difference first, whatever windowsSampled or withheld say.
      const o = (seat["observed"] ?? {}) as Record<string, unknown>;
      const differs = (o["differsFrom"] ?? []) as string[];
      if (differs.length) { add(`differs from ${differs.join(", ")}`); add(o["note"]); }
      else if (o["windowsSampled"] === true) add(o["lastSampledAt"]);
      else if (o["windowsSampled"] !== false) add(o["note"]);
    }
  }
  return [...new Set(out)];
}

/** Served seat accounts in each observed shape: today's producer's four, and a difference with windowsSampled false,
 *  absent or alongside withheld, which the daemon also accepts. Both views' parity tests serve these. */
export const SEAT_SHAPES: Record<string, unknown>[] = [
  { seatSession: "seat-time-unknown@r", rigName: "r", runtime: "claude-code", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { windowsSampled: true } },
  { seatSession: "seat-sampled@r", rigName: "r", runtime: "claude-code",
    configured: { source: "registry", profileRef: "work-a", recordedAt: "2026-10-12T10:00:00Z", profileSaved: false },
    registryNotes: ["a registry note"], allowance: { linked: false, reason: "seat allowance reason" },
    observed: { windowsSampled: true, lastSampledAt: "2026-10-13T23:01:00Z" } },
  { seatSession: "seat-differs@r", rigName: "r", runtime: "claude-code",
    configured: { source: "default_login", home: "/home/fixture", homeNote: "the fixture's home note" },
    allowance: { linked: false, reason: "seat allowance reason" },
    observed: { windowsSampled: true, lastSampledAt: "2026-10-13T23:02:00Z", differsFrom: ["peer-a@r"], note: "possibly a different login" } },
  { seatSession: "seat-unsampled@r", rigName: "r", runtime: "codex", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { windowsSampled: false } },
  { seatSession: "seat-withheld@r", rigName: "r", runtime: "claude-code", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { withheld: true, note: "observation withheld: 2 seats share it" } },
  { seatSession: "seat-false-differs@r", rigName: "r", runtime: "claude-code", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { windowsSampled: false, differsFrom: ["peer-b@r"], note: "false-sampled note" } },
  { seatSession: "seat-absent-differs@r", rigName: "r", runtime: "claude-code", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { differsFrom: ["peer-c@r", "peer-d@r"] } },
  { seatSession: "seat-withheld-differs@r", rigName: "r", runtime: "claude-code", configured: { source: "unknown", reason: "no registry row" },
    allowance: { linked: false, reason: "seat allowance reason" }, observed: { withheld: true, differsFrom: ["peer-e@r"], note: "withheld-differs note" } },
];
