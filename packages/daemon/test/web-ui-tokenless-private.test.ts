import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { expect, it, vi } from "vitest";

it("serves a tokenless UI page without disclosing the token and permits loopback API reads", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-ui-tokenless-"));
  const instance = join(home, "instance");
  mkdirSync(instance);
  const token = "synthetic-uxth-private-token";
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", undefined);
  vi.stubEnv("OPENRIG_AUTH_BEARER_TOKEN", undefined);
  vi.resetModules();
  try {
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(instance, "openrig.sqlite"), tmuxExec: () => Promise.resolve(""), terminalBearerToken: token, bearerToken: "synthetic-operator-token", webUiEnabled: true });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected loopback listener");
      const url = `http://127.0.0.1:${address.port}`;
      const page = await fetch(`${url}/`);
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).toContain("<html");
      expect((await fetch(`${url}/api/rigs`)).status).toBe(200);
      expect(html).not.toContain(token);
      for (const value of page.headers.values()) expect(value).not.toContain(token);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

it("documents that read-only POSTs still require a token", () => {
  const source = readFileSync(new URL("../src/domain/read-only-post-routes.ts", import.meta.url), "utf8");
  expect(source).toContain("API reads require a token beyond loopback");
  expect(source).toContain("like GETs, they require a token beyond loopback");
});
