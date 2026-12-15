import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GUIDED_REFUSAL, guidedRefusalDaemon } from "./helpers/guided-refusal-daemon.js";

describe("guidedRefusalDaemon persistent CLI worker", () => {
  it("isolates stdout, stderr, exit code, and OPENRIG_URL across consecutive runs on distinct daemons", async () => {
    const first = await guidedRefusalDaemon({
      responses: {
        "GET /api/seat/status/dev%40ob79": { status: 503, body: GUIDED_REFUSAL },
      },
    });
    const second = await guidedRefusalDaemon({
      responses: {
        "GET /api/seat/status/dev%40ob79": { status: 200, body: { ok: true, seat: "dev@ob79" } },
      },
    });
    const third = await guidedRefusalDaemon({
      responses: {
        "GET /api/seat/status/dev%40ob79": { status: 403, body: GUIDED_REFUSAL },
      },
    });
    try {
      const r1 = await first.run(["seat", "status", "dev@ob79"]);
      expect(first.requests.at(-1)).toBe("GET /api/seat/status/dev%40ob79");
      expect(r1.exit).toBe(2);
      expect(JSON.parse(r1.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(r1.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);

      const r2 = await second.run(["seat", "status", "dev@ob79"]);
      expect(second.requests.at(-1)).toBe("GET /api/seat/status/dev%40ob79");
      expect(r2.exit).toBe(0);
      expect(JSON.parse(r2.stdout)).toEqual({ ok: true, seat: "dev@ob79" });
      expect(r2.stderr).not.toContain("what to do:");

      const r3 = await third.run(["seat", "status", "dev@ob79"]);
      expect(third.requests.at(-1)).toBe("GET /api/seat/status/dev%40ob79");
      expect(r3.exit).toBe(1);
      expect(JSON.parse(r3.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(r3.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await first.close();
      await second.close();
      await third.close();
    }
  });

  it("falls back to a fresh process when omitOpenrigUrl is set so module-load STATE_FILE reads the test daemon.json", async () => {
    const daemon = await guidedRefusalDaemon({
      responses: {
        "GET /healthz": { status: 403, body: GUIDED_REFUSAL },
      },
    });
    try {
      const port = Number(new URL(daemon.url).port);
      const openrigHome = join(daemon.home, "openrig");
      await mkdir(openrigHome, { recursive: true, mode: 0o700 });
      await writeFile(
        join(openrigHome, "daemon.json"),
        JSON.stringify({ pid: process.pid, port, host: "127.0.0.1" }),
        { mode: 0o600 },
      );
      await writeFile(join(openrigHome, "config.json"), JSON.stringify({ daemon: { port } }));

      const result = await daemon.run(["send", "worker@ob79", "hello"], undefined, {
        omitOpenrigUrl: true,
        env: { OPENRIG_HOME: openrigHome },
      });
      expect(daemon.requests).toEqual(["GET /healthz"]);
      expect(result.exit).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
      expect(result.stderr).toContain(`what to do: ${GUIDED_REFUSAL.what_to_do}`);
    } finally {
      await daemon.close();
    }
  });
});
