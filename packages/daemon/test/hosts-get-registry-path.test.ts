// workspaces-egy6.1.1 slice 2b (verify-screen N1): GET /api/hosts reads the hosts registry at the OpenRig home's hosts.yaml, by behaviour. The path census
// accepts a variable named registryPath without judging its value, so a route pointed at hosts.yaml.bak would pass it; this row fails that.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hostsRoutes } from "../src/routes/hosts.js";

// A closed loopback port: the route's reachability probe is a TCP connect, so a host here answers "unreachable" at once and the test needs no network.
const entry = (id: string): string => `hosts:\n  - id: ${id}\n    transport: http\n    url: http://127.0.0.1:1\n`;

describe("GET /api/hosts reads the registry at <OpenRig home>/hosts.yaml (slice 2b)", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hosts-get-"));
    vi.stubEnv("OPENRIG_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const list = async (): Promise<{ status: number; body: { hosts?: Array<{ id: string }>; error?: string } }> => {
    const app = new Hono();
    app.route("/api/hosts", hostsRoutes());
    const res = await app.request("/api/hosts");
    return { status: res.status, body: (await res.json()) as { hosts?: Array<{ id: string }>; error?: string } };
  };

  it("lists the hosts of hosts.yaml, not of a neighbouring file", async () => {
    writeFileSync(join(home, "hosts.yaml"), entry("the-real-one"));
    writeFileSync(join(home, "hosts.yaml.bak"), entry("the-backup"));
    writeFileSync(join(home, "host.yaml"), entry("the-near-miss"));
    const { status, body } = await list();
    expect({ status, ids: body.hosts?.map((h) => h.id) }).toEqual({ status: 200, ids: ["the-real-one"] });
  });

  it("keeps registry URL userinfo out of the dashboard API", async () => {
    writeFileSync(join(home, "hosts.yaml"), "hosts:\n  - id: edge\n    transport: http\n    url: https://alice:synthetic-secret@127.0.0.1:1/path\n");
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain("synthetic-secret");
    expect(body.hosts).toMatchObject([{ id: "edge", url: "https://127.0.0.1:1/path" }]);
  });

  it("a registry that cannot be read is reported, which a missing file is not", async () => {
    writeFileSync(join(home, "hosts.yaml"), "hosts: [this is: not valid\n");
    expect((await list()).status).toBe(500);
  });

  it("control: with no hosts.yaml at all the list is empty, whatever the neighbouring files hold", async () => {
    writeFileSync(join(home, "hosts.yaml.bak"), entry("the-backup"));
    const { status, body } = await list();
    expect({ status, ids: body.hosts?.map((h) => h.id) }).toEqual({ status: 200, ids: [] });
  });

  it("a moved OpenRig home is followed at the next request, not read once", async () => {
    writeFileSync(join(home, "hosts.yaml"), entry("first-home"));
    expect((await list()).body.hosts?.map((h) => h.id)).toEqual(["first-home"]);
    const moved = join(home, "moved");
    mkdirSync(moved);
    writeFileSync(join(moved, "hosts.yaml"), entry("second-home"));
    vi.stubEnv("OPENRIG_HOME", moved);
    expect((await list()).body.hosts?.map((h) => h.id)).toEqual(["second-home"]);
  });
});
