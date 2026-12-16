import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { expect, it, vi } from "vitest";

// workspaces-06u5: the daemon holds no token; the UI page and the API answer a trusted peer (here the loopback test listener) with none.
it("serves the UI page and permits API reads with no token", async () => {
  const home = mkdtempSync(join(tmpdir(), "openrig-ui-tokenless-"));
  const instance = join(home, "instance");
  mkdirSync(instance);
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENRIG_HOME", instance);
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.resetModules();
  try {
    const { createDaemon } = await import("../src/startup.js");
    const { app, db } = await createDaemon({ dbPath: join(instance, "openrig.sqlite"), tmuxExec: () => Promise.resolve(""), webUiEnabled: true });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", () => { resolve(); }));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected loopback listener");
      const url = `http://127.0.0.1:${String(address.port)}`;
      const page = await fetch(`${url}/`);
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).toContain("<html");
      expect((await fetch(`${url}/api/rigs`)).status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
      db.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);
