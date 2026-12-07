import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addGitContext } from "../src/lib/context-git.js";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };
type GroupGRow = {
  name: string;
  args: (ctx: { home: string; status: number }) => string[];
  target: string;
  prereqs?: Record<string, Answer> | ((ctx: { home: string; status: number }) => Record<string, Answer>);
  refusalExitCode?: (status: number) => number;
  forbidAfterTarget?: string;
  expectPartial?: (doc: Record<string, unknown>, ctx: { home: string; status: number }) => void;
};

const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

const SAMPLE_IMAGE = {
  id: "agent-image:img:1",
  kind: "agent-image",
  name: "img",
  version: "1",
  runtime: "claude-code",
  sourceSeat: "dev@ob79",
  sourceSessionId: "sess-1",
  notes: null,
  createdAt: "2026-12-07T00:00:00Z",
  sourceType: "user_file",
  sourcePath: "/tmp/img",
  libraryRoot: "/tmp",
  relativePath: "img",
  updatedAt: "2026-12-07T00:00:00Z",
  manifestEstimatedTokens: 100,
  derivedEstimatedTokens: 100,
  files: [],
  sourceResumeToken: "tok-1",
  stats: { forkCount: 0, lastUsedAt: null, estimatedSizeBytes: 10, lineage: [] },
  lineage: [],
  pinned: false,
};

const SAMPLE_PACK = {
  id: "context-pack:demo:1",
  kind: "context-pack",
  name: "demo",
  version: "1",
  purpose: "Demo pack",
  taxonomy: "world",
  sourceType: "user_file",
  sourcePath: "/tmp/packs/demo",
  relativePath: "packs/demo",
  updatedAt: "2026-12-07T00:00:00Z",
  manifestEstimatedTokens: 50,
  derivedEstimatedTokens: 50,
  files: [],
};

const SAMPLE_RIGS = [
  { rigId: "rig-1", name: "rig-1" },
  { rigId: "rig-2", name: "rig-2" },
];

const SAMPLE_NODES_RIG1 = [
  {
    rigId: "rig-1",
    rigName: "rig-1",
    logicalId: "dev.impl",
    canonicalSessionName: "dev-impl@rig-1",
    runtime: "claude-code",
    sessionStatus: "running",
    startupStatus: "ready",
    tmuxAttachCommand: null,
    resumeCommand: null,
    contextUsage: {
      usedPercentage: 85,
      remainingPercentage: 15,
      contextWindowSize: 500_000,
      source: "statusline",
      availability: "fresh",
      sampledAt: "2026-12-07T00:00:00Z",
      fresh: true,
    },
  },
];

const BOOTSTRAP_EXIT = (status: number): number => (status >= 400 ? 2 : 1);
const STANDARD_EXIT = (status: number): number => (status >= 500 ? 2 : 1);

const GROUP_G_ROWS: GroupGRow[] = [
  // ---- agent-image.ts (10 call sites across 9 subcommands + both resolveImage branches) ----
  {
    name: "agent-image list",
    args: () => ["agent-image", "list"],
    target: "GET /api/agent-images/library",
  },
  {
    name: "agent-image show by-id",
    args: () => ["agent-image", "show", "agent-image:img:1"],
    target: "GET /api/agent-images/library/agent-image%3Aimg%3A1",
  },
  {
    name: "agent-image show by-name",
    args: () => ["agent-image", "show", "img"],
    target: "GET /api/agent-images/library",
  },
  {
    name: "agent-image preview",
    args: () => ["agent-image", "preview", "agent-image:img:1"],
    prereqs: { "GET /api/agent-images/library/agent-image%3Aimg%3A1": { status: 200, body: SAMPLE_IMAGE } },
    target: "GET /api/agent-images/library/agent-image%3Aimg%3A1/preview",
  },
  {
    name: "agent-image create",
    args: () => ["agent-image", "create", "dev@ob79", "--name", "img"],
    target: "POST /api/agent-images/snapshot",
  },
  {
    name: "agent-image delete",
    args: () => ["agent-image", "delete", "agent-image:img:1"],
    prereqs: { "GET /api/agent-images/library/agent-image%3Aimg%3A1": { status: 200, body: SAMPLE_IMAGE } },
    target: "DELETE /api/agent-images/library/agent-image%3Aimg%3A1",
  },
  {
    name: "agent-image pin",
    args: () => ["agent-image", "pin", "agent-image:img:1"],
    prereqs: { "GET /api/agent-images/library/agent-image%3Aimg%3A1": { status: 200, body: SAMPLE_IMAGE } },
    target: "POST /api/agent-images/library/agent-image%3Aimg%3A1/pin",
  },
  {
    name: "agent-image unpin",
    args: () => ["agent-image", "unpin", "agent-image:img:1"],
    prereqs: { "GET /api/agent-images/library/agent-image%3Aimg%3A1": { status: 200, body: SAMPLE_IMAGE } },
    target: "POST /api/agent-images/library/agent-image%3Aimg%3A1/unpin",
  },
  {
    name: "agent-image prune",
    args: () => ["agent-image", "prune", "--dry-run"],
    target: "POST /api/agent-images/prune",
  },
  {
    name: "agent-image sync",
    args: () => ["agent-image", "sync"],
    target: "POST /api/agent-images/library/sync",
  },

  // ---- bootstrap.ts (6 paths: library lookup + plan/apply x spec/bundle) ----
  {
    name: "bootstrap library name apply stops on library refusal",
    args: () => ["bootstrap", "starter"],
    target: "GET /api/specs/library",
    prereqs: { "POST /api/bootstrap/apply": { status: 200, body: { status: "completed", stages: [] } } },
    forbidAfterTarget: "POST /api/bootstrap/apply",
    refusalExitCode: BOOTSTRAP_EXIT,
  },
  {
    name: "bootstrap library name --plan stops on library refusal",
    args: () => ["bootstrap", "starter", "--plan"],
    target: "GET /api/specs/library",
    prereqs: { "POST /api/bootstrap/plan": { status: 200, body: { stages: [], actionKeys: [] } } },
    forbidAfterTarget: "POST /api/bootstrap/plan",
    refusalExitCode: BOOTSTRAP_EXIT,
  },
  {
    name: "bootstrap --plan spec",
    args: ({ home }) => ["bootstrap", join(home, "rig.yaml"), "--plan"],
    target: "POST /api/bootstrap/plan",
    refusalExitCode: BOOTSTRAP_EXIT,
  },
  {
    name: "bootstrap apply spec",
    args: ({ home }) => ["bootstrap", join(home, "rig.yaml")],
    target: "POST /api/bootstrap/apply",
    refusalExitCode: BOOTSTRAP_EXIT,
  },
  {
    name: "bootstrap --plan bundle",
    args: ({ home }) => ["bootstrap", join(home, "demo.rigbundle"), "--plan"],
    target: "POST /api/bundles/install",
    refusalExitCode: BOOTSTRAP_EXIT,
  },
  {
    name: "bootstrap apply bundle",
    args: ({ home }) => ["bootstrap", join(home, "demo.rigbundle")],
    target: "POST /api/bundles/install",
    refusalExitCode: BOOTSTRAP_EXIT,
  },

  // ---- bundle.ts (5 daemon request sites + install inspect-refusal guard) ----
  {
    name: "bundle create",
    args: ({ home }) => ["bundle", "create", join(home, "rig.yaml"), "-o", join(home, "out.rigbundle")],
    target: "POST /api/bundles/create",
  },
  {
    name: "bundle inspect",
    args: ({ home }) => ["bundle", "inspect", join(home, "demo.rigbundle")],
    target: "POST /api/bundles/inspect",
  },
  {
    name: "bundle install stops on inspect refusal",
    args: ({ home }) => ["bundle", "install", join(home, "demo.rigbundle")],
    target: "POST /api/bundles/inspect",
    forbidAfterTarget: "POST /api/bundles/install",
  },
  {
    name: "bundle install",
    args: ({ home }) => ["bundle", "install", join(home, "demo.rigbundle")],
    prereqs: { "POST /api/bundles/inspect": { status: 200, body: { digestValid: true, integrityResult: { passed: true } } } },
    target: "POST /api/bundles/install",
  },
  {
    name: "bundle history",
    args: () => ["bundle", "history"],
    target: "GET /api/bundles/history",
  },

  // ---- compact-plan.ts (4 paths: /api/ps, --refresh, single --rig, fleet partial refusal) ----
  {
    name: "compact-plan /api/ps",
    args: () => ["compact-plan"],
    target: "GET /api/ps",
  },
  {
    name: "compact-plan --refresh",
    args: () => ["compact-plan", "--rig", "rig-1", "--refresh"],
    prereqs: { "GET /api/ps": { status: 200, body: SAMPLE_RIGS } },
    target: "GET /api/rigs/rig-1/nodes?refresh=true",
  },
  {
    name: "compact-plan --rig nodes",
    args: () => ["compact-plan", "--rig", "rig-1"],
    prereqs: { "GET /api/ps": { status: 200, body: SAMPLE_RIGS } },
    target: "GET /api/rigs/rig-1/nodes",
  },
  {
    name: "compact-plan fleet partial refusal",
    args: () => ["compact-plan"],
    prereqs: {
      "GET /api/ps": { status: 200, body: SAMPLE_RIGS },
      "GET /api/rigs/rig-1/nodes": { status: 200, body: SAMPLE_NODES_RIG1 },
    },
    target: "GET /api/rigs/rig-2/nodes",
    expectPartial: (doc) => {
      expect(Array.isArray(doc["candidates"])).toBe(true);
      expect(Array.isArray(doc["incompleteRigs"])).toBe(true);
    },
  },

  // ---- context.ts (13 call sites across list/show/preview/get/profile/sync/add/source/rm) ----
  {
    name: "context list",
    args: () => ["context", "list"],
    target: "GET /api/context-packs/library",
  },
  {
    name: "context show by-ref",
    args: () => ["context", "show", "packs/demo"],
    target: "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo",
  },
  {
    name: "context show by-name",
    args: () => ["context", "show", "demo"],
    target: "GET /api/context-packs/library",
  },
  {
    name: "context preview",
    args: () => ["context", "preview", "packs/demo"],
    prereqs: { "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo": { status: 200, body: SAMPLE_PACK } },
    target: "GET /api/context-packs/library/by-ref/preview?ref=packs%2Fdemo",
  },
  {
    name: "context get #fragment",
    args: () => ["context", "get", "packs/demo/README.md#intro"],
    target: "GET /api/context-packs/library/resolve-address?address=packs%2Fdemo%2FREADME.md%23intro",
  },
  {
    name: "context get by-ref stops before fallback",
    args: () => ["context", "get", "packs/demo"],
    target: "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo",
    forbidAfterTarget: "GET /api/context-packs/library/resolve-address?address=packs%2Fdemo",
  },
  {
    name: "context get fallback resolve-address",
    args: () => ["context", "get", "packs/demo/README.md"],
    prereqs: { "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo%2FREADME.md": { status: 404, body: { error: "not_found" } } },
    target: "GET /api/context-packs/library/resolve-address?address=packs%2Fdemo%2FREADME.md",
  },
  {
    name: "context get preview",
    args: () => ["context", "get", "packs/demo"],
    prereqs: { "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo": { status: 200, body: SAMPLE_PACK } },
    target: "GET /api/context-packs/library/by-ref/preview?ref=packs%2Fdemo",
  },
  {
    name: "context profile",
    args: () => ["context", "profile", "packs/demo", "--situation", "fresh", "--runtime", "claude-code"],
    prereqs: { "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo": { status: 200, body: SAMPLE_PACK } },
    target: "GET /api/context-packs/library/by-ref/profile?ref=packs%2Fdemo&situation=fresh&runtime=claude",
  },
  {
    name: "context sync",
    args: () => ["context", "sync"],
    target: "POST /api/context-packs/library/sync",
  },
  {
    name: "context add preserves installedAt on sync refusal",
    args: ({ home, status }) => ["context", "add", join(home, "src-pack"), "--name", `pack-${status}`],
    target: "POST /api/context-packs/library/sync",
    expectPartial: (doc, { status }) => {
      expect(String(doc["installedAt"])).toContain(`pack-${status}`);
    },
  },
  {
    name: "context source inspect",
    args: () => ["context", "source", "inspect", "packs/demo"],
    target: "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo",
  },
  {
    name: "context source update",
    args: () => ["context", "source", "update", "packs/demo"],
    target: "GET /api/context-packs/library/by-ref?ref=packs%2Fdemo",
  },
  {
    name: "context source update preserves updated/sourcePath/result on sync refusal",
    args: () => ["context", "source", "update", "packs/guide"],
    prereqs: ({ home }) => ({
      "GET /api/context-packs/library/by-ref?ref=packs%2Fguide": {
        status: 200,
        body: {
          ...SAMPLE_PACK,
          id: "context-pack:guide:1",
          name: "guide",
          relativePath: "packs/guide",
          sourcePath: join(home, "git-context", "packs/guide"),
        },
      },
    }),
    target: "POST /api/context-packs/library/sync",
    expectPartial: (doc, { home }) => {
      expect(doc["updated"]).toBe(true);
      expect(doc["sourcePath"]).toBe(join(home, "git-context", "packs/guide"));
      expect(typeof doc["result"]).toBe("object");
      expect(doc["result"]).not.toBeNull();
    },
  },
  {
    name: "context rm",
    args: () => ["context", "rm", "packs/demo"],
    target: "DELETE /api/context-packs/library/by-ref?ref=packs%2Fdemo",
  },

  // ---- db.ts (1 call site) ----
  {
    name: "db prune --dry-run",
    args: () => ["db", "prune", "--dry-run"],
    target: "GET /api/db/prune/dry-run",
  },
];

async function seedPackFixture(home: string): Promise<void> {
  const srcPack = join(home, "src-pack");
  await mkdir(srcPack, { recursive: true });
  await writeFile(
    join(srcPack, "manifest.yaml"),
    "schema: openrig.context-pack/v1\nname: demo\nversion: '1'\ntaxonomy: world\nfiles:\n  - path: README.md\n    role: guide\n",
  );
  await writeFile(join(srcPack, "README.md"), "# Demo\n");
  await writeFile(join(home, "rig.yaml"), "name: demo\n");
  await writeFile(join(home, "demo.rigbundle"), "stub\n");

  // Seed a clean local Git-backed context pack so `rig context source update` reaches POST /api/context-packs/library/sync.
  const upstream = join(home, "git-upstream");
  const packDir = join(upstream, ".openrig", "context-packs", "guide");
  await mkdir(packDir, { recursive: true });
  await writeFile(
    join(packDir, "manifest.yaml"),
    "name: guide\nversion: 1\ntaxonomy: world\nfiles:\n  - path: guide.md\n    role: reference\n",
  );
  await writeFile(join(packDir, "guide.md"), "Revision A\n");
  const git = (cwd: string, ...args: string[]) => {
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };
  git(upstream, "init", "-b", "main");
  git(upstream, "add", ".");
  git(upstream, "-c", "user.name=Wave G Test", "-c", "user.email=waveg@example.invalid", "commit", "-m", "A");
  const gitRoot = join(home, "git-context");
  const added = addGitContext(upstream, { name: "packs/guide" }, gitRoot);
  git(added.selected.checkout, "config", "user.name", "Wave G Test");
  git(added.selected.checkout, "config", "user.email", "waveg@example.invalid");
  await writeFile(join(home, "config.json"), JSON.stringify({ context: { root: gitRoot } }));
}

describe("ob79.2 Wave G: agent-image, bootstrap, bundle, compact-plan, context, db --json guided refusal contract", () => {
  it(
    "every Wave G --json command emits one JSON refusal document on stdout + hint on stderr for guided 200/201/307/403/503",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        await seedPackFixture(daemon.home);
        for (const row of GROUP_G_ROWS) {
          for (const status of GUIDED_STATUSES) {
            for (const key of Object.keys(responses)) delete responses[key];
            const ctx = { home: daemon.home, status };
            if (row.prereqs) {
              Object.assign(responses, typeof row.prereqs === "function" ? row.prereqs(ctx) : row.prereqs);
            }
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            responses[row.target] = { status, body };
            const beforeCount = daemon.requests.length;
            const result = await daemon.run(row.args(ctx));
            const seen = daemon.requests.slice(beforeCount);
            const label = `${row.name} HTTP ${status}`;
            expect(seen, label).toContain(row.target);
            if (row.forbidAfterTarget) {
              expect(seen, label).not.toContain(row.forbidAfterTarget);
            }
            const expectedExit = (row.refusalExitCode ?? STANDARD_EXIT)(status);
            expect(result.exit, label).toBe(expectedExit);
            const doc: unknown = JSON.parse(result.stdout);
            expect(doc, label).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
            if (row.expectPartial && typeof doc === "object" && doc !== null && !Array.isArray(doc)) {
              row.expectPartial(Object.fromEntries(Object.entries(doc)), ctx);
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
    "keeps unguided 2xx JSON output unchanged and preserves human-mode refusal hints without JSON stdout across all 6 families",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        await seedPackFixture(daemon.home);
        const okControls: Array<{ name: string; args: string[]; target: string; body: unknown; assertOk: (parsed: unknown) => void }> = [
          {
            name: "agent-image list ok",
            args: ["agent-image", "list"],
            target: "GET /api/agent-images/library",
            body: [SAMPLE_IMAGE],
            assertOk: (parsed) => { expect(Array.isArray(parsed)).toBe(true); },
          },
          {
            name: "bootstrap --plan ok",
            args: ["bootstrap", join(daemon.home, "rig.yaml"), "--plan"],
            target: "POST /api/bootstrap/plan",
            body: { stages: [], actionKeys: [] },
            assertOk: (parsed) => { expect(parsed).toEqual({ stages: [], actionKeys: [] }); },
          },
          {
            name: "bundle history ok",
            args: ["bundle", "history"],
            target: "GET /api/bundles/history",
            body: { records: [] },
            assertOk: (parsed) => { expect(parsed).toEqual({ records: [] }); },
          },
          {
            name: "compact-plan ok",
            args: ["compact-plan"],
            target: "GET /api/ps",
            body: [],
            assertOk: (parsed) => { expect(parsed).toMatchObject({ incompleteRigs: [], recommendedOrder: [] }); },
          },
          {
            name: "context list ok",
            args: ["context", "list"],
            target: "GET /api/context-packs/library",
            body: [SAMPLE_PACK],
            assertOk: (parsed) => { expect(Array.isArray(parsed)).toBe(true); },
          },
          {
            name: "db prune --dry-run ok",
            args: ["db", "prune", "--dry-run"],
            target: "GET /api/db/prune/dry-run",
            body: {
              ok: true,
              dryRun: true,
              evaluatedAt: "2026-12-07T00:00:00Z",
              lanesEnabled: {},
              cutoffs: {},
              counts: {
                queueTransitions: { total: 0, prunable: 0 },
                watchdogHistory: { total: 0, prunable: 0 },
                watchdogQuietSkips: { total: 0, prunable: 0 },
                usageSamples: { total: 0, prunable: 0 },
                eventsAgentActivity: { total: 0, prunable: 0 },
                eventsOtherEphemeral: { total: 0, prunable: 0 },
              },
            },
            assertOk: (parsed) => { expect(parsed).toMatchObject({ ok: true, dryRun: true }); },
          },
        ];

        for (const control of okControls) {
          for (const key of Object.keys(responses)) delete responses[key];
          responses[control.target] = { status: 200, body: control.body };
          const result = await daemon.run(control.args);
          expect(result.exit, control.name).toBe(0);
          control.assertOk(JSON.parse(result.stdout));
          expect(result.stderr, control.name).not.toContain("what to do:");
        }

        const humanControls: Array<{
          name: string;
          args: string[];
          target: string;
          prereqs?: Record<string, Answer>;
          forbidAfterTarget?: string;
          expectedExit: number;
        }> = [
          { name: "agent-image list human", args: ["agent-image", "list"], target: "GET /api/agent-images/library", expectedExit: 1 },
          {
            name: "bootstrap library name human",
            args: ["bootstrap", "starter"],
            target: "GET /api/specs/library",
            prereqs: { "POST /api/bootstrap/apply": { status: 200, body: { status: "completed", stages: [] } } },
            forbidAfterTarget: "POST /api/bootstrap/apply",
            expectedExit: 2,
          },
          { name: "bootstrap --plan human", args: ["bootstrap", join(daemon.home, "rig.yaml"), "--plan"], target: "POST /api/bootstrap/plan", expectedExit: 2 },
          { name: "bundle history human", args: ["bundle", "history"], target: "GET /api/bundles/history", expectedExit: 2 },
          { name: "compact-plan human", args: ["compact-plan"], target: "GET /api/ps", expectedExit: 1 },
          { name: "context list human", args: ["context", "list"], target: "GET /api/context-packs/library", expectedExit: 1 },
          {
            name: "context source update sync human",
            args: ["context", "source", "update", "packs/guide"],
            target: "POST /api/context-packs/library/sync",
            prereqs: {
              "GET /api/context-packs/library/by-ref?ref=packs%2Fguide": {
                status: 200,
                body: {
                  ...SAMPLE_PACK,
                  id: "context-pack:guide:1",
                  name: "guide",
                  relativePath: "packs/guide",
                  sourcePath: join(daemon.home, "git-context", "packs/guide"),
                },
              },
            },
            expectedExit: 1,
          },
          { name: "db prune human", args: ["db", "prune", "--dry-run"], target: "GET /api/db/prune/dry-run", expectedExit: 1 },
        ];

        for (const control of humanControls) {
          for (const key of Object.keys(responses)) delete responses[key];
          if (control.prereqs) Object.assign(responses, control.prereqs);
          responses[control.target] = { status: 403, body: GUIDED_REFUSAL };
          const beforeCount = daemon.requests.length;
          const result = await daemon.run(control.args, undefined, { json: false });
          const seen = daemon.requests.slice(beforeCount);
          expect(seen, control.name).toContain(control.target);
          if (control.forbidAfterTarget) {
            expect(seen, control.name).not.toContain(control.forbidAfterTarget);
          }
          expect(result.exit, control.name).toBe(control.expectedExit);
          expect(result.stdout.trim(), control.name).toBe("");
          expect(result.stderr, control.name).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        }
      } finally {
        await daemon.close();
      }
    },
    120_000,
  );
});
