import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { guidedRefusalDaemon, GUIDED_REFUSAL } from "./helpers/guided-refusal-daemon.js";

it.each([
  { name: "broadcast", args: ["broadcast", "hello", "--rig", "ob79"], target: "POST /api/transport/broadcast", status: 302 },
  { name: "expand", args: ["expand", "ob79", "$HOME/ob79.yaml"], target: "POST /api/rigs/ob79/expand", status: 302 },
  { name: "broadcast-301", args: ["broadcast", "hello", "--rig", "ob79"], target: "POST /api/transport/broadcast", status: 301 },
  { name: "broadcast-303", args: ["broadcast", "hello", "--rig", "ob79"], target: "POST /api/transport/broadcast", status: 303 },
  { name: "broadcast-307", args: ["broadcast", "hello", "--rig", "ob79"], target: "POST /api/transport/broadcast", status: 307 },
  { name: "broadcast-308", args: ["broadcast", "hello", "--rig", "ob79"], target: "POST /api/transport/broadcast", status: 308 },
])("$name prints a guided $status redirect refusal and never follows it", async ({ args, target, status }) => {
  const daemon = await guidedRefusalDaemon({
    responses: {
      [target]: { status, body: GUIDED_REFUSAL, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body: { ok: true } },
      "POST /redirect-target": { status: 200, body: { ok: true } },
    },
  });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "pod:\n  id: main\n  members: []\n");
    const result = await daemon.run(args.map((arg) => arg.replaceAll("$HOME", daemon.home)));
    expect(daemon.requests).toEqual(["GET /healthz", target]);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, ...GUIDED_REFUSAL });
    expect(result.stderr).toContain(GUIDED_REFUSAL.what_to_do);
    expect(result.exit).not.toBeNull();
    expect(result.exit).not.toBe(0);
  } finally {
    await daemon.close();
  }
}, 20_000);

it("broadcast continues to follow a redirect without guidance", async () => {
  const target = "POST /api/transport/broadcast";
  const daemon = await guidedRefusalDaemon({
    responses: {
      [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body: { ok: true } },
    },
  });
  try {
    const result = await daemon.run(["broadcast", "hello", "--rig", "ob79"]);
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target"]);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true });
    expect(result.exit).toBe(0);
  } finally {
    await daemon.close();
  }
}, 20_000);

it("expand continues to follow a redirect without guidance", async () => {
  const target = "POST /api/rigs/ob79/expand";
  const daemon = await guidedRefusalDaemon({
    responses: {
      [target]: { status: 302, body: { error: "redirect" }, headers: { location: "/redirect-target" } },
      "GET /redirect-target": { status: 200, body: { ok: true, status: "ok", podNamespace: "main", nodes: [] } },
    },
  });
  try {
    await writeFile(join(daemon.home, "ob79.yaml"), "pod:\n  id: main\n  members: []\n");
    const result = await daemon.run(["expand", "ob79", join(daemon.home, "ob79.yaml")]);
    expect(daemon.requests).toEqual(["GET /healthz", target, "GET /redirect-target"]);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, status: "ok", podNamespace: "main", nodes: [] });
    expect(result.exit).toBe(0);
  } finally {
    await daemon.close();
  }
}, 20_000);
