import { afterEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { queueCommand, type QueueDeps } from "../src/commands/queue.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { computeLintWarnings } from "../../ui/src/components/progress/priority-rail-rule.js";
import { shortQitemTail } from "../../ui/src/lib/activity-visuals.js";
import { must } from "./helpers/must.js";

vi.mock("../src/daemon-lifecycle.js", () => ({
  getDaemonStatus: () => Promise.resolve(({ state: "running", healthy: true, port: 12345 })),
  getDaemonUrl: () => "http://queue.invalid",
  daemonStatusGuard: vi.fn(),
}));

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); });

it("preallocates timestamp/64-bit-hex IDs recognized by the existing lint, sort and last-eight consumers", async () => {
  vi.stubEnv("OPENRIG_SESSION_NAME", "writer@fixture");
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  vi.useFakeTimers({ toFake: ["Date"] });
  const ids: string[] = [];
  const deps: QueueDeps = {
    lifecycleDeps: asLifecycleDeps({}),
    clientFactory: () => asDaemonClient({ post: (_path: string, body: { qitemId: string }) => {
      ids.push(body.qitemId);
      return Promise.resolve({ status: 201, data: body });
    } }),
  };
  for (const time of ["2026-10-02T07:00:00Z", "2026-10-02T07:00:01Z"]) {
    vi.setSystemTime(new Date(time));
    const program = new Command().addCommand(queueCommand(deps));
    await program.parseAsync(["node", "rig", "queue", "create", "--destination", "reader@fixture", "--body", "whole body", "--summary", "Work", "--json"]);
  }
  expect.soft(ids[0]).toMatch(/^qitem-20261002070000-[0-9a-f]{16,}$/);
  expect.soft(ids[1]).toMatch(/^qitem-20261002070001-[0-9a-f]{16,}$/);
  const firstId = must(ids[0], "first preallocated qitem id");
  const file = {
    rootName: "fixture", relPath: "PROGRESS.md", absolutePath: "/fixture/PROGRESS.md", mtime: "2026-10-02", title: null,
    counts: { total: 1, done: 0, blocked: 0, active: 1 },
    rows: [{ line: 1, depth: 0, kind: "checkbox" as const, status: "active" as const, text: firstId }],
  };
  expect.soft(computeLintWarnings(file, false).some((w) => w.ruleId === "qitem-no-label")).toBe(true);
  expect.soft(shortQitemTail(firstId)).toBe(firstId.slice(-8));
  // Both scope consumers fall back to descending ID order without timestamps.
  expect.soft([...ids].sort((a, b) => a < b ? 1 : a > b ? -1 : 0)).toEqual([ids[1], ids[0]]);
});
