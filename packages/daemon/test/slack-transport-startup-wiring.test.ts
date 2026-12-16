// workspaces-09u (build-arch's nit on o9o.183): the daemon's composition root hands the production Slack transport
// (src/adapters/slack-http-transport.ts) to the domain at two startup sites, health readiness and the gateway subsystem's
// wire. The CLI side is pinned by slack-verify-transport.test.ts; this pins the daemon side the same way, by sentinel
// identity: the adapter module is replaced with a sentinel, the daemon is booted for real, and each site must hand the domain
// exactly that sentinel. Wiring any other transport at either site fails its own row.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SlackTransport } from "../src/domain/gateway/slack/slack-api.js";
import type { SlackWireOpts } from "../src/domain/gateway/slack/slack-subsystem.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { nodeSlackConfigFiles } from "../src/adapters/node-slack-config-files.js";
import * as localAttachment from "../src/adapters/node-slack-local-attachment.js";
import { nodeSlackInboundFiles } from "../src/adapters/node-slack-inbound-files.js";
import { parseInstant } from "../src/domain/time-values.js";
import { SqliteThreadSeatMappings } from "../src/adapters/sqlite-thread-seat-mappings.js";
import { must } from "./helpers/must.js";

type DiagnosisDeps = ConstructorParameters<typeof import("../src/domain/health/health-diagnosis.js").HealthDiagnosisService>[0];

const seen = vi.hoisted(() => ({
  sentinel: {
    webApi: (method: string) => Promise.reject(new Error(`the startup-wiring sentinel transport was called for ${method}`)),
    webhook: (url: string) => Promise.reject(new Error(`the startup-wiring sentinel transport was called for ${url}`)),
    privateFile: (url: string) => Promise.reject(new Error(`the startup-wiring sentinel transport was called for ${url}`)),
    upload: (url: string) => Promise.reject(new Error(`the startup-wiring sentinel transport was called for ${url}`)),
  },
  readinessTransports: [] as unknown[],
  wireTransports: [] as unknown[],
  wireFiles: [] as [unknown, SlackWireOpts["readLocalImage"], unknown][],
  wireMappings: [] as SlackWireOpts["threadSeatMappings"][],
  readinessFiles: [] as unknown[],
  diagnosisDeps: [] as unknown[],
}));

vi.mock("../src/adapters/slack-http-transport.js", () => ({ slackHttpTransport: seen.sentinel }));

vi.mock("../src/domain/health/health-context.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/health/health-context.js")>();
  return {
    ...original,
    healthHumanReadiness: () => {
      return Promise.resolve({ ready: false, reason: "startup-wiring fixture: readiness is not computed here" });
    },
  };
});

vi.mock("../src/domain/gateway/human-readiness-query.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/gateway/human-readiness-query.js")>();
  return {
    ...original,
    makeHumanReadinessQuery: (opts: Parameters<typeof original.makeHumanReadinessQuery>[0]) => {
      seen.readinessTransports.push(opts.slackTransport);
      seen.readinessFiles.push(opts.configFiles);
      return original.makeHumanReadinessQuery(opts);
    },
  };
});

vi.mock("../src/domain/health/health-diagnosis.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/health/health-diagnosis.js")>();
  class RecordingHealthDiagnosisService extends original.HealthDiagnosisService {
    constructor(deps: DiagnosisDeps) {
      super(deps);
      seen.diagnosisDeps.push(deps);
    }
  }
  return { ...original, HealthDiagnosisService: RecordingHealthDiagnosisService };
});

vi.mock("../src/domain/gateway/slack/slack-subsystem.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/domain/gateway/slack/slack-subsystem.js")>();
  return {
    ...original,
    buildSlackGatewayWire: (opts: SlackWireOpts) => {
      seen.wireTransports.push(opts.transport);
      seen.wireFiles.push([opts.slackFiles, opts.readLocalImage, opts.inboundFiles]);
      seen.wireMappings.push(opts.threadSeatMappings);
      return original.buildSlackGatewayWire(opts);
    },
  };
});

const tmuxExec: ExecFn = () => Promise.resolve("");

describe("workspaces-09u: the daemon's startup sites hand the domain the production Slack transport", () => {
  let close: (() => void) | undefined;
  let diagnosis: DiagnosisDeps | undefined;
  let protectedPaths: unknown;

  beforeAll(async () => {
    process.env["OPENRIG_NO_KERNEL"] = "1";
    const { createDaemon } = await import("../src/startup.js");
    const { db, deps } = await createDaemon({ tmuxExec });
    protectedPaths = deps.protectedPaths;
    close = () => db.close();
    diagnosis = seen.diagnosisDeps.at(-1) as DiagnosisDeps | undefined;
  }, 30_000);

  afterAll(() => {
    close?.();
    delete process.env["OPENRIG_NO_KERNEL"];
  });

  it("positive control: the sentinel is not a working transport, so an identity match cannot be a coincidence", async () => {
    const transport: SlackTransport = seen.sentinel;
    await expect(transport.webApi("auth.test", "fixture-token", {}, new AbortController().signal)).rejects.toThrow(/startup-wiring sentinel/);
  });

  it("health readiness: the diagnosis service's readiness check passes the adapter's transport to the domain", async () => {
    expect(diagnosis?.humanReadiness, "createDaemon builds a HealthDiagnosisService with a humanReadiness check").toBeTypeOf("function");
    await must(must(diagnosis).humanReadiness)("human@startup-wiring");
    expect(seen.readinessTransports).toHaveLength(1);
    expect(seen.readinessTransports[0]).toBe(seen.sentinel);
  });

  it("health and gateway receive the production Slack file ports", () => {
    expect(seen.readinessFiles).toEqual([nodeSlackConfigFiles]);
    expect(seen.wireFiles.length).toBeGreaterThan(0);
    for (const ports of seen.wireFiles) {
      expect(ports[0]).toBe(nodeSlackConfigFiles);
      expect(ports[1]).toBeTypeOf("function");
      expect(ports[2]).toBe(nodeSlackInboundFiles);
    }
  });

  it("gateway attachment reader receives the same dynamic protected paths as file routes", () => {
    const spy = vi.spyOn(localAttachment, "defaultReadLocalImage");
    try {
      for (const ports of seen.wireFiles) {
        const reader = ports[1];
        if (typeof reader !== "function") throw new Error("attachment reader missing");
        reader("/nonexistent-startup-wiring-fixture.png");
        expect(spy).toHaveBeenLastCalledWith("/nonexistent-startup-wiring-fixture.png", protectedPaths);
      }
    } finally { spy.mockRestore(); }
  });

  it("gateway subsystem: the Slack wire is built with the adapter's transport", () => {
    expect(seen.wireTransports.length, "the gateway subsystem built its Slack wire at boot").toBeGreaterThan(0);
    for (const transport of seen.wireTransports) expect(transport).toBe(seen.sentinel);
  });

  it("gateway receives a working SQLite-backed thread mapping port", () => {
    expect(seen.wireMappings.length).toBeGreaterThan(0);
    for (const mappings of seen.wireMappings) {
      expect(mappings).toBeInstanceOf(SqliteThreadSeatMappings);
      mappings.open({ threadTs: "991.1", channel: "C1", human: "h", seat: "s", conversationId: "q" }, parseInstant("2026-01-02T03:04:05.000Z"));
      expect(mappings.byThread("991.1")).toMatchObject({ channel: "C1", seat: "s", conversationId: "q" });
    }
  });
});
