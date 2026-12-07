import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

type Answer = { status: number; body: unknown };

interface GroupIRow {
  name: string;
  args: (fixtures: Fixtures, status: number) => string[];
  target: string;
  setup?: (responses: Record<string, Answer>, fixtures: Fixtures, status: number) => void;
  /** Routes that must NOT be called once `target` returns a guided refusal. */
  forbiddenAfter?: string[];
  /** Optional partial keys that must survive in the JSON refusal document. */
  expectedPartial?: (fixtures: Fixtures, status: number) => Record<string, unknown>;
  /** Optional filesystem check after the refusal completes. */
  verifyAfter?: (fixtures: Fixtures, status: number, label: string) => void;
}

interface Fixtures {
  home: string;
  specFile: string;
  scopeWorkspace: string;
  userSpecsRoot: string;
}

const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

const RIG_SUMMARY_OK: Answer = {
  status: 200,
  body: [{ id: "rig-1", name: "my-rig", archivedAt: null, lifecycleState: "running" }],
};

const LIBRARY_OK: Answer = {
  status: 200,
  body: [
    {
      id: "spec-1",
      kind: "rig",
      name: "demo",
      version: "0.1.0",
      sourceType: "user",
      sourcePath: "/tmp/demo.yaml",
      relativePath: "demo.yaml",
      updatedAt: "2026-12-07T00:00:00.000Z",
    },
  ],
};

function createFixtures(home: string): Fixtures {
  const specFile = join(home, "demo-rig.yaml");
  writeFileSync(specFile, "name: demo-rig\nversion: 0.1.0\n", "utf8");
  for (const status of GUIDED_STATUSES) {
    writeFileSync(join(home, `demo-rig-review-${status}.yaml`), "name: demo-rig\nversion: 0.1.0\n", "utf8");
    writeFileSync(join(home, `demo-agent-review-${status}.yaml`), "name: demo-agent\nversion: 0.1.0\n", "utf8");
    writeFileSync(join(home, `demo-rig-sync-${status}.yaml`), "name: demo-rig\nversion: 0.1.0\n", "utf8");
  }

  const scopeWorkspace = join(home, "scope-ws");
  const missionDir = join(scopeWorkspace, "missions", "release-0.5.0");
  const sliceDir = join(missionDir, "slices", "01-alpha");
  mkdirSync(sliceDir, { recursive: true });
  writeFileSync(join(missionDir, "SPEC.md"), "---\nid: OPR.0.5.0\n---\n# release-0.5.0\n", "utf8");
  writeFileSync(join(sliceDir, "SPEC.md"), "---\nid: OPR.0.5.0.01\n---\n# 01-alpha\n", "utf8");

  return {
    home,
    specFile,
    scopeWorkspace,
    userSpecsRoot: join(home, "specs"),
  };
}

const GROUP_I_JSON_ROWS: GroupIRow[] = [
  // requirements.ts (1 call site)
  {
    name: "requirements",
    args: (f) => ["requirements", f.specFile],
    target: "POST /api/bootstrap/plan",
  },

  // restore-check.ts (1 call site)
  {
    name: "restore-check",
    args: () => ["restore-check"],
    target: "GET /api/restore-check?compact=1",
  },

  // scope.ts (1 daemon call site, reached by both slice and mission approve)
  {
    name: "scope slice approve",
    args: (f) => ["scope", "--workspace", f.scopeWorkspace, "slice", "approve", "01-alpha", "--mission", "release-0.5.0", "--scope", "spec"],
    target: "POST /api/scope/approve",
  },
  {
    name: "scope mission approve",
    args: (f) => ["scope", "--workspace", f.scopeWorkspace, "mission", "approve", "release-0.5.0", "--scope", "spec"],
    target: "POST /api/scope/approve",
  },

  // skill.ts (1 daemon call site)
  {
    name: "skill audit",
    args: () => ["skill", "audit"],
    target: "GET /api/skills/audit",
  },

  // spec-source.ts (resolveRigHandle pre-step + 2 direct call sites)
  {
    name: "spec-source show (rig lookup refuses)",
    args: () => ["spec-source", "show", "my-rig"],
    target: "GET /api/rigs/summary?includeArchived=true",
    forbiddenAfter: ["GET /api/rigs/rig-1/spec-source", "GET /api/rigs/my-rig/spec-source"],
  },
  {
    name: "spec-source show",
    args: () => ["spec-source", "show", "my-rig"],
    target: "GET /api/rigs/rig-1/spec-source",
    setup: (responses) => { responses["GET /api/rigs/summary?includeArchived=true"] = RIG_SUMMARY_OK; },
  },
  {
    name: "spec-source set (rig lookup refuses)",
    args: (f) => ["spec-source", "set", "my-rig", f.specFile],
    target: "GET /api/rigs/summary?includeArchived=true",
    forbiddenAfter: ["POST /api/rigs/rig-1/spec-source", "POST /api/rigs/my-rig/spec-source"],
  },
  {
    name: "spec-source set",
    args: (f) => ["spec-source", "set", "my-rig", f.specFile],
    target: "POST /api/rigs/rig-1/spec-source",
    setup: (responses) => { responses["GET /api/rigs/summary?includeArchived=true"] = RIG_SUMMARY_OK; },
  },

  // specs.ts (9 call sites across ls, show, preview, add, sync, remove, rename)
  {
    name: "specs ls",
    args: () => ["specs", "ls"],
    target: "GET /api/specs/library",
  },
  {
    name: "specs show",
    args: () => ["specs", "show", "demo"],
    target: "GET /api/specs/library",
  },
  {
    name: "specs preview (lookup refuses)",
    args: () => ["specs", "preview", "demo"],
    target: "GET /api/specs/library",
    forbiddenAfter: ["GET /api/specs/library/spec-1/review"],
  },
  {
    name: "specs preview",
    args: () => ["specs", "preview", "demo"],
    target: "GET /api/specs/library/spec-1/review",
    setup: (responses) => { responses["GET /api/specs/library"] = LIBRARY_OK; },
  },
  {
    name: "specs add (rig review refuses without falling through to agent review)",
    args: (f, status) => ["specs", "add", join(f.home, `demo-rig-review-${status}.yaml`)],
    target: "POST /api/specs/review/rig",
    forbiddenAfter: ["POST /api/specs/review/agent", "POST /api/specs/library/sync"],
    verifyAfter: (f, status, label) => {
      expect(existsSync(join(f.userSpecsRoot, `demo-rig-review-${status}.yaml`)), label).toBe(false);
    },
  },
  {
    name: "specs add (agent review refuses after unguided rig validation error)",
    args: (f, status) => ["specs", "add", join(f.home, `demo-agent-review-${status}.yaml`)],
    target: "POST /api/specs/review/agent",
    setup: (responses) => {
      responses["POST /api/specs/review/rig"] = { status: 400, body: { error: "not_a_rig_spec" } };
    },
    forbiddenAfter: ["POST /api/specs/library/sync"],
    verifyAfter: (f, status, label) => {
      expect(existsSync(join(f.userSpecsRoot, `demo-agent-review-${status}.yaml`)), label).toBe(false);
    },
  },
  {
    name: "specs add (sync refuses after local install, preserving partial)",
    args: (f, status) => ["specs", "add", join(f.home, `demo-rig-sync-${status}.yaml`)],
    target: "POST /api/specs/library/sync",
    setup: (responses) => {
      responses["POST /api/specs/review/rig"] = { status: 200, body: { name: "demo-rig" } };
    },
    expectedPartial: (f, status) => ({
      name: "demo-rig",
      kind: "rig",
      path: join(f.userSpecsRoot, `demo-rig-sync-${status}.yaml`),
    }),
    verifyAfter: (f, status, label) => {
      expect(existsSync(join(f.userSpecsRoot, `demo-rig-sync-${status}.yaml`)), label).toBe(true);
    },
  },
  {
    name: "specs sync",
    args: () => ["specs", "sync"],
    target: "POST /api/specs/library/sync",
  },
  {
    name: "specs remove (lookup refuses)",
    args: () => ["specs", "remove", "demo"],
    target: "GET /api/specs/library",
    forbiddenAfter: ["DELETE /api/specs/library/spec-1"],
  },
  {
    name: "specs remove",
    args: () => ["specs", "remove", "demo"],
    target: "DELETE /api/specs/library/spec-1",
    setup: (responses) => { responses["GET /api/specs/library"] = LIBRARY_OK; },
  },
  {
    name: "specs rename (lookup refuses)",
    args: () => ["specs", "rename", "demo", "renamed"],
    target: "GET /api/specs/library",
    forbiddenAfter: ["POST /api/specs/library/spec-1/rename"],
  },
  {
    name: "specs rename",
    args: () => ["specs", "rename", "demo", "renamed"],
    target: "POST /api/specs/library/spec-1/rename",
    setup: (responses) => { responses["GET /api/specs/library"] = LIBRARY_OK; },
  },
];

describe("ob79.2 Wave I (Deferred Slice C): requirements, restore-check, restore-packet, scope, skill, spec-source, specs", () => {
  it(
    "every Wave I --json action emits one JSON refusal document on stdout + hint on stderr for guided 200/201/307/403/503",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      const fixtures = createFixtures(daemon.home);
      try {
        for (const row of GROUP_I_JSON_ROWS) {
          for (const status of GUIDED_STATUSES) {
            for (const key of Object.keys(responses)) delete responses[key];
            row.setup?.(responses, fixtures, status);
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            responses[row.target] = { status, body };

            const reqStart = daemon.requests.length;
            const result = await daemon.run(row.args(fixtures, status));
            const turnRequests = daemon.requests.slice(reqStart);
            const label = `${row.name} HTTP ${status}`;

            expect(turnRequests, label).toContain(row.target);
            for (const forbidden of row.forbiddenAfter ?? []) {
              expect(turnRequests, `${label} must not call ${forbidden}`).not.toContain(forbidden);
            }
            expect(result.exit, label).toBe(status >= 500 ? 2 : 1);
            const expectedDoc: Record<string, unknown> = {
              ...(row.expectedPartial?.(fixtures, status) ?? {}),
              ok: false,
              ...GUIDED_REFUSAL,
            };
            expect(JSON.parse(result.stdout), label).toMatchObject(expectedDoc);
            expect(result.stderr, label).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
            row.verifyAfter?.(fixtures, status, label);
          }
        }
      } finally {
        await daemon.close();
      }
    },
    180_000,
  );

  it(
    "restore-packet write --source-session surfaces guided 200/201/307/403/503 refusals with what to do and writes no packet",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        for (const status of GUIDED_STATUSES) {
          const targetDir = join(daemon.home, `packet-${status}`);
          const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
          responses["GET /api/transcripts/dev%40ob79/full"] = { status, body };
          const result = await daemon.run(
            ["restore-packet", "write", "--source-session", "dev@ob79", "--target", targetDir],
            undefined,
            { json: false },
          );
          const label = `restore-packet write HTTP ${status}`;
          expect(daemon.requests.at(-1), label).toBe("GET /api/transcripts/dev%40ob79/full");
          expect(result.exit, label).toBe(2);
          expect(result.stderr, label).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          expect(existsSync(targetDir), label).toBe(false);
        }
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );

  it(
    "positive controls: human-mode guided refusals print what to do, unguided 2xx succeeds, and unguided 500 restore-check keeps local fallback",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      const fixtures = createFixtures(daemon.home);
      try {
        // Human-mode guided refusal across each Wave I command family
        const humanChecks: Array<{ name: string; args: string[]; target: string; setup?: () => void }> = [
          { name: "requirements", args: ["requirements", fixtures.specFile], target: "POST /api/bootstrap/plan" },
          { name: "restore-check", args: ["restore-check"], target: "GET /api/restore-check?compact=1" },
          {
            name: "scope slice approve",
            args: ["scope", "--workspace", fixtures.scopeWorkspace, "slice", "approve", "01-alpha", "--mission", "release-0.5.0", "--scope", "spec"],
            target: "POST /api/scope/approve",
          },
          { name: "skill audit", args: ["skill", "audit"], target: "GET /api/skills/audit" },
          {
            name: "spec-source show",
            args: ["spec-source", "show", "my-rig"],
            target: "GET /api/rigs/rig-1/spec-source",
            setup: () => { responses["GET /api/rigs/summary?includeArchived=true"] = RIG_SUMMARY_OK; },
          },
          { name: "specs ls", args: ["specs", "ls"], target: "GET /api/specs/library" },
        ];
        for (const check of humanChecks) {
          for (const key of Object.keys(responses)) delete responses[key];
          check.setup?.();
          responses[check.target] = { status: 403, body: GUIDED_REFUSAL };
          const r = await daemon.run(check.args, undefined, { json: false });
          expect(r.exit, `${check.name} human 403`).toBe(1);
          expect(r.stderr, `${check.name} human 403`).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
        }

        // Unguided 2xx happy paths remain untouched
        for (const key of Object.keys(responses)) delete responses[key];
        responses["GET /api/skills/audit"] = {
          status: 200,
          body: { ok: true, entries: [], totalFindings: 0 },
        };
        const skillOk = await daemon.run(["skill", "audit"]);
        expect(skillOk.exit).toBe(0);
        expect(JSON.parse(skillOk.stdout)).toMatchObject({ ok: true, totalFindings: 0 });

        responses["GET /api/specs/library"] = LIBRARY_OK;
        const specsOk = await daemon.run(["specs", "ls"]);
        expect(specsOk.exit).toBe(0);
        expect(JSON.parse(specsOk.stdout)).toHaveLength(1);

        // Unguided 500 on restore-check still emits structured local fallback verdict="unknown" (exit 2)
        responses["GET /api/restore-check?compact=1"] = {
          status: 500,
          body: { error: "internal_error" },
        };
        const rc500 = await daemon.run(["restore-check"]);
        expect(rc500.exit).toBe(2);
        expect(JSON.parse(rc500.stdout)).toMatchObject({ verdict: "unknown" });
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );
});
