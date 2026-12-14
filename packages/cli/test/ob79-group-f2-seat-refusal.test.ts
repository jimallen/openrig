import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

interface Answer { status: number; body: unknown }
interface SeatRow {
  name: string;
  args: string[];
  target: string;
  stdin?: string;
  refusalExitCode?: number;
}

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));
const GUIDED_STATUSES = [200, 201, 307, 403, 503] as const;

const SEAT_ROWS: SeatRow[] = [
  // guardRequest (5 --json subcommands)
  { name: "seat revoke-credential", args: ["seat", "revoke-credential", "dev@ob79"], target: "POST /api/seat/dev%40ob79/credential/revoke" },
  { name: "seat set-typing-guard", args: ["seat", "set-typing-guard", "dev@ob79", "--enabled", "true", "--reason", "draft"], target: "POST /api/seat/set-typing-guard/dev%40ob79" },
  { name: "seat held-messages", args: ["seat", "held-messages", "dev@ob79"], target: "GET /api/seat/held-messages/dev%40ob79?limit=100&offset=0" },
  { name: "seat retire-held-message", args: ["seat", "retire-held-message", "dev@ob79", "m1", "--reason", "reviewed"], target: "POST /api/seat/retire-held-message/dev%40ob79/m1" },
  { name: "seat retire-unsettled-send", args: ["seat", "retire-unsettled-send", "dev@ob79", "s1", "--reason", "checked"], target: "POST /api/transport/retire-unsettled/dev%40ob79/s1" },

  // Direct GET/POST handlers (6 subcommands)
  { name: "seat queued", args: ["seat", "queued", "dev@ob79"], target: "GET /api/seat/queued/dev%40ob79?limit=100" },
  { name: "seat unrepresented", args: ["seat", "unrepresented"], target: "GET /api/seat/representation", refusalExitCode: 2 },
  { name: "seat unplaced", args: ["seat", "unplaced"], target: "GET /api/seat/placement", refusalExitCode: 2 },
  { name: "seat status", args: ["seat", "status", "dev@ob79"], target: "GET /api/seat/status/dev%40ob79" },
  { name: "seat switch-client", args: ["seat", "switch-client", "dev@ob79"], target: "POST /api/seat/switch-client/dev%40ob79" },
  { name: "seat clear-attention", args: ["seat", "clear-attention", "dev@ob79"], target: "POST /api/sessions/dev%40ob79/clear-attention" },

  // runLifecycleVerb (15 routes across 12 subcommands)
  { name: "seat set-permissions", args: ["seat", "set-permissions", "dev@ob79", "--mode", "floor", "--reason", "audit"], target: "POST /api/seat/set-permissions/dev%40ob79" },
  { name: "seat set-effort", args: ["seat", "set-effort", "dev@ob79", "--effort", "high", "--reason", "audit"], target: "POST /api/seat/set-effort/dev%40ob79" },
  { name: "seat set-claude-home", args: ["seat", "set-claude-home", "dev@ob79", "--clear", "--reason", "audit"], target: "POST /api/seat/set-claude-home/dev%40ob79" },
  { name: "seat set-mcp", args: ["seat", "set-mcp", "dev@ob79", "lsp", "off", "--reason", "audit"], target: "POST /api/seat/set-mcp/dev%40ob79" },
  { name: "seat apply-spec", args: ["seat", "apply-spec", "dev@ob79"], target: "POST /api/seat/apply-spec/dev%40ob79" },
  { name: "seat set-model", args: ["seat", "set-model", "dev@ob79", "--model", "claude-fable-5", "--reason", "audit"], target: "POST /api/seat/set-model/dev%40ob79" },
  { name: "seat launch", args: ["seat", "launch", "dev@ob79", "--fresh", "--reason", "audit"], target: "POST /api/seat/launch/dev%40ob79" },
  { name: "seat launch --plan", args: ["seat", "launch", "dev@ob79", "--fresh", "--plan"], target: "POST /api/seat/launch-plan/dev%40ob79" },
  { name: "seat lease", args: ["seat", "lease", "dev@ob79", "--holder", "test-host", "--release"], target: "POST /api/seat/lease/dev%40ob79" },
  { name: "seat restart", args: ["seat", "restart", "dev@ob79", "--keep-conversation", "--reason", "audit"], target: "POST /api/seat/restart/dev%40ob79" },
  { name: "seat restart --plan", args: ["seat", "restart", "dev@ob79", "--keep-conversation", "--plan"], target: "POST /api/seat/restart-plan/dev%40ob79" },
  { name: "seat restart --verify", args: ["seat", "restart", "dev@ob79", "--keep-conversation", "--verify"], target: "POST /api/seat/restart-verify/dev%40ob79" },
  { name: "seat continue", args: ["seat", "continue", "dev@ob79"], target: "POST /api/seat/continue/dev%40ob79" },
  { name: "seat stop", args: ["seat", "stop", "dev@ob79", "--reason", "audit"], target: "POST /api/seat/stop/dev%40ob79" },
  { name: "seat clean", args: ["seat", "clean", "dev@ob79", "--reason", "audit"], target: "POST /api/seat/clean/dev%40ob79" },

  // effort, set-resume-token, renewals, cancel-renewal (4 subcommands)
  { name: "seat effort", args: ["seat", "effort", "dev@ob79"], target: "GET /api/seat/effort/dev%40ob79" },
  { name: "seat set-resume-token", args: ["seat", "set-resume-token", "dev@ob79", "--token-stdin", "--reason", "audit"], target: "POST /api/sessions/dev%40ob79/resume-token", stdin: "tok-ob79-secret\n" },
  { name: "seat renewals", args: ["seat", "renewals", "dev@ob79"], target: "GET /api/seat/renewals/dev%40ob79" },
  { name: "seat cancel-renewal", args: ["seat", "cancel-renewal", "ren-1"], target: "POST /api/seat/renewals/ren-1/cancel" },

  // runSeatHandover (rig seat handover dry-run & live + top-level rig handover)
  { name: "seat handover --dry-run", args: ["seat", "handover", "dev@ob79", "--reason", "context-wall", "--dry-run"], target: "POST /api/seat/handover/dev%40ob79" },
  { name: "seat handover", args: ["seat", "handover", "dev@ob79", "--reason", "context-wall"], target: "POST /api/seat/handover/dev%40ob79" },
  { name: "handover --dry-run", args: ["handover", "dev@ob79", "--reason", "context-wall", "--dry-run"], target: "POST /api/seat/handover/dev%40ob79" },
];

async function runWithStdin(
  daemon: { url: string; home: string },
  args: string[],
  stdinText: string,
  opts?: { json?: boolean },
): Promise<{ stdout: string; stderr: string; exit: number | null }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OPENRIG_|RIGGED_|RIG_|AWS_|SSH_|TMUX|CLAUDE_|CODEX_)/.test(key)),
  );
  Object.assign(env, {
    HOME: daemon.home,
    OPENRIG_HOME: daemon.home,
    OPENRIG_URL: daemon.url,
    OPENRIG_SESSION_NAME: "ob79@stub",
    XDG_CONFIG_HOME: join(daemon.home, "config"),
    XDG_CACHE_HOME: join(daemon.home, "cache"),
    XDG_STATE_HOME: join(daemon.home, "state"),
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  });
  const argv = opts?.json === false ? [CLI_ENTRY, ...args] : [CLI_ENTRY, ...args, "--json"];
  const child = spawn(process.execPath, argv, { cwd: daemon.home, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { stderr += part; });
  child.stdin.end(stdinText);
  const exit = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 15_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { stdout, stderr, exit };
}

describe("ob79.2 F2: rig seat & rig handover --json guided refusal contract", () => {
  it(
    "every rig seat <subcommand> --json and rig handover --json emits one JSON refusal document on stdout + hint on stderr for guided 200/307/403/503",
    async () => {
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        for (const row of SEAT_ROWS) {
          for (const status of GUIDED_STATUSES) {
            const body = status === 200 || status === 201 ? { ok: true, ...GUIDED_REFUSAL } : GUIDED_REFUSAL;
            responses[row.target] = { status, body };
            const result = row.stdin !== undefined
              ? await runWithStdin(daemon, row.args, row.stdin)
              : await daemon.run(row.args);
            const label = `${row.name} HTTP ${String(status)}`;
            expect(daemon.requests.at(-1), label).toBe(row.target);
            expect(result.exit, label).toBe(row.refusalExitCode ?? (status >= 500 ? 2 : 1));
            expect(JSON.parse(result.stdout), label).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
            expect(result.stderr, label).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          }
        }
      } finally {
        await daemon.close();
      }
    },
    180_000,
  );

  it(
    "keeps unguided 2xx JSON output unchanged across seat & handover routes",
    async () => {
      const controls: { name: string; args: string[]; target: string; body: unknown; stdin?: string }[] = [
        { name: "revoke-credential 200", args: ["seat", "revoke-credential", "dev@ob79"], target: "POST /api/seat/dev%40ob79/credential/revoke", body: { ok: true, revoked: 1 } },
        { name: "queued 200", args: ["seat", "queued", "dev@ob79"], target: "GET /api/seat/queued/dev%40ob79?limit=100", body: { seat: "dev@ob79", items: [] } },
        { name: "unrepresented 200", args: ["seat", "unrepresented"], target: "GET /api/seat/representation", body: { seats: [] } },
        { name: "unplaced 200", args: ["seat", "unplaced"], target: "GET /api/seat/placement", body: { seats: [] } },
        { name: "status 200", args: ["seat", "status", "dev@ob79"], target: "GET /api/seat/status/dev%40ob79", body: { ok: true, seat: "dev@ob79" } },
        { name: "switch-client 200", args: ["seat", "switch-client", "dev@ob79"], target: "POST /api/seat/switch-client/dev%40ob79", body: { ok: true, switched: true } },
        { name: "clear-attention 200", args: ["seat", "clear-attention", "dev@ob79"], target: "POST /api/sessions/dev%40ob79/clear-attention", body: { ok: true, clearedBy: "operator", from: "attention_required" } },
        { name: "set-model 200", args: ["seat", "set-model", "dev@ob79", "--model", "claude-fable-5", "--reason", "audit"], target: "POST /api/seat/set-model/dev%40ob79", body: { ok: true, changed: true, to: "claude-fable-5" } },
        { name: "effort 200", args: ["seat", "effort", "dev@ob79"], target: "GET /api/seat/effort/dev%40ob79", body: { ok: true, effective: "high" } },
        { name: "set-resume-token 200", args: ["seat", "set-resume-token", "dev@ob79", "--token-stdin", "--reason", "audit"], target: "POST /api/sessions/dev%40ob79/resume-token", body: { ok: true, resumeType: "claude" }, stdin: "tok-ob79-secret\n" },
        { name: "renewals 200", args: ["seat", "renewals", "dev@ob79"], target: "GET /api/seat/renewals/dev%40ob79", body: { renewals: [] } },
        { name: "cancel-renewal 200", args: ["seat", "cancel-renewal", "ren-1"], target: "POST /api/seat/renewals/ren-1/cancel", body: { ok: true } },
        { name: "handover --dry-run 200", args: ["handover", "dev@ob79", "--reason", "context-wall", "--dry-run"], target: "POST /api/seat/handover/dev%40ob79", body: { ok: true, dryRun: true } },
      ];
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        for (const row of controls) {
          responses[row.target] = { status: 200, body: row.body };
          const result = row.stdin !== undefined
            ? await runWithStdin(daemon, row.args, row.stdin)
            : await daemon.run(row.args);
          expect(daemon.requests.at(-1), row.name).toBe(row.target);
          expect(result.exit, row.name).toBe(0);
          expect(JSON.parse(result.stdout), row.name).toEqual(row.body);
          expect(result.stderr, row.name).not.toContain("what to do:");
        }
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );

  it(
    "keeps human-mode 403 output unchanged (never emits ob79 JSON refusal document on stdout)",
    async () => {
      const humanRows: {
        name: string;
        args: string[];
        target: string;
        mode: "empty-stdout" | "pretty-json-no-ok-false";
        stdin?: string;
      }[] = [
        { name: "revoke-credential human 403", args: ["seat", "revoke-credential", "dev@ob79"], target: "POST /api/seat/dev%40ob79/credential/revoke", mode: "pretty-json-no-ok-false" },
        { name: "cancel-message human 403", args: ["seat", "cancel-message", "dev@ob79", "m1", "--reason", "stop"], target: "POST /api/transport/cancel-message/dev%40ob79/m1", mode: "pretty-json-no-ok-false" },
        { name: "cancel-redeliveries human 403", args: ["seat", "cancel-redeliveries", "dev@ob79", "--reason", "stop"], target: "POST /api/transport/cancel-redeliveries/dev%40ob79", mode: "pretty-json-no-ok-false" },
        { name: "queued human 403", args: ["seat", "queued", "dev@ob79"], target: "GET /api/seat/queued/dev%40ob79?limit=100", mode: "empty-stdout" },
        { name: "unrepresented human 403", args: ["seat", "unrepresented"], target: "GET /api/seat/representation", mode: "empty-stdout" },
        { name: "unplaced human 403", args: ["seat", "unplaced"], target: "GET /api/seat/placement", mode: "empty-stdout" },
        { name: "status human 403", args: ["seat", "status", "dev@ob79"], target: "GET /api/seat/status/dev%40ob79", mode: "empty-stdout" },
        { name: "switch-client human 403", args: ["seat", "switch-client", "dev@ob79"], target: "POST /api/seat/switch-client/dev%40ob79", mode: "empty-stdout" },
        { name: "clear-attention human 403", args: ["seat", "clear-attention", "dev@ob79"], target: "POST /api/sessions/dev%40ob79/clear-attention", mode: "empty-stdout" },
        { name: "set-model human 403", args: ["seat", "set-model", "dev@ob79", "--model", "claude-fable-5", "--reason", "audit"], target: "POST /api/seat/set-model/dev%40ob79", mode: "empty-stdout" },
        { name: "effort human 403", args: ["seat", "effort", "dev@ob79"], target: "GET /api/seat/effort/dev%40ob79", mode: "empty-stdout" },
        { name: "set-resume-token human 403", args: ["seat", "set-resume-token", "dev@ob79", "--token-stdin", "--reason", "audit"], target: "POST /api/sessions/dev%40ob79/resume-token", mode: "empty-stdout", stdin: "tok-ob79-secret\n" },
        { name: "renewals human 403", args: ["seat", "renewals", "dev@ob79"], target: "GET /api/seat/renewals/dev%40ob79", mode: "empty-stdout" },
        { name: "cancel-renewal human 403", args: ["seat", "cancel-renewal", "ren-1"], target: "POST /api/seat/renewals/ren-1/cancel", mode: "empty-stdout" },
        { name: "handover human 403", args: ["handover", "dev@ob79", "--reason", "context-wall", "--dry-run"], target: "POST /api/seat/handover/dev%40ob79", mode: "empty-stdout" },
      ];
      const responses: Record<string, Answer> = {};
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        for (const row of humanRows) {
          responses[row.target] = { status: 403, body: GUIDED_REFUSAL };
          const result = row.stdin !== undefined
            ? await runWithStdin(daemon, row.args, row.stdin, { json: false })
            : await daemon.run(row.args, undefined, { json: false });
          expect(daemon.requests.at(-1), row.name).toBe(row.target);
          expect(result.exit, row.name).not.toBe(0);
          if (row.mode === "empty-stdout") {
            expect(result.stdout, row.name).toBe("");
            expect(result.stderr, row.name).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
          } else {
            expect(result.stdout, row.name).not.toContain('"ok":false');
            expect(JSON.parse(result.stdout), row.name).toEqual(GUIDED_REFUSAL);
          }
        }
      } finally {
        await daemon.close();
      }
    },
    90_000,
  );

  it(
    "keeps unguided 403/503 JSON error handling unchanged (no invented ok:false or what_to_do)",
    async () => {
      const responses: Record<string, Answer> = {
        "GET /api/seat/status/dev%40ob79": { status: 503, body: { error: "daemon_busy" } },
        "GET /api/seat/representation": { status: 403, body: { error: "forbidden_plain" } },
      };
      const daemon = await guidedRefusalDaemon({ responses });
      try {
        const statusRes = await daemon.run(["seat", "status", "dev@ob79"]);
        expect(statusRes.exit).toBe(2);
        expect(JSON.parse(statusRes.stdout)).toEqual({ error: "daemon_busy" });
        expect(statusRes.stderr).not.toContain("what to do:");

        const repRes = await daemon.run(["seat", "unrepresented"]);
        expect(repRes.exit).toBe(2);
        expect(JSON.parse(repRes.stdout)).toEqual({ error: "forbidden_plain" });
        expect(repRes.stderr).not.toContain("what to do:");
      } finally {
        await daemon.close();
      }
    },
    60_000,
  );
});
