import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("a queued activity drain does not touch the database after its owner closes it", () => {
  const home = mkdtempSync(join(tmpdir(), "event-bus-closed-"));
  try {
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !["OPENRIG_HOME", "OPENRIG_URL", "RIGGED_RIG_ID", "RIGGED_NODE_ID", "AWS_PROFILE"].includes(key))),
    HOME: home, AWS_CONFIG_FILE: "/dev/null", TSX_DISABLE_CACHE: "1" };
    const fixture = fileURLToPath(new URL("./fixtures/event-bus-queue-close.mts", import.meta.url));
    const child = spawnSync(process.execPath, ["--import", "tsx", fixture], { env, encoding: "utf8", timeout: 30_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toMatch(/queue-completed inside=[1-9]\d* result=false rows=\[\]/);
    expect(child.stdout).toMatch(/closed-cleanly watermark=(\d+) before=\1/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
