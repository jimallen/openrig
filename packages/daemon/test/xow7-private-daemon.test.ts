import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { localConnectionOwnership } from "../src/adapters/connection-ownership.js";
import { verifiedLocalFetch } from "../src/adapters/verified-credential-fetch.js";
import { killIfRunning, spawnDaemonEntrypoint } from "./helpers/daemon-entrypoint.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";

it("the real ownership adapter accepts a private daemon's loopback connection", async () => {
  const home = mkdtempSync(join(tmpdir(), "xow7-private-daemon-"));
  let daemon: Awaited<ReturnType<typeof spawnDaemonEntrypoint>> | undefined;
  const ownership = vi.spyOn(localConnectionOwnership, "ownedByCurrentUser");
  try {
    daemon = await spawnDaemonEntrypoint({ home, readyTimeoutMs: 90_000 });
    const response = await verifiedLocalFetch()(`http://127.0.0.1:${String(daemon.port)}/healthz`, {
      headers: { authorization: "Bearer synthetic-xow7-positive-control" },
    });
    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect(ownership).toHaveReturnedWith(true);
  } finally {
    ownership.mockRestore();
    if (daemon && daemon.child.exitCode === null && daemon.child.signalCode === null) {
      const exited = once(daemon.child, "exit");
      killIfRunning(daemon.child);
      await exited;
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 95_000 * MAX_LOAD_SCALE);
