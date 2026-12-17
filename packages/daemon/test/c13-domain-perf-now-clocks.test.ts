import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { fetchRecentMessageTexts, type SlackTransport } from "../src/domain/gateway/slack/slack-api.js";
import { subsystemSlackDeliver } from "../src/domain/gateway/slack/slack-delivery.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { nodeStateFs } from "../src/adapters/node-slack-state-files.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { defaultReadLocalImage } from "../src/adapters/node-slack-local-attachment.js";
import { NO_PROTECTED_PATHS } from "../src/domain/files/path-safety.js";
import { reconcileToken } from "../src/domain/gateway/slack/message.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { excludeNewGeneratedFiles, type GeneratedFileHygieneFiles } from "../src/domain/generated-file-hygiene.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, type WorkspaceRepository } from "../src/domain/workspace-repository.js";
import { codexNetworkDefaultReader } from "../src/domain/provider/codex/codex-network-default.js";
import type { CodexAppServerConversation } from "../src/domain/provider/codex/codex-app-server-conversation.js";
import { composeFleet } from "../src/domain/review/fleet-compose.js";
import type { RemoteDaemonClient } from "../src/domain/hosts/ports.js";
import type { HostRegistry } from "../src/domain/hosts/hosts-registry-reader.js";
import type { ComposedRigAgents } from "../src/domain/review/types.js";
import { must } from "./helpers/must.js";

const DOMAIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/domain");

const TARGET_FILES: readonly string[] = [
  "gateway/slack/slack-api.ts",
  "generated-file-hygiene.ts",
  "provider/codex/codex-network-default.ts",
  "review/fleet-compose.ts",
];

function steppedMonotonicClock(readings: readonly number[]): MonotonicClock {
  let idx = 0;
  return {
    nowMs: () => {
      const value = readings[Math.min(idx, readings.length - 1)] ?? 0;
      idx += 1;
      return value;
    },
  };
}

function scanPerformanceNow(relPath: string): string[] {
  const fullPath = path.join(DOMAIN_ROOT, relPath);
  const text = fs.readFileSync(fullPath, "utf8");
  const source = ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "performance"
      && node.expression.name.text === "now"
    ) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      hits.push(`${relPath}:${String(line)} performance.now()`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function fakeSlackTransport(webApi: SlackTransport["webApi"]): SlackTransport {
  return {
    webhook: () => Promise.resolve({ ok: true, status: 200, errorBody: "" }),
    webApi,
    privateFile: () => Promise.resolve({ kind: "http", status: 404 }),
    upload: () => Promise.resolve({ ok: true, status: 200 }),
  };
}

describe("workspaces-43k2.76.16 (C13): performance.now() residual in four domain files", () => {
  it("AST census: zero performance.now() calls remain in the four target domain files", () => {
    const violations = TARGET_FILES.flatMap((rel) => scanPerformanceNow(rel));
    console.log(
      `[c13-domain-perf-now-census] population ${String(TARGET_FILES.length)} files; ${String(violations.length)} performance.now() hit(s)`,
    );
    expect(violations).toEqual([]);
  });

  it("gateway/slack/slack-api.ts: fetchRecentMessageTexts honors injected MonotonicClock for pagination deadline", async () => {
    let calls = 0;
    const transport = fakeSlackTransport(() => {
      calls += 1;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: {
          ok: true,
          messages: [{ text: `page-${String(calls)}`, ts: `1700.${String(calls)}` }],
          has_more: calls === 1,
          response_metadata: calls === 1 ? { next_cursor: "cursor-2" } : {},
        },
        grantedScopes: [],
      });
    });

    // Start at t=100 (deadline=1100 with timeoutMs=1000).
    // Page 1 reads t=200 (remainingMs=900 -> proceeds).
    // Page 2 reads t=1200 (remainingMs=-100 <= 0 -> aborts pagination immediately).
    const fakeMono = steppedMonotonicClock([100, 200, 1200]);
    const res = await fetchRecentMessageTexts("xoxb-test", "C1", undefined, transport, fakeMono, 50, 1000);
    expect(calls).toBe(1);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.incomplete).toBe("reconcile pagination exceeded its total timeout");
    }
  });

  it("gateway/slack/slack-delivery.ts: subsystemSlackDeliver forwards MonotonicClock to reconcile pagination", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c13-slack-delivery-"));
    try {
      const delivered = new SeenStore(path.join(dir, "delivered.jsonl"), nodeStateFs, systemClock);
      const attempted = new SeenStore(path.join(dir, "attempted.jsonl"), nodeStateFs, systemClock);
      const outboundSeen = new SeenStore(path.join(dir, "seen.jsonl"), nodeStateFs, systemClock);

      const decisionId = "dec-c13-reconcile-1";
      attempted.mark(decisionId, "attempted");
      const marker = reconcileToken(decisionId);

      let historyCalls = 0;
      let postCalls = 0;
      const transport = fakeSlackTransport((method) => {
        if (method === "conversations.history") {
          historyCalls += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: {
              ok: true,
              messages: [{ text: historyCalls === 2 ? `found ${marker}` : "other", ts: `1700.${String(historyCalls)}` }],
              has_more: historyCalls === 1,
              response_metadata: historyCalls === 1 ? { next_cursor: "c2" } : {},
            },
            grantedScopes: [],
          });
        }
        postCalls += 1;
        return Promise.resolve({ ok: true, status: 200, json: { ok: true, ts: "1700.99" }, grantedScopes: [] });
      });

      // Start at t=0 (deadline=15000). First page checks t=100 (ok), second page checks t=20000 (expired -> stops at page 1,
      // misses marker on page 2, warns incomplete, and posts once instead of reconciling on page 2).
      const fakeMono = steppedMonotonicClock([0, 100, 20_000]);
      const deliver = subsystemSlackDeliver({
        botToken: "xoxb-test",
        channel: "C1",
        sourceLabel: "test-rig",
        transport,
        readLocalImage: (ref) => defaultReadLocalImage(ref, NO_PROTECTED_PATHS),
        delivered,
        attempted,
        outboundSeen,
        monotonicClock: fakeMono,
      });

      const outcome = await deliver({
        kind: "outbound_decision",
        decisionId,
        op: "queue-notification",
        entityBindingRef: "human#slack",
        payload: {
          qitemId: mintQitemId("qi-c13-1"),
          summary: "Need operator review",
          sourceSession: "worker@rig",
          destinationSession: "human",
          ownerNotificationKind: "ask-human",
          ownerNotificationLevel: "ASK",
        },
      });
      expect(outcome).toEqual({ ok: true });
      expect(historyCalls).toBe(1);
      expect(postCalls).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generated-file-hygiene.ts: excludeNewGeneratedFiles enforces its 5000ms deadline via injected MonotonicClock", () => {
    let topLevelCalls = 0;
    const repository: WorkspaceRepository = {
      ...UNAVAILABLE_WORKSPACE_REPOSITORY,
      topLevel: () => {
        topLevelCalls += 1;
        return { kind: "not_a_repository" };
      },
    };
    const hygieneFiles: GeneratedFileHygieneFiles = {
      exists: () => true,
      realpathNative: (p) => p,
      lstat: () => ({ isFile: () => true }),
      stat: () => ({ isFile: () => true }),
      mkdir: () => undefined,
      readBytes: () => Buffer.alloc(0),
      appendText: () => undefined,
    };

    // Start at t=1000 (deadline=6000); first remaining() reads t=6001 -> deadline exceeded before repository.topLevel!
    const fakeMono = steppedMonotonicClock([1000, 6001]);
    const warnings = excludeNewGeneratedFiles(repository, "/repo", ["/repo/.codex/plugins/openrig-core/a.json"], hygieneFiles, fakeMono);
    expect(topLevelCalls).toBe(0);
    expect(warnings).toEqual(["generated_file_exclude_skipped: /repo: Git hygiene deadline exceeded; exclusions left unapplied"]);
  });

  it("provider/codex/codex-network-default.ts: codexNetworkDefaultReader measures elapsedMs via injected MonotonicClock", async () => {
    const protocolConversation: CodexAppServerConversation = {
      converse: (_opts, handlers) => {
        const sent: Record<string, unknown>[] = [];
        handlers.start((msg) => { sent.push(msg); });
        handlers.onResponse({ id: 1, result: {} }, (msg) => { sent.push(msg); });
        handlers.onResponse({ id: 2, result: { config: { sandbox_mode: "workspace-write" }, origins: { sandbox_mode: { name: { type: "sessionFlags" } } } } }, (msg) => { sent.push(msg); });
        const finalDecision = handlers.onResponse({ id: 3, result: { requirements: null } }, (msg) => { sent.push(msg); });
        return Promise.resolve(must(finalDecision));
      },
    };

    const fakeMono = steppedMonotonicClock([1000, 1437]);
    const reader = codexNetworkDefaultReader(protocolConversation, { monotonicClock: fakeMono });
    const result = await reader("/tmp/workspace");
    expect(result.apply).toBe(true);
    expect(result.elapsedMs).toBe(437);
  });

  it("review/fleet-compose.ts: composeFleet enforces its read budget deadline via injected MonotonicClock", async () => {
    let exchangeCalls = 0;
    const remoteDaemons: RemoteDaemonClient = {
      exchange: () => {
        exchangeCalls += 1;
        return Promise.resolve({ ok: false, kind: "unreachable", diagnostic: "should not be called after deadline" });
      },
    };
    const registry: HostRegistry = {
      hosts: [{ id: "vps-a", transport: "http", url: "http://vps-a:7433" }],
    };
    const localRig: ComposedRigAgents = {
      scope: "rig",
      needsYou: { items: [], provenance: "local" },
      agents: { scope: "rig", rows: [], provenance: "local", coordinationHealth: null },
      settled: [],
      settledProvenance: "local",
      composedAt: "2026-12-17T00:00:00.000Z",
    };

    // Start at t=100 (deadline=1100 with timeoutMs=1000).
    // When readHostComposedRig checks remainingMs, clock returns 1200 -> remainingMs=-100 <= 0 -> never calls exchange!
    const fakeMono = steppedMonotonicClock([100, 1200]);
    const fleet = await composeFleet({
      composeLocalRig: () => localRig,
      loadRegistry: () => ({ ok: true, registry }),
      registryExists: () => true,
      nowIso: "2026-12-17T00:00:00.000Z",
      remoteDaemons,
      timeoutMs: 1000,
      monotonicClock: fakeMono,
    });

    expect(exchangeCalls).toBe(0);
    const remoteRow = must(fleet.hosts.find((h) => h.hostId === "vps-a"));
    expect(remoteRow.status).toEqual({
      hostId: "vps-a",
      status: "unreachable",
      error: "fleet read budget exhausted; remote request not attempted",
    });
  });
});
