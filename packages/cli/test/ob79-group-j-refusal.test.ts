import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pieceSha256 } from "../src/lib/walk-consumption.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type AnswerSpec = Answer | Answer[];

interface Fixtures {
  home: string;
  pieceFile: string;
}

interface GroupJRow {
  name: string;
  args: (f: Fixtures) => string[];
  target: string;
  /** Optional custom setup for multi-request routes (like walk or cross-host whoami). */
  configure: (responses: Record<string, AnswerSpec>, status: number, body: unknown, f: Fixtures) => void;
  forbiddenAfter?: string[];
  expectedPartial?: Record<string, unknown>;
}

const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

function simpleRow(
  name: string,
  args: (f: Fixtures) => string[],
  target: string,
  extra?: {
    prereqs?: Record<string, AnswerSpec>;
    forbiddenAfter?: string[];
    expectedPartial?: Record<string, unknown>;
  },
): GroupJRow {
  return {
    name,
    args,
    target,
    forbiddenAfter: extra?.forbiddenAfter,
    expectedPartial: extra?.expectedPartial,
    configure: (responses, status, body) => {
      if (extra?.prereqs) Object.assign(responses, extra.prereqs);
      responses[target] = { status, body };
    },
  };
}

const PIECE_CONTENT = "Walk piece one content.\n";
const POLL_RECORD_ROUTE = `GET /api/sessions/dev%40ob79/generation-record?sinceBytes=10&pieceSha256=${pieceSha256(PIECE_CONTENT)}`;

function seedWaveJFixtures(home: string, daemonUrl: string): Fixtures {
  const pieceFile = join(home, "piece-one.md");
  writeFileSync(pieceFile, PIECE_CONTENT, "utf8");
  writeFileSync(
    join(home, "hosts.yaml"),
    `hosts:\n  - id: remote-1\n    transport: http\n    url: ${daemonUrl}\n`,
    "utf8",
  );
  return { home, pieceFile };
}

const GROUP_J_ROWS: GroupJRow[] = [
  // telemetry.ts (1 call site across 3 subcommands)
  simpleRow("telemetry events", () => ["telemetry", "events"], "GET /api/telemetry/v1/events?"),
  simpleRow("telemetry transitions", () => ["telemetry", "transitions"], "GET /api/telemetry/v1/queue-transitions?"),
  simpleRow("telemetry tenures", () => ["telemetry", "tenures", "node-1"], "GET /api/telemetry/v1/nodes/node-1/tenures?"),

  // usage.ts (3 call sites)
  simpleRow("usage top", () => ["usage", "top"], "GET /api/telemetry/usage/top?window_hours=1"),
  simpleRow("usage cost", () => ["usage", "cost"], "GET /api/telemetry/usage/cost"),
  simpleRow("usage series", () => ["usage", "series"], "GET /api/telemetry/usage/series"),

  // view.ts (3 call sites)
  simpleRow("view list", () => ["view", "list"], "GET /api/views/list"),
  simpleRow("view show", () => ["view", "show", "recently-active"], "GET /api/views/recently-active?limit=100"),
  simpleRow(
    "view register",
    () => ["view", "register", "--name", "custom1", "--definition", "SELECT 1", "--session", "dev@ob79"],
    "POST /api/views/custom/register",
  ),

  // walk.ts (6 call sites across profile, pieces, send, pre-piece record, capture, submitOnly retry)
  simpleRow(
    "walk --through-profile refuses before send",
    () => ["walk", "dev@ob79", "--through-profile", "packs/demo", "--situation", "fresh", "--pace", "0ms"],
    "GET /api/context-packs/library/by-ref/profile?ref=packs%2Fdemo&situation=fresh&runtime=claude",
    { forbiddenAfter: ["POST /api/transport/send"] },
  ),
  simpleRow(
    "walk --through pack ref refuses before send",
    () => ["walk", "dev@ob79", "--through", "packs/demo", "--pace", "0ms"],
    "GET /api/context-packs/library/by-ref/pieces?ref=packs%2Fdemo",
    { forbiddenAfter: ["POST /api/transport/send"] },
  ),
  simpleRow(
    "walk primary send refusal",
    (f) => ["walk", "dev@ob79", "--through", f.pieceFile, "--pace", "0ms"],
    "POST /api/transport/send",
    {
      prereqs: {
        "GET /api/sessions/dev%40ob79/generation-record": { status: 404, body: { error: "no_record" } },
      },
    },
  ),
  {
    name: "walk preProbe initial generation-record refusal stops before send",
    args: (f) => ["walk", "dev@ob79", "--through", f.pieceFile, "--pace", "0ms"],
    target: "GET /api/sessions/dev%40ob79/generation-record",
    forbiddenAfter: ["POST /api/transport/send"],
    configure: (responses, status, body) => {
      responses["GET /api/sessions/dev%40ob79/generation-record"] = { status, body };
      responses["POST /api/transport/send"] = { status: 200, body: { ok: true } };
    },
  },
  {
    name: "walk pre-piece generation-record refusal stops before send",
    args: (f) => ["walk", "dev@ob79", "--through", f.pieceFile, "--pace", "0ms"],
    target: "GET /api/sessions/dev%40ob79/generation-record",
    forbiddenAfter: ["POST /api/transport/send"],
    configure: (responses, status, body) => {
      responses["GET /api/sessions/dev%40ob79/generation-record"] = [
        { status: 200, body: { generationId: "gen-1", totalBytes: 10 } },
        { status, body },
      ];
    },
  },
  {
    name: "walk pollConsumed generation-record refusal",
    args: (f) => [
      "walk", "dev@ob79", "--through", f.pieceFile,
      "--pace", "0ms", "--consume-timeout", "0ms", "--consume-poll", "0ms",
    ],
    target: POLL_RECORD_ROUTE,
    forbiddenAfter: ["POST /api/transport/capture"],
    configure: (responses, status, body) => {
      responses["GET /api/sessions/dev%40ob79/generation-record"] = {
        status: 200,
        body: { generationId: "gen-1", totalBytes: 10 },
      };
      responses["POST /api/transport/send"] = { status: 200, body: { ok: true } };
      responses[POLL_RECORD_ROUTE] = { status, body };
    },
  },
  {
    name: "walk capture refusal after consume timeout",
    args: (f) => [
      "walk", "dev@ob79", "--through", f.pieceFile,
      "--pace", "0ms", "--consume-timeout", "0ms", "--consume-poll", "0ms",
    ],
    target: "POST /api/transport/capture",
    configure: (responses, status, body) => {
      responses["GET /api/sessions/dev%40ob79/generation-record"] = {
        status: 200,
        body: { generationId: "gen-1", totalBytes: 10 },
      };
      responses[POLL_RECORD_ROUTE] = {
        status: 200,
        body: { generationId: "gen-1", totalBytes: 10, suffix: "" },
      };
      responses["POST /api/transport/send"] = { status: 200, body: { ok: true } };
      responses["POST /api/transport/capture"] = { status, body };
    },
  },
  {
    name: "walk submitOnly retry send refusal",
    args: (f) => [
      "walk", "dev@ob79", "--through", f.pieceFile,
      "--pace", "0ms", "--consume-timeout", "0ms", "--consume-poll", "0ms",
    ],
    target: "POST /api/transport/send",
    configure: (responses, status, body) => {
      responses["GET /api/sessions/dev%40ob79/generation-record"] = {
        status: 200,
        body: { generationId: "gen-1", totalBytes: 10 },
      };
      responses[POLL_RECORD_ROUTE] = {
        status: 200,
        body: { generationId: "gen-1", totalBytes: 10, suffix: "" },
      };
      responses["POST /api/transport/capture"] = {
        status: 200,
        body: { content: "[Pasted text #1 +1 lines]" },
      };
      responses["POST /api/transport/send"] = [
        { status: 200, body: { ok: true } },
        { status, body },
      ];
    },
  },

  // watchdog.ts (5 call sites)
  simpleRow(
    "watchdog register",
    () => [
      "watchdog", "register",
      "--policy", "context-usage-threshold",
      "--target-session", "dev@ob79",
      "--interval-seconds", "60",
      "--registered-by", "ob79@stub",
      "--threshold-bytes", "1000",
    ],
    "POST /api/watchdog/register",
  ),
  simpleRow("watchdog list", () => ["watchdog", "list"], "GET /api/watchdog/list"),
  simpleRow("watchdog show", () => ["watchdog", "show", "job-1"], "GET /api/watchdog/job-1"),
  simpleRow("watchdog status", () => ["watchdog", "status", "job-1"], "GET /api/watchdog/job-1/status"),
  simpleRow("watchdog stop", () => ["watchdog", "stop", "job-1", "--reason", "done"], "POST /api/watchdog/job-1/stop"),

  // whoami.ts (local + cross-host HTTP info & ps)
  simpleRow("whoami local", () => ["whoami"], "GET /api/whoami?sessionName=ob79%40stub&compact=1"),
  simpleRow(
    "whoami --host remote-1 (/api/info refuses before /api/ps)",
    () => ["whoami", "--host", "remote-1"],
    "GET /api/info",
    {
      forbiddenAfter: ["GET /api/ps"],
      expectedPartial: { cross_host: { host: "remote-1" } },
    },
  ),
  simpleRow(
    "whoami --host remote-1 (/api/ps refuses)",
    () => ["whoami", "--host", "remote-1"],
    "GET /api/ps",
    {
      prereqs: { "GET /api/info": { status: 200, body: { installRoot: "/opt/openrig" } } },
      expectedPartial: { cross_host: { host: "remote-1" } },
    },
  ),

  // workspace.ts (2 call sites)
  simpleRow("workspace validate", (f) => ["workspace", "validate", f.home], "POST /api/workspace/validate"),
  simpleRow("workspace doctor", () => ["workspace", "doctor"], "POST /api/workspace/doctor"),
];

describe("ob79.2 Wave J (Deferred Slice D Part 1): telemetry, usage, view, walk, watchdog, whoami, workspace", () => {
  it(
    "every Wave J --json action emits one JSON refusal document on stdout + hint on stderr for guided 200/201/307/403/503",
    async () => {
      const responses: Record<string, AnswerSpec> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      const fixtures = seedWaveJFixtures(daemon.home, daemon.url);
      try {
        for (const row of GROUP_J_ROWS) {
          for (const status of GUIDED_STATUSES) {
            for (const key of Object.keys(responses)) delete responses[key];
            daemon.requests.length = 0;
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            row.configure(responses, status, body, fixtures);

            const result = await daemon.run(row.args(fixtures));
            const seen = [...daemon.requests];
            const label = `${row.name} HTTP ${status}`;

            expect(seen, label).toContain(row.target);
            for (const forbidden of row.forbiddenAfter ?? []) {
              expect(seen, `${label} must not call ${forbidden}`).not.toContain(forbidden);
            }
            expect(result.exit, label).toBe(status >= 500 ? 2 : 1);
            expect(JSON.parse(result.stdout), label).toMatchObject({
              ...(row.expectedPartial ?? {}),
              ok: false,
              ...GUIDED_REFUSAL,
            });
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
    "whoami guided 404 skips identityRoutingHint (/healthz) in both --json and human mode, and --all-hosts refuses guided 2xx/3xx/4xx/5xx",
    async () => {
      const responses: Record<string, AnswerSpec> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      seedWaveJFixtures(daemon.home, daemon.url);
      try {
        // Local guided 404 must NOT trigger identityRoutingHint's extra GET /healthz
        for (const json of [true, false]) {
          for (const key of Object.keys(responses)) delete responses[key];
          responses["GET /api/whoami?sessionName=ob79%40stub&compact=1"] = { status: 404, body: GUIDED_REFUSAL };
          const before = daemon.requests.length;
          const result = await daemon.run(["whoami"], undefined, { json });
          const seen = daemon.requests.slice(before);
          const whoamiIdx = seen.indexOf("GET /api/whoami?sessionName=ob79%40stub&compact=1");
          expect(whoamiIdx).toBeGreaterThanOrEqual(0);
          expect(seen.slice(whoamiIdx + 1)).not.toContain("GET /healthz");
          expect(result.exit).toBe(1);
          expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          if (json) expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
          else expect(result.stdout.trim()).toBe("");
        }

        // Fan-out --all-hosts must never treat guided 200/201/307/403/503 on /api/info or /api/ps as ok:true
        for (const target of ["GET /api/info", "GET /api/ps"] as const) {
          for (const status of GUIDED_STATUSES) {
            for (const key of Object.keys(responses)) delete responses[key];
            daemon.requests.length = 0;
            if (target === "GET /api/ps") {
              responses["GET /api/info"] = { status: 200, body: { installRoot: "/opt/openrig" } };
            } else {
              responses["GET /api/ps"] = { status: 200, body: [] };
            }
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            responses[target] = { status, body };
            const result = await daemon.run(["whoami", "--all-hosts"]);
            const seen = [...daemon.requests];
            const label = `whoami --all-hosts ${target} HTTP ${status}`;
            expect(seen, label).toContain(target);
            if (target === "GET /api/info") {
              expect(seen, `${label} must not call GET /api/ps`).not.toContain("GET /api/ps");
            }
            expect(result.exit, label).toBe(3);
            const parsed: unknown = JSON.parse(result.stdout);
            expect(typeof parsed === "object" && parsed !== null && "hosts" in parsed && Array.isArray(parsed.hosts), label).toBe(true);
            const first: unknown = typeof parsed === "object" && parsed !== null && "hosts" in parsed && Array.isArray(parsed.hosts)
              ? parsed.hosts[0]
              : undefined;
            expect(first, label).toMatchObject({ host: "remote-1", ok: false });
            const errText = typeof first === "object" && first !== null && "error" in first && typeof first.error === "string"
              ? first.error
              : "";
            expect(errText, label).toContain(GUIDED_REFUSAL.what_to_do);
          }
        }
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );

  it(
    "positive controls: human-mode guided 403 prints what to do with empty stdout, and unguided 2xx JSON remains unchanged",
    async () => {
      const responses: Record<string, AnswerSpec> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      const fixtures = seedWaveJFixtures(daemon.home, daemon.url);
      try {
        const humanChecks: Array<{
          name: string;
          args: string[];
          target: string;
          prereqs?: Record<string, AnswerSpec>;
          forbiddenAfter?: string[];
        }> = [
          { name: "telemetry events human", args: ["telemetry", "events"], target: "GET /api/telemetry/v1/events?" },
          { name: "usage cost human", args: ["usage", "cost"], target: "GET /api/telemetry/usage/cost" },
          { name: "view list human", args: ["view", "list"], target: "GET /api/views/list" },
          {
            name: "walk preProbe human stops before send",
            args: ["walk", "dev@ob79", "--through", fixtures.pieceFile, "--pace", "0ms"],
            target: "GET /api/sessions/dev%40ob79/generation-record",
            prereqs: { "POST /api/transport/send": { status: 200, body: { ok: true } } },
            forbiddenAfter: ["POST /api/transport/send"],
          },
          {
            name: "walk send human",
            args: ["walk", "dev@ob79", "--through", fixtures.pieceFile, "--pace", "0ms"],
            target: "POST /api/transport/send",
            prereqs: { "GET /api/sessions/dev%40ob79/generation-record": { status: 404, body: { error: "no_record" } } },
          },
          { name: "watchdog list human", args: ["watchdog", "list"], target: "GET /api/watchdog/list" },
          { name: "whoami local human", args: ["whoami"], target: "GET /api/whoami?sessionName=ob79%40stub&compact=1" },
          { name: "workspace doctor human", args: ["workspace", "doctor"], target: "POST /api/workspace/doctor" },
        ];
        for (const check of humanChecks) {
          for (const key of Object.keys(responses)) delete responses[key];
          daemon.requests.length = 0;
          if (check.prereqs) Object.assign(responses, check.prereqs);
          responses[check.target] = { status: 403, body: GUIDED_REFUSAL };
          const r = await daemon.run(check.args, undefined, { json: false });
          for (const forbidden of check.forbiddenAfter ?? []) {
            expect(daemon.requests, `${check.name} must not call ${forbidden}`).not.toContain(forbidden);
          }
          expect(r.exit, check.name).toBe(1);
          expect(r.stdout.trim(), check.name).toBe("");
          expect(r.stderr, check.name).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        }

        // Unguided 2xx happy-path controls (+ unguided 404 preProbe still falls back to consumptionVerified: false)
        for (const key of Object.keys(responses)) delete responses[key];
        responses["GET /api/sessions/dev%40ob79/generation-record"] = { status: 404, body: { error: "no_record" } };
        responses["POST /api/transport/send"] = { status: 200, body: { ok: true } };
        const walkUnverified = await daemon.run(["walk", "dev@ob79", "--through", fixtures.pieceFile, "--pace", "0ms"]);
        expect(walkUnverified.exit).toBe(0);
        expect(JSON.parse(walkUnverified.stdout)).toMatchObject({ seat: "dev@ob79", pieces: 1, consumptionVerified: false });
        responses["GET /api/telemetry/usage/cost"] = { status: 200, body: { seats: [], note: "ok" } };
        const usageOk = await daemon.run(["usage", "cost"]);
        expect(usageOk.exit).toBe(0);
        expect(JSON.parse(usageOk.stdout)).toEqual({ seats: [], note: "ok" });

        responses["GET /api/views/list"] = { status: 200, body: { views: [] } };
        const viewOk = await daemon.run(["view", "list"]);
        expect(viewOk.exit).toBe(0);
        expect(JSON.parse(viewOk.stdout)).toEqual({ views: [] });

        responses["GET /api/watchdog/list"] = { status: 200, body: [] };
        const wdOk = await daemon.run(["watchdog", "list"]);
        expect(wdOk.exit).toBe(0);
        expect(JSON.parse(wdOk.stdout)).toEqual([]);

        responses["POST /api/workspace/validate"] = {
          status: 200,
          body: { root: fixtures.home, workspaceKind: null, totalFiles: 0, filesWithFrontmatter: 0, gapCount: 0, gaps: [] },
        };
        const wsOk = await daemon.run(["workspace", "validate", fixtures.home]);
        expect(wsOk.exit).toBe(0);
        expect(JSON.parse(wsOk.stdout)).toMatchObject({ gapCount: 0 });
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );
});
