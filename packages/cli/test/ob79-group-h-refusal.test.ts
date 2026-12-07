import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addHumanFragment } from "@openrig/daemon/gateway-human-registry";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type GroupHRow = {
  name: string;
  args: (home: string) => string[];
  target: string;
  prereqs?: Record<string, Answer>;
  forbidAfterTarget?: string;
  expectPartial?: (doc: Record<string, unknown>) => void;
};

const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

const RIG_SUMMARY = [{ id: "rig-1", name: "rig-1" }];
const SAMPLE_PLUGIN = {
  id: "demo",
  name: "demo",
  version: "1.0.0",
  description: null,
  source: "vendored",
  sourceLabel: "vendored",
  runtimes: ["claude"],
  path: "/tmp/demo",
  lastSeenAt: null,
};

const GROUP_H_ROWS: GroupHRow[] = [
  // ---- env.ts (2 --json daemon request sites) ----
  {
    name: "env status resolves rig",
    args: () => ["env", "status", "rig-1"],
    target: "GET /api/rigs/summary",
    forbidAfterTarget: "GET /api/rigs/rig-1/env",
  },
  {
    name: "env status reads env",
    args: () => ["env", "status", "rig-1"],
    prereqs: { "GET /api/rigs/summary": { status: 200, body: RIG_SUMMARY } },
    target: "GET /api/rigs/rig-1/env",
  },

  // ---- gateway.ts (2 --json daemon readiness call sites) ----
  {
    name: "gateway human list",
    args: () => ["gateway", "human", "list"],
    target: "GET /api/gateway/human/mike/readiness",
    expectPartial: (doc) => {
      expect(Array.isArray(doc["humans"])).toBe(true);
    },
  },
  {
    name: "gateway human show",
    args: () => ["gateway", "human", "show", "mike"],
    target: "GET /api/gateway/human/mike/readiness",
    expectPartial: (doc) => {
      expect(typeof doc["record"]).toBe("object");
    },
  },

  // ---- health.ts (10 --json routes across self/list/explain/policy/checkpoint/diagnose/diagnosis/*) ----
  {
    name: "health self identity",
    args: () => ["health"],
    target: "GET /api/whoami?sessionName=ob79%40stub&compact=1",
    forbidAfterTarget: "GET /api/health?scope_type=seat&scope_id=node-1&limit=100",
  },
  {
    name: "health list --seat",
    args: () => ["health", "--seat", "node-1"],
    target: "GET /api/health?scope_type=seat&scope_id=node-1&limit=100",
  },
  {
    name: "health explain",
    args: () => ["health", "explain", "finding-1"],
    target: "GET /api/health/finding-1",
  },
  {
    name: "health policy",
    args: () => ["health", "policy"],
    target: "GET /api/health-diagnosis/policy",
  },
  {
    name: "health checkpoint",
    args: () => ["health", "checkpoint"],
    target: "GET /api/health-diagnosis/checkpoints",
  },
  {
    name: "health diagnose",
    args: () => ["health", "diagnose"],
    target: "POST /api/health-diagnosis/evaluate",
  },
  {
    name: "health diagnosis list",
    args: () => ["health", "diagnosis", "list"],
    target: "GET /api/health-diagnosis",
  },
  {
    name: "health diagnosis show",
    args: () => ["health", "diagnosis", "show", "q-1"],
    target: "GET /api/health-diagnosis/q-1",
  },
  {
    name: "health diagnosis record",
    args: (home) => ["health", "diagnosis", "record", "q-1", "--file", join(home, "disposition.json")],
    target: "POST /api/health-diagnosis/q-1/disposition",
  },
  {
    name: "health diagnosis notify",
    args: () => ["health", "diagnosis", "notify", "q-1"],
    target: "POST /api/health-diagnosis/q-1/notify",
  },

  // ---- plugin.ts (3 --json daemon call sites) ----
  {
    name: "plugin list",
    args: () => ["plugin", "list"],
    target: "GET /api/plugins",
  },
  {
    name: "plugin show",
    args: () => ["plugin", "show", "demo"],
    target: "GET /api/plugins/demo",
  },
  {
    name: "plugin used-by",
    args: () => ["plugin", "used-by", "demo"],
    target: "GET /api/plugins/demo/used-by",
  },

  // ---- provider.ts (9 --json daemon call sites) ----
  {
    name: "provider status",
    args: () => ["provider", "status"],
    target: "GET /api/provider/status",
  },
  {
    name: "provider status --refresh stops on guided refusal",
    args: () => ["provider", "status", "--refresh", "--provider", "codex"],
    target: "POST /api/provider/usage/refresh",
    forbidAfterTarget: "GET /api/provider/status",
  },
  {
    name: "provider status --all-hosts",
    args: () => ["provider", "status", "--all-hosts"],
    target: "GET /api/provider/usage/hosts",
  },
  {
    name: "provider status --all-hosts --refresh",
    args: () => ["provider", "status", "--all-hosts", "--refresh", "--provider", "codex"],
    target: "POST /api/provider/usage/hosts/refresh",
  },
  {
    name: "provider accounts",
    args: () => ["provider", "accounts"],
    target: "GET /api/provider/accounts",
  },
  {
    name: "provider bindings",
    args: () => ["provider", "bindings"],
    target: "GET /api/provider/bindings",
  },
  {
    name: "provider signals",
    args: () => ["provider", "signals"],
    target: "GET /api/provider/signals",
  },
  {
    name: "provider precheck",
    args: () => ["provider", "precheck", "--seat", "dev@ob79", "--to-account", "work"],
    target: "GET /api/provider/precheck?seat=dev%40ob79&toAccount=work",
  },
  {
    name: "provider switch",
    args: () => ["provider", "switch", "--seat", "dev@ob79", "--to-account", "work"],
    target: "POST /api/provider/switch",
  },
];

async function seedWaveHFixtures(home: string): Promise<void> {
  const added = addHumanFragment({
    entityId: "mike",
    class: "human",
    displayName: "Mike",
    address: "mike@external",
    connectorBindings: [{ kind: "slack", connectorRef: "main", secretsRef: "vault://slack/mike", role: "primary" }],
    prefs: { deliveryClass: "B" },
  }, home);
  if (!added.ok) throw new Error(`seed human failed: ${added.error}`);
  await writeFile(
    join(home, "disposition.json"),
    JSON.stringify({ verdict: "benign", causalStart: null, steering: "none", uncertainty: "low", evidenceRefs: [] }),
  );
}

describe("ob79.2 Wave H: env, gateway, health, plugin, provider --json guided refusal contract", () => {
  it(
    "every Wave H --json command emits one JSON refusal document on stdout + hint on stderr for guided 200/201/307/403/503",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        await seedWaveHFixtures(daemon.home);
        for (const row of GROUP_H_ROWS) {
          for (const status of GUIDED_STATUSES) {
            for (const key of Object.keys(responses)) delete responses[key];
            if (row.prereqs) Object.assign(responses, row.prereqs);
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            responses[row.target] = { status, body };
            const beforeCount = daemon.requests.length;
            const result = await daemon.run(row.args(daemon.home));
            const seen = daemon.requests.slice(beforeCount);
            const label = `${row.name} HTTP ${status}`;
            expect(seen, label).toContain(row.target);
            if (row.forbidAfterTarget) {
              expect(seen, label).not.toContain(row.forbidAfterTarget);
            }
            expect(result.exit, label).toBe(status >= 500 ? 2 : 1);
            const doc: unknown = JSON.parse(result.stdout);
            expect(doc, label).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
            if (row.expectPartial && typeof doc === "object" && doc !== null && !Array.isArray(doc)) {
              row.expectPartial(Object.fromEntries(Object.entries(doc)));
            }
            expect(result.stderr, label).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          }
        }
      } finally {
        await daemon.close();
      }
    },
    240_000,
  );

  it(
    "keeps unguided 2xx JSON output unchanged and preserves human-mode refusal hints without JSON stdout across all 5 families",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        await seedWaveHFixtures(daemon.home);
        const okControls: Array<{
          name: string;
          args: string[];
          prereqs?: Record<string, Answer>;
          target: string;
          body: unknown;
          assertOk: (parsed: unknown) => void;
        }> = [
          {
            name: "env status ok",
            args: ["env", "status", "rig-1"],
            prereqs: { "GET /api/rigs/summary": { status: 200, body: RIG_SUMMARY } },
            target: "GET /api/rigs/rig-1/env",
            body: { hasServices: false },
            assertOk: (parsed) => { expect(parsed).toEqual({ hasServices: false }); },
          },
          {
            name: "gateway human list ok",
            args: ["gateway", "human", "list"],
            target: "GET /api/gateway/human/mike/readiness",
            body: {
              ok: true,
              readiness: { state: "ready", configured: true, enabled: true, active: true, ready: true, reason: "ok", nextAction: null },
            },
            assertOk: (parsed) => { expect(parsed).toMatchObject({ ok: true }); },
          },
          {
            name: "health list ok",
            args: ["health", "--seat", "node-1"],
            target: "GET /api/health?scope_type=seat&scope_id=node-1&limit=100",
            body: { evaluatedAt: "2026-12-07T00:00:00Z", total: 0, limit: 100, truncated: false, records: [] },
            assertOk: (parsed) => { expect(parsed).toMatchObject({ total: 0, records: [] }); },
          },
          {
            name: "plugin list ok",
            args: ["plugin", "list"],
            target: "GET /api/plugins",
            body: [SAMPLE_PLUGIN],
            assertOk: (parsed) => { expect(Array.isArray(parsed)).toBe(true); },
          },
          {
            name: "provider status ok",
            args: ["provider", "status"],
            target: "GET /api/provider/status",
            body: { accounts: [], bindings: [], signals: [], asOf: "2026-12-07T00:00:00Z" },
            assertOk: (parsed) => { expect(parsed).toMatchObject({ accounts: [], bindings: [], signals: [] }); },
          },
        ];

        for (const control of okControls) {
          for (const key of Object.keys(responses)) delete responses[key];
          if (control.prereqs) Object.assign(responses, control.prereqs);
          responses[control.target] = { status: 200, body: control.body };
          const result = await daemon.run(control.args);
          expect(result.exit, control.name).toBe(0);
          control.assertOk(JSON.parse(result.stdout));
          expect(result.stderr, control.name).not.toContain("what to do:");
        }

        const humanControls: Array<{ name: string; args: string[]; target: string }> = [
          { name: "env status human", args: ["env", "status", "rig-1"], target: "GET /api/rigs/summary" },
          { name: "gateway human list human", args: ["gateway", "human", "list"], target: "GET /api/gateway/human/mike/readiness" },
          { name: "health --seat human", args: ["health", "--seat", "node-1"], target: "GET /api/health?scope_type=seat&scope_id=node-1&limit=100" },
          { name: "plugin list human", args: ["plugin", "list"], target: "GET /api/plugins" },
          { name: "provider status human", args: ["provider", "status"], target: "GET /api/provider/status" },
        ];

        for (const control of humanControls) {
          for (const key of Object.keys(responses)) delete responses[key];
          responses[control.target] = { status: 403, body: GUIDED_REFUSAL };
          const result = await daemon.run(control.args, undefined, { json: false });
          expect(result.exit, control.name).toBe(1);
          expect(result.stdout.trim(), control.name).toBe("");
          expect(result.stderr, control.name).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        }
      } finally {
        await daemon.close();
      }
    },
    120_000,
  );

  it(
    "N1: bare provider status --refresh does not dismiss a guided 400/404 Claude refusal as not applicable",
    async () => {
      const daemon = await guidedRefusalDaemon();
      let claudeStatus = 404;
      const requests: string[] = [];
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          requests.push(`${req.method} ${req.url}`);
          if (req.url === "/healthz") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (req.method === "POST" && req.url === "/api/provider/usage/refresh") {
            const parsed: unknown = raw ? JSON.parse(raw) : {};
            const provider = typeof parsed === "object" && parsed !== null && "provider" in parsed ? parsed.provider : undefined;
            if (provider === "claude") {
              res.writeHead(claudeStatus, { "content-type": "application/json" });
              res.end(JSON.stringify(GUIDED_REFUSAL));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ refresh: { outcome: "ok" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ accounts: [], bindings: [], signals: [], asOf: "2026-12-07T00:00:00Z" }));
        });
      });
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected loopback listener");
      const url = `http://127.0.0.1:${address.port}`;
      try {
        for (const status of [400, 404] as const) {
          claudeStatus = status;
          const before = requests.length;
          const result = await daemon.run(["provider", "status", "--refresh"], undefined, { env: { OPENRIG_URL: url } });
          const seen = requests.slice(before);
          const label = `bare provider status --refresh claude guided ${status}`;
          expect(seen, label).toContain("POST /api/provider/usage/refresh");
          expect(seen, label).not.toContain("GET /api/provider/status");
          expect(result.exit, label).toBe(1);
          expect(JSON.parse(result.stdout), label).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
          expect(result.stderr, label).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          expect(result.stderr, label).not.toContain("no Claude usage refresh");
        }
      } finally {
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
        await daemon.close();
      }
    },
    30_000,
  );

  it(
    "N2: human-mode health emits a guided whoami 404 refusal without calling identityRoutingHint (/healthz)",
    async () => {
      const responses: Record<string, Answer> = {
        "GET /api/whoami?sessionName=ob79%40stub&compact=1": { status: 404, body: GUIDED_REFUSAL },
      };
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        const before = daemon.requests.length;
        const result = await daemon.run(["health"], undefined, { json: false });
        const seen = daemon.requests.slice(before);
        const whoamiIndex = seen.indexOf("GET /api/whoami?sessionName=ob79%40stub&compact=1");
        expect(whoamiIndex).toBeGreaterThanOrEqual(0);
        expect(seen.slice(whoamiIndex + 1)).not.toContain("GET /healthz");
        expect(seen).not.toContain("GET /api/health");
        expect(result.exit).toBe(1);
        expect(result.stdout.trim()).toBe("");
        expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
      } finally {
        await daemon.close();
      }
    },
    30_000,
  );
});
