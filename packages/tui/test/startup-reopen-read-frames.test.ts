// workspaces-0xmq9: reopening startup re-reads the rig list, and keys taken during that read are dropped (the read is serialized). So no
// frame drawn while the read is in flight may offer the rig list as actionable: G185 saw such a frame under load, pressed Enter into
// the read, and waited 80 s for a seat detail that never came.
import { expect, it } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { StartupController } from "../src/startup.js";
import { startupLines } from "../src/startup-lines.js";

it("no frame drawn while startup re-reads the rig list offers that list, and the list is offered once the read is done", async () => {
  let hold: Promise<void> | null = null;
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", headers: { Authorization: "Bearer test" },
    fetchImpl: (async (url) => {
      const route = new URL(typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url).pathname;
      if (route === "/api/rigs/summary" && hold) await hold;
      return new Response(JSON.stringify([{ id: "r1", name: "crew" }]));
    }),
  });
  const frames: string[] = [];
  const controller: StartupController = new StartupController({
    client, home: "/fixture-home", probe: () => Promise.resolve(JSON.stringify({ state: "up" })), startDaemon: () => Promise.resolve(),
    onWork: () => { /* noop */ }, onChange: () => { frames.push(startupLines(controller.state).map((l) => l.text).join("\n")); },
  });
  await controller.refresh();
  controller.state.open = false;
  expect(startupLines(controller.state).map((l) => l.text), "precondition: the first read left the rig list").toContain("Enter  Choose seats in selected rig");

  let release: () => void = () => { /* set below */ };
  hold = new Promise<void>((resolve) => { release = resolve; });
  frames.length = 0;
  const opening = controller.open("action");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const whileReading = frames.slice();
  release();
  await opening;

  expect(whileReading.length, "the reopened screen drew while the read was in flight").toBeGreaterThan(0);
  expect(whileReading.filter((frame) => frame.includes("Choose seats in selected rig"))).toEqual([]);
  expect(frames.at(-1)).toContain("Enter  Choose seats in selected rig");
});

it("reopening while another startup read is in flight still draws the screen at once (the read in flight will not draw it)", async () => {
  let release: () => void = () => { /* set below */ };
  let hold: Promise<void> | null = null;
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", headers: { Authorization: "Bearer test" },
    fetchImpl: (async () => { if (hold) await hold; return new Response(JSON.stringify([{ id: "r1", name: "crew" }])); }),
  });
  const frames: boolean[] = [];
  const controller: StartupController = new StartupController({
    client, home: "/fixture-home", probe: () => Promise.resolve(JSON.stringify({ state: "up" })), startDaemon: () => Promise.resolve(),
    onWork: () => { /* noop */ }, onChange: () => { frames.push(controller.state.open); },
  });
  await controller.refresh();
  controller.state.open = false;
  hold = new Promise<void>((resolve) => { release = resolve; });
  const inFlight = controller.refresh();
  await new Promise((resolve) => setTimeout(resolve, 20));
  frames.length = 0;
  const opening = controller.open("action");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const drawnOpen = frames.includes(true);
  release();
  await Promise.all([inFlight, opening]);
  expect(drawnOpen).toBe(true);
});

it("reopening after recovery was refused still draws the screen (no read starts)", async () => {
  const client = new DaemonClient({ baseUrl: "http://127.0.0.1:17433", headers: { Authorization: "Bearer test" },
    fetchImpl: (() => Promise.resolve(new Response(JSON.stringify([{ id: "r1", name: "crew" }])))),
  });
  let frames = 0;
  const controller = new StartupController({
    client, home: "/fixture-home", probe: () => Promise.resolve(JSON.stringify({ state: "up" })), startDaemon: () => Promise.resolve(),
    onWork: () => { /* noop */ }, onChange: () => { frames += 1; },
  });
  controller.state.recoveryRefused = true;
  controller.state.open = false;
  await controller.open("action");
  expect(controller.state.open).toBe(true);
  expect(frames).toBeGreaterThan(0);
});
