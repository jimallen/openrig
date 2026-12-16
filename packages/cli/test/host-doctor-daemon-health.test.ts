import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import { doctorLegs, type DoctorDeps } from "../src/commands/host.js";
import { validateHostRegistry, resolveHost } from "../src/host-registry.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";

it("keeps synthetic host URL userinfo out of doctor failure details", async () => {
  const rows = await doctorLegs({ id: "edge", transport: "http", url: "https://alice:synthetic-secret@host.invalid:7433" }, {
    run: () => Promise.reject(new Error("unused SSH transport")),
    httpGet: () => Promise.reject(new Error("failed at https://bob:other-secret@other.invalid")),
    tcpProbe: () => Promise.resolve("unknown"),
  });
  const detail = rows.find((row) => row.step === "transport-reachability")?.detail;
  expect(detail).toContain("host.invalid:7433");
  expect(detail).not.toContain("alice");
  expect(detail).not.toContain("synthetic-secret");
  expect(detail).not.toContain("other-secret");
});

it("keeps URL userinfo out of a successful health probe followed by an /api/ps failure", async () => {
  const rawUrl = "https://alice:synthetic-secret@host.invalid:7433";
  const rows = await doctorLegs({ id: "edge", transport: "http", url: rawUrl }, {
    run: () => Promise.reject(new Error("unused SSH transport")),
    httpGet: (url) => url.endsWith("/healthz")
      ? Promise.resolve({ status: 200, body: "{}" })
      : Promise.reject(new Error(`failed at ${rawUrl}/api/ps`)),
    tcpProbe: () => Promise.resolve("unknown"),
  });
  expect(JSON.stringify(rows)).not.toContain("synthetic-secret");
});

it("scrubs an opaque URL echoed by a doctor transport after validation and resolution", async () => {
  const rawUrl = "alice:synthetic-secret-bzttc@host.invalid";
  const loaded = validateHostRegistry({ hosts: [{ id: "h", transport: "http", url: rawUrl }] }, "test.yaml");
  expect(loaded.ok).toBe(true);
  if (!loaded.ok) return;
  const resolved = resolveHost(loaded.registry, "h");
  expect(resolved.ok).toBe(true);
  if (!resolved.ok || resolved.host.transport !== "http") return;
  const rows = await doctorLegs(resolved.host, {
    run: () => Promise.reject(new Error("unused SSH transport")),
    httpGet: () => Promise.reject(new Error(`failed at ${rawUrl}/healthz`)),
    tcpProbe: () => Promise.resolve("unknown"),
  });
  expect(JSON.stringify(rows)).not.toContain("synthetic-secret-bzttc");
  expect(rows.find((row) => row.step === "transport-reachability")?.detail).toContain("[redacted host URL]");
});

it.each(["healthy", "unhealthy", "unverified", "stopped"] as const)(
  "preserves the actual daemon status command's %s verdict in SSH doctor",
  async (mode) => {
    const server = createServer((req, res) => {
      if (mode === "unverified") { req.socket.destroy(); return; }
      res.statusCode = mode === "unhealthy" ? 503 : 200;
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    // A stopped daemon is a port nobody binds: claimed, so no other test process takes it (workspaces-o9o.81).
    if (mode !== "stopped") await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = mode === "stopped" ? await claimTestPort() : (server.address() as AddressInfo).port;
    vi.stubEnv("OPENRIG_URL", `http://127.0.0.1:${String(port)}`);
    const calls: string[][] = [];
    const run: DoctorDeps["run"] = async (_host, argv) => {
      calls.push([...argv]);
      let stdout = "";
      if (argv[1] === "daemon") {
        const lines: string[] = [];
        const output = vi.spyOn(console, "log").mockImplementation((...parts) => { lines.push(parts.join(" ")); });
        try {
          const command = new Command();
          command.addCommand(daemonCommand(asLifecycleDeps({
            fetch, readFile: () => null, exists: () => false, isProcessAlive: () => false,
          })));
          await command.parseAsync(["node", "rig", "daemon", "status"]);
        } finally { output.mockRestore(); }
        stdout = lines.join("\n");
      } else if (argv[1] === "--version") stdout = "0.6.3";
      else if (argv[1] === "ps") stdout = '{"entries":[]}';
      return { ok: true, failedStep: "none", stdout, stderr: "", remoteExitCode: 0 };
    };
    try {
      const rows = await doctorLegs({ id: "edge", transport: "ssh", target: "fixture.invalid" }, {
        run, httpGet: () => { return Promise.reject(new Error("unused HTTP transport")); },
        tcpProbe: () => { return Promise.reject(new Error("unused TCP probe")); },
      });
      const health = must(rows.find((row) => row.step === "remote-daemon-health"), "remote-daemon-health row");
      expect(health.status).toBe(mode === "healthy" ? "pass" : mode === "unverified" ? "unknown" : "fail");
      if (mode === "unverified") {
        expect(health.detail).not.toContain("not running");
        expect(health.fix).not.toContain("rig daemon start");
      }
      if (mode === "unhealthy") expect(health.detail).not.toContain("not running");
      expect(calls.some((argv) => argv[1] === "ps")).toBe(mode === "healthy");
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      if (mode !== "stopped") await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  },
);
