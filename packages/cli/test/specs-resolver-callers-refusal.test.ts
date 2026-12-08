import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { upCommand } from "../src/commands/up.js";
import { bootstrapCommand } from "../src/commands/bootstrap.js";
import { resolveLibrarySpec } from "../src/commands/specs.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

describe("spec resolver callers retain refusal guidance", () => {
  it.each(["up", "bootstrap"].flatMap(command => [200, 403, 401].flatMap(code => [false, true].map(json => ({ command, json, code })))))(
    "$command stops after resolver refusal (status=$code json=$json)", async ({ command, json, code }) => {
      const requests: string[] = [];
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (path: string) => path === STATE_FILE,
          readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }), isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({
          get: (path: string) => { requests.push(path); return Promise.resolve(path.startsWith("/api/specs/library") ? { status: code, data: { error: "refused", what_to_do: "Connect before resolving specs." } } : { status: 200, data: [] }); },
          post: (path: string) => { requests.push(path); return Promise.resolve({ status: 200, data: { status: "planned", stages: [], errors: [], warnings: [] } }); },
        }),
      };
      const stdout: string[] = [], stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
      const previousExit = process.exitCode; process.exitCode = undefined;
      try {
        const program = new Command(); program.addCommand(command === "up" ? upCommand(deps) : bootstrapCommand(deps));
        await program.parseAsync(["node", "rig", command, "fixture", ...(command === "bootstrap" ? ["--plan"] : []), ...(json ? ["--json"] : [])]);
        expect(requests.at(-1)).toMatch(/^\/api\/specs\/library/);
        expect(requests).not.toContain(command === "up" ? "/api/up" : "/api/bootstrap/plan");
        expect(process.exitCode).toBeTruthy();
        expect(stdout.join("\n")).not.toContain("planned");
        if (json && stdout.length) expect(typeof (JSON.parse(stdout.join("\n")) as unknown)).toBe("object");
        expect(stderr.join("\n").match(/Connect before resolving specs\./g)).toHaveLength(1);
      } finally { log.mockRestore(); error.mockRestore(); process.exitCode = previousExit; }
    },
  );

  it("3ncu N2: resolveLibrarySpec rejects an unguided non-2xx status with the HTTP status error", async () => {
    const client = asDaemonClient({
      get: () => Promise.resolve({ status: 500, data: { error: "internal" } }),
    });
    await expect(resolveLibrarySpec(client, "starter", { kind: "rig" })).rejects.toThrow("Daemon returned HTTP 500");
  });

  it.each([
    { site: "summary", route: "/api/rigs/summary", arg: "fixture" },
    { site: "archived-summary", route: "/api/rigs/summary?archived=only", arg: "fixture" },
  ].flatMap((entry) => [false, true].map((json) => ({ ...entry, json }))))(
    "3ncu N2: rig up stops on 401 withheld_reason refusal at $site (json=$json)",
    async ({ site, route, arg, json }) => {
      const withheld = { error: "seat_credential_required", withheld_reason: "cross-origin-redirect" };
      const sentence = "The credential was not sent after a redirect to a different origin.";
      const requests: string[] = [];
      const deps = {
        lifecycleDeps: asLifecycleDeps({
          exists: (path: string) => path === STATE_FILE,
          readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
          fetch: () => Promise.resolve({ ok: true }),
          isProcessAlive: () => true,
        }),
        clientFactory: () => asDaemonClient({
          get: (path: string) => {
            requests.push(path);
            if (path === route) return Promise.resolve({ status: 401, data: withheld });
            return Promise.resolve({ status: 200, data: [] });
          },
          post: (path: string) => {
            requests.push(path);
            return Promise.resolve({ status: 200, data: { ok: true } });
          },
        }),
      };
      const stdout: string[] = [];
      const stderr: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
      const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
      const previousExit = process.exitCode;
      process.exitCode = undefined;
      try {
        const program = new Command();
        program.addCommand(upCommand(deps));
        await program.parseAsync(["node", "rig", "up", arg, ...(json ? ["--json"] : [])]);
        expect(requests).toContain(route);
        expect(requests).not.toContain("/api/up");
        if (site === "summary") expect(requests).not.toContain("/api/rigs/summary?archived=only");
        expect(process.exitCode).toBe(1);
        const combined = [...stdout, ...stderr].join("\n");
        expect(combined).toContain("seat_credential_required");
        expect(stderr.join("\n")).toContain(sentence);
        if (json) {
          expect(JSON.parse(stdout.join("\n")) as unknown).toMatchObject({ ok: false, ...withheld });
        }
      } finally {
        log.mockRestore();
        error.mockRestore();
        process.exitCode = previousExit;
      }
    },
  );

  it.each([false, true])("3ncu N2: rig up surfaces 401 withheld_reason refusal from /api/info (json=%s)", async (json) => {
    const withheld = { error: "seat_credential_required", withheld_reason: "cross-origin-redirect" };
    const sentence = "The credential was not sent after a redirect to a different origin.";
    const requests: string[] = [];
    const deps = {
      lifecycleDeps: asLifecycleDeps({
        exists: (path: string) => path === STATE_FILE,
        readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" }) : null,
        fetch: () => Promise.resolve({ ok: true }),
        isProcessAlive: () => true,
      }),
      clientFactory: () => asDaemonClient({
        get: (path: string) => {
          requests.push(path);
          if (path === "/api/info") return Promise.resolve({ status: 401, data: withheld });
          return Promise.resolve({ status: 200, data: [] });
        },
        post: (path: string) => {
          requests.push(path);
          return Promise.resolve({ status: 400, data: { error: "spec_invalid", message: "fixture stop" } });
        },
      }),
    };
    const stdout: string[] = [];
    const stderr: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
    const previousExit = process.exitCode;
    process.exitCode = undefined;
    try {
      const program = new Command();
      program.addCommand(upCommand(deps));
      await program.parseAsync(["node", "rig", "up", "./fixture-rig.yaml", ...(json ? ["--json"] : [])]);
      expect(requests).toContain("/api/info");
      expect(stderr.join("\n")).toContain(sentence);
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = previousExit;
    }
  });
});
