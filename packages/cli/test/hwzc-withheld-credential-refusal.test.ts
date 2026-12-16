// workspaces-hwzc R2 (F1 + N1): all 8 cli-communication commands (proof, queue, send, slack,
// ask, chatroom, compact-plan, walk) must treat a 401 withheld-credential refusal without
// `what_to_do` as guided: print the withheld-reason sentence ONCE, keep the error token, and
// exit nonzero in both human and --json modes.
import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { buildSlackAppManifest, FEATURE_SCOPES, BASELINE_REQUIRED_SCOPES } from "@openrig/daemon/gateway-slack";
import { askCommand, type AskCommandDeps } from "../src/commands/ask.js";
import { chatroomCommand } from "../src/commands/chatroom.js";
import { compactPlanCommand } from "../src/commands/compact-plan.js";
import { proofCommand } from "../src/commands/proof.js";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { slackCommand, type SlackDeps } from "../src/commands/slack.js";
import { walkCommand, type WalkDeps } from "../src/commands/walk.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { slackSurfaceStub, type SlackSurface } from "./helpers/slack-surface.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

const WITHHELD_BODY = {
  error: "seat_credential_required",
  withheld_reason: "cross-origin-redirect",
} as const;
const WITHHELD_RESPONSE = { status: 401, data: WITHHELD_BODY } as const;
const WITHHELD_SENTENCE = "The credential was not sent after a redirect to a different origin.";

const tempHomes: string[] = [];
const servers: http.Server[] = [];

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) return count;
    count++;
    idx = found + needle.length;
  }
}

function runningLifecycleDeps() {
  return asLifecycleDeps({
    exists: (p: string) => p === STATE_FILE,
    readFile: (p: string) =>
      p === STATE_FILE ? JSON.stringify({ pid: process.pid, port: 5000, db: "fixture.sqlite", startedAt: "2026-01-01T00:00:00Z" }) : null,
    isProcessAlive: () => true,
    fetch: () => Promise.resolve({ ok: true }),
  });
}

async function captureCli(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdoutLines.push(args.map(String).join(" ")); });
  const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderrLines.push(args.map(String).join(" ")); });
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
    const exitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
    return { stdout: stdoutLines.join("\n"), stderr: stderrLines.join("\n"), exitCode };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = prevExit;
  }
}

function assertWithheldContract(
  out: { stdout: string; stderr: string; exitCode: number | undefined },
  json: boolean,
  label: string,
  options: { checkTopLevelJsonError?: boolean } = {},
): void {
  const combined = [out.stdout, out.stderr].filter(Boolean).join("\n");
  expect(out.exitCode, `${label}: nonzero exit`).toBeDefined();
  expect(out.exitCode, `${label}: nonzero exit`).not.toBe(0);
  expect(combined, `${label}: error token`).toContain(WITHHELD_BODY.error);
  expect(countOccurrences(combined, WITHHELD_SENTENCE), `${label}: withheld sentence printed once`).toBe(1);
  if (json) {
    const parsed: unknown = JSON.parse(out.stdout);
    expect(parsed, `${label}: json ok:false`).toMatchObject({ ok: false });
    if (options.checkTopLevelJsonError !== false) {
      expect(parsed, `${label}: json error + withheld_reason`).toMatchObject({
        ok: false,
        error: WITHHELD_BODY.error,
        withheld_reason: WITHHELD_BODY.withheld_reason,
      });
    }
  }
}

async function startWithheldServer(): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify(WITHHELD_BODY));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP listener");
  const url = `http://127.0.0.1:${String(address.port)}`;
  allowFetchTarget(url);
  return url;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetFetchAllowlist();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
  for (const home of tempHomes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
  process.exitCode = undefined;
});

describe("workspaces-hwzc R2: all 8 cli-communication commands preserve 401 withheld_reason refusal guidance", () => {
  it.each([false, true])("proof show (json=%s)", async (json) => {
    const url = await startWithheldServer();
    vi.stubEnv("OPENRIG_URL", url);
    const out = await captureCli(() => proofCommand().parseAsync(["node", "proof", "show", "m1", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `proof show json=${String(json)}`);
  });

  it.each([false, true])("queue list (json=%s)", async (json) => {
    const deps: QueueDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({ get: () => Promise.resolve(WITHHELD_RESPONSE) }),
    };
    const prog = new Command().addCommand(queueCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "queue", "list", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `queue list json=${String(json)}`);
  });

  it.each([false, true])("queue create --verify when receipt lookup is withheld (json=%s)", async (json) => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@r");
    const qitemId = "qitem-20261208190000-aaaa";
    const deps: QueueDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        post: () => Promise.resolve({
          status: 201,
          data: {
            qitemId,
            state: "pending",
            destinationSession: "worker@r",
            sourceSession: "worker@r",
            tsCreated: "2026-12-08T19:00:00Z",
            tsUpdated: "2026-12-08T19:00:00Z",
            priority: "routine",
            summary: "s",
            body: "b",
            tags: [],
            pickup: null,
            lastNudgeResult: null,
            lastNudgeAttempt: null,
          },
        }),
        get: () => Promise.resolve(WITHHELD_RESPONSE),
      }),
      deliveryVerify: { timeoutMs: 50, intervalMs: 0, sleep: async () => { /* noop */ } },
    };
    const prog = new Command().addCommand(queueCommand(deps));
    const out = await captureCli(() =>
      prog.parseAsync(["node", "rig", "queue", "create", "--destination", "worker@r", "--body", "b", "--summary", "s", "--verify", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }),
    );
    assertWithheldContract(out, json, `queue create --verify json=${String(json)}`);
  });

  it.each([false, true])("send direct refusal (json=%s)", async (json) => {
    const deps: SendDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({ post: () => Promise.resolve(WITHHELD_RESPONSE) }),
    };
    const prog = new Command().addCommand(sendCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "send", "seat-a", "hello", "--raw", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `send direct json=${String(json)}`);
  });

  it.each(["initial-capture", "guarded-submit", "recheck-capture"].flatMap((site) => [false, true].map((json) => ({ site, json }))))(
    "send --verify $site withheld refusal (json=$json)",
    async ({ site, json }) => {
      let captures = 0;
      const deps: SendDeps = {
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: () => asDaemonClient({
          post: (route: string, body?: unknown) => {
            const payload = (body ?? {}) as Record<string, unknown>;
            if (route.endsWith("/capture")) {
              captures++;
              if ((site === "initial-capture" && captures === 1) || (site === "recheck-capture" && captures === 2)) {
                return Promise.resolve(WITHHELD_RESPONSE);
              }
              return Promise.resolve({ status: 200, data: { content: "❯ hello there" } });
            }
            if (payload["submitOnly"] === true) {
              return Promise.resolve(site === "guarded-submit" ? WITHHELD_RESPONSE : { status: 200, data: {} });
            }
            return Promise.resolve({ status: 200, data: { ok: true, verified: true, outcome: "delivered" } });
          },
        }),
      };
      const prog = new Command().addCommand(sendCommand(deps));
      const out = await captureCli(() =>
        prog.parseAsync(["node", "rig", "send", "seat-a", "hello there", "--verify", "--raw", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }),
      );
      assertWithheldContract(out, json, `send --verify ${site} json=${String(json)}`, { checkTopLevelJsonError: false });
      if (json) {
        const parsed = JSON.parse(out.stdout) as { ok?: boolean; verified?: boolean; outcome?: string; effectCheck?: Record<string, unknown> };
        expect(parsed.ok).toBe(false);
        expect(parsed.verified).toBe(false);
        const expectedOutcome = site === "initial-capture" ? "capture-refused"
          : site === "recheck-capture" ? "submit-unconfirmed" : "staged-not-consumed";
        expect(parsed.outcome).toBe(expectedOutcome);
        expect(parsed.effectCheck).toMatchObject({ withheldReason: WITHHELD_BODY.withheld_reason });
        expect(site === "initial-capture" ? parsed.effectCheck?.["why"] : parsed.effectCheck?.["detail"]).toBe(WITHHELD_BODY.error);
      }
    },
  );

  it.each([false, true])("send --to fan-out --verify withheld capture refusal stops further captures (json=%s)", async (json) => {
    let captures = 0;
    const deps: SendDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({
        post: (route: string) => {
          if (route.endsWith("/broadcast")) {
            return Promise.resolve({ status: 200, data: { results: [{ sessionName: "seat-a", ok: true }, { sessionName: "seat-b", ok: true }], sent: 2, total: 2 } });
          }
          captures++;
          return Promise.resolve(WITHHELD_RESPONSE);
        },
      }),
    };
    const prog = new Command().addCommand(sendCommand(deps));
    const out = await captureCli(() =>
      prog.parseAsync(["node", "rig", "send", "--to", "seat-a,seat-b", "hello there", "--verify", "--raw", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }),
    );
    expect(captures).toBe(1);
    assertWithheldContract(out, json, `send fanout --verify json=${String(json)}`, { checkTopLevelJsonError: false });
  });

  it.each([false, true])("slack status (json=%s)", async (json) => {
    const home = mkdtempSync(join(tmpdir(), "hwzc-slack-"));
    tempHomes.push(home);
    const cfg: ReturnType<SlackSurface["loadConfig"]> = {
      enabled: false,
      inboundDestination: "operator-agent@kernel",
      outboundDestinations: [],
      sourceLabel: "vm",
      channel: "C1",
      requiredScopes: ["chat:write"],
      secretsEnvFile: null,
      queueUrl: null,
      minimumLevelThatPosts: "NOTICE",
      minimumLevelThatInterrupts: "ALERT",
    };
    const deps: SlackDeps = {
      home,
      log: (msg) => { console.log(msg); },
      surface: () => Promise.resolve(slackSurfaceStub({
        loadConfig: () => ({ ...cfg }),
        saveConfig: () => "/tmp/slack-connector.json",
        staticReadiness: () => [],
        resolveSecret: () => null,
        checkEnvFilePermissions: () => null,
        verifyScopes: () => Promise.resolve({ ok: true, granted: [], missing: [] }),
        verifyChannelMembership: () => Promise.resolve({ ok: true, isMember: true }),
        buildSlackAppManifest,
        FEATURE_SCOPES,
        BASELINE_REQUIRED_SCOPES,
      })),
      clientFactory: () => asDaemonClient({
        get: () => Promise.resolve(WITHHELD_RESPONSE),
        post: () => Promise.resolve(WITHHELD_RESPONSE),
      }),
    };
    const out = await captureCli(() => slackCommand(deps).parseAsync(["node", "slack", "status", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `slack status json=${String(json)}`);
  });

  it("slack enable (human)", async () => {
    const home = mkdtempSync(join(tmpdir(), "hwzc-slack-en-"));
    tempHomes.push(home);
    const deps: SlackDeps = {
      home,
      log: (msg) => { console.log(msg); },
      clientFactory: () => asDaemonClient({ post: () => Promise.resolve(WITHHELD_RESPONSE) }),
    };
    const out = await captureCli(() => slackCommand(deps).parseAsync(["node", "slack", "enable"]).then(() => { /* noop */ }));
    assertWithheldContract(out, false, "slack enable human");
  });

  it.each(["ask", "ask-wake"].flatMap((mode) => [false, true].map((json) => ({ mode, json }))))(
    "$mode (json=$json)",
    async ({ mode, json }) => {
      const deps: AskCommandDeps = {
        lifecycleDeps: runningLifecycleDeps(),
        clientFactory: () => asDaemonClient({ post: () => Promise.resolve(WITHHELD_RESPONSE) }),
        wakeRunner: vi.fn(() => Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false })),
        wakeFileLocator: () => null,
      };
      const prog = new Command().addCommand(askCommand(deps));
      const args = mode === "ask-wake"
        ? ["node", "rig", "ask", "my-rig", "question", "--wake", "dev-qa@my-rig", ...(json ? ["--json"] : [])]
        : ["node", "rig", "ask", "my-rig", "question", ...(json ? ["--json"] : [])];
      const out = await captureCli(() => prog.parseAsync(args).then(() => { /* noop */ }));
      assertWithheldContract(out, json, `${mode} json=${String(json)}`);
    },
  );

  it.each([false, true])("chatroom history (json=%s)", async (json) => {
    const deps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({ get: () => Promise.resolve(WITHHELD_RESPONSE) }),
    };
    const prog = new Command().addCommand(chatroomCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "chatroom", "history", "my-rig", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `chatroom history json=${String(json)}`);
  });

  it.each([false, true])("compact-plan (json=%s)", async (json) => {
    const deps = {
      lifecycleDeps: runningLifecycleDeps(),
      clientFactory: () => asDaemonClient({ get: () => Promise.resolve(WITHHELD_RESPONSE) }),
    };
    const out = await captureCli(() => compactPlanCommand(deps).parseAsync(json ? ["--json"] : [], { from: "user" }).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `compact-plan json=${String(json)}`);
  });

  it.each([false, true])("walk (json=%s)", async (json) => {
    const deps: WalkDeps = {
      lifecycleDeps: runningLifecycleDeps(),
      fileExists: () => false,
      clientFactory: () => asDaemonClient({
        get: () => Promise.resolve(WITHHELD_RESPONSE),
        post: () => Promise.resolve(WITHHELD_RESPONSE),
      }),
      sleep: () => Promise.resolve(),
    };
    const prog = new Command().addCommand(walkCommand(deps));
    const out = await captureCli(() => prog.parseAsync(["node", "rig", "walk", "dev@rig", "--through", "packs/p", "--pace", "0ms", ...(json ? ["--json"] : [])]).then(() => { /* noop */ }));
    assertWithheldContract(out, json, `walk json=${String(json)}`);
  });
});
