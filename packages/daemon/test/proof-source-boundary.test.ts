import { stubOf } from "./helpers/tmux-stub.js";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
const { readProjectReadiness, resolveProjectRoot } = vi.hoisted(() => ({
  readProjectReadiness: vi.fn(), resolveProjectRoot: vi.fn(),
}));
vi.mock("../src/domain/proof/judgments.js", () => ({ readProjectReadiness, resolveProjectRoot }));
import { watchProofSources, type SourceTreeWatcher } from "../src/domain/proof/source-watch.js";
import { EventBus } from "../src/domain/event-bus.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { must } from "./helpers/must.js";
// The domain drives its outbound port; this in-memory fake records each arm and reports full evidence.
const watch = vi.fn<SourceTreeWatcher["watch"]>();
const watcher: SourceTreeWatcher = { watch, unwatched: () => [] };
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it("keeps recursive watching local and filters the ancestor policy watch", () => {
  vi.useFakeTimers();
  const missions = path.resolve("fixture/ancestor/work/initiatives");
  const project = path.resolve("fixture/ancestor");
  resolveProjectRoot.mockReturnValue(project);
  readProjectReadiness.mockReturnValue({ missions: [] });
  const close = vi.fn();
  watch.mockImplementation(() => ({ close }));
  const instance = watchProofSources(missions, vi.fn(), stubOf<EventBus>({ emit: vi.fn() }), { watcher });
  expect(watch.mock.calls.map(([root, options]) => [root, options.recursive])).toEqual([
    [path.dirname(missions), true], [project, false],
  ]);
  const notifyProject = must(watch.mock.calls[1])[2];
  notifyProject("unrelated.txt");
  notifyProject("unrelated.txt");
  vi.advanceTimersByTime(50);
  expect(readProjectReadiness).toHaveBeenCalledTimes(1);
  notifyProject("project.yaml");
  vi.advanceTimersByTime(50);
  expect(readProjectReadiness).toHaveBeenCalledTimes(2);
  notifyProject(null);
  vi.advanceTimersByTime(50);
  expect(readProjectReadiness).toHaveBeenCalledTimes(3);
  instance.close();
  expect(close).toHaveBeenCalledTimes(2);
});

it("closes the recursive watcher when opening the extra policy watcher fails", () => {
  const missions = path.resolve("fixture/ancestor/work/initiatives");
  resolveProjectRoot.mockReturnValue(path.resolve("fixture/ancestor"));
  readProjectReadiness.mockReturnValue({ missions: [] });
  const close = vi.fn();
  watch.mockReturnValueOnce({ close }).mockImplementationOnce(() => { throw new Error("watch unavailable"); });
  const instance = watchProofSources(missions, vi.fn(), stubOf<EventBus>({ emit: vi.fn() }), { watcher });
  expect(instance.observation().state).toBe("unavailable");
  expect(close).toHaveBeenCalledOnce();
  instance.close();
  expect(close).toHaveBeenCalledOnce();
});

it("uses only the existing recursive watcher when the policy root is the same directory", () => {
  const missions = path.resolve("fixture/missions");
  resolveProjectRoot.mockReturnValue(path.dirname(missions));
  readProjectReadiness.mockReturnValue({ missions: [] });
  const close = vi.fn();
  watch.mockReturnValue({ close });
  const instance = watchProofSources(missions, vi.fn(), stubOf<EventBus>({ emit: vi.fn() }), { watcher });
  expect(watch).toHaveBeenCalledOnce();
  instance.close();
  expect(close).toHaveBeenCalledOnce();
});

// workspaces-o9o.38: the claim follows the port's evidence, never the watcher's own word.
function evidenceWatcher(gaps: { current: string[] | null }) {
  const errors: ((err: Error) => void)[] = [];
  const port: SourceTreeWatcher = {
    watch: (_dir, _options, _onChange, onError) => { errors.push(onError); return { close() { return; } }; },
    unwatched: () => gaps.current,
  };
  return { port, fail: (err: Error) => { must(errors[0])(err); } };
}
/** A real bus over an in-memory events table; `pushed()` lists the revisions source-watch pushed on it. */
function realBus() {
  const db = createDb();
  migrate(db, [eventsSchema]);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const emit = vi.spyOn(bus, "emit");
  const pushed = () => emit.mock.calls.flatMap(([event]) => (event.type === "proof.sources_changed" ? [event.revision] : []));
  return { bus, emit, pushed };
}
function legacyRoot() {
  const missions = path.resolve("fixture/missions");
  resolveProjectRoot.mockReturnValue(path.dirname(missions));
  readProjectReadiness.mockReturnValue({ missions: [] });
  return missions;
}

it("names an unavailable first path in malformed sparse watch evidence", () => {
  const missions = legacyRoot();
  const { bus } = realBus();
  const missing: string[] = [];
  missing.length = 1;
  const instance = watchProofSources(missions, vi.fn(), bus, { watcher: evidenceWatcher({ current: missing }).port, log: vi.fn() });
  expect(instance.observation().cause).toMatch(/no live watch on 1 of the watched path\(s\) .*first: \(unavailable\)$/);
  instance.close();
});

it("o9o.38: a gap in the evidence at arming is unavailable with its cause, logged and pushed once", () => {
  const missions = legacyRoot();
  const gaps = { current: ["/w/a", "/w/b"] as string[] | null };
  const { bus, pushed } = realBus(); const invalidate = vi.fn(); const log = vi.fn();
  const instance = watchProofSources(missions, invalidate, bus, { watcher: evidenceWatcher(gaps).port, log });
  const obs = instance.observation();
  expect(obs.cause).toBe(`no live watch on 2 of the watched path(s) under ${path.dirname(missions)} (inotify watch limit reached?); first: /w/a`);
  expect(obs).toEqual({ state: "unavailable", revision: "unavailable", cause: obs.cause });
  expect(pushed()).toEqual(["unavailable"]);
  expect(invalidate).toHaveBeenCalledOnce();
  expect(log.mock.calls.join("\n")).toMatch(/unavailable \(no live watch on 2/);
  instance.close();
});

it("o9o.38: the re-check turns the claim back to watching only on full evidence, and pushes the revision", () => {
  vi.useFakeTimers();
  const missions = legacyRoot();
  const gaps = { current: ["/w/a"] as string[] | null };
  const { bus, pushed } = realBus();
  const instance = watchProofSources(missions, vi.fn(), bus, { watcher: evidenceWatcher(gaps).port, recheckMs: 1000 });
  vi.advanceTimersByTime(1000);
  expect(instance.observation().state).toBe("unavailable");
  gaps.current = [];
  vi.advanceTimersByTime(1000);
  const obs = instance.observation();
  expect(obs.revision).toMatch(/^[0-9a-f]{64}$/);
  expect(obs).toEqual({ state: "watching", revision: obs.revision, verified: true });
  expect(pushed()).toEqual(["unavailable", instance.observation().revision]);
  instance.close();
});

it("o9o.38: a gap that appears later is caught by the re-check while nothing changes", () => {
  vi.useFakeTimers();
  const missions = legacyRoot();
  const gaps = { current: [] as string[] | null };
  const { bus, emit, pushed } = realBus();
  const instance = watchProofSources(missions, vi.fn(), bus, { watcher: evidenceWatcher(gaps).port, recheckMs: 1000 });
  expect(instance.observation().state).toBe("watching");
  expect(emit).not.toHaveBeenCalled();
  gaps.current = ["/w/new"];
  vi.advanceTimersByTime(1000);
  const obs = instance.observation();
  expect(obs.cause).toMatch(/first: \/w\/new$/);
  expect(obs).toEqual({ state: "unavailable", revision: "unavailable", cause: obs.cause });
  expect(pushed()).toEqual(["unavailable"]);
  vi.advanceTimersByTime(3000);
  expect(emit).toHaveBeenCalledOnce();
  instance.close();
});

it("o9o.38: with evidence, it decides even after a watcher error; without evidence, a watcher error stands", () => {
  vi.useFakeTimers();
  const missions = legacyRoot();
  const withEvidence = evidenceWatcher({ current: [] });
  const a = watchProofSources(missions, vi.fn(), realBus().bus, { watcher: withEvidence.port, recheckMs: 1000 });
  withEvidence.fail(new Error("ENOSPC"));
  expect(a.observation()).toEqual({ state: "unavailable", revision: "unavailable", cause: "the file watcher failed: ENOSPC" });
  vi.advanceTimersByTime(1000);
  expect(a.observation().state).toBe("watching");
  a.close();
  const noEvidence = evidenceWatcher({ current: null });
  const b = watchProofSources(missions, vi.fn(), realBus().bus, { watcher: noEvidence.port, recheckMs: 1000 });
  expect(b.observation().state).toBe("watching");
  noEvidence.fail(new Error("ENOSPC"));
  vi.advanceTimersByTime(3000);
  expect(b.observation()).toEqual({ state: "unavailable", revision: "unavailable", cause: "the file watcher failed: ENOSPC" });
  b.close();
});

// workspaces-o9o.134: a platform with no evidence (darwin: the port's unwatched() is null) still claims "watching", but
// says it is unverified and why; a platform with evidence says verified. The claim's state is unchanged, so no client changes.
it("o9o.134: without evidence the claim is watching, unverified, with its cause; with full evidence it is verified", () => {
  const missions = legacyRoot();
  const none = watchProofSources(missions, vi.fn(), realBus().bus, { watcher: evidenceWatcher({ current: null }).port });
  const noneObs = none.observation();
  expect(noneObs.revision).toMatch(/^[0-9a-f]{64}$/);
  expect(noneObs).toEqual({
    state: "watching", revision: noneObs.revision, verified: false,
    cause: "no kernel evidence of the watch on this platform: the file watcher's word only",
  });
  none.close();
  const full = watchProofSources(missions, vi.fn(), realBus().bus, { watcher: evidenceWatcher({ current: [] }).port });
  const fullObs = full.observation();
  expect(fullObs.revision).toMatch(/^[0-9a-f]{64}$/);
  expect(fullObs).toEqual({ state: "watching", revision: fullObs.revision, verified: true });
  full.close();
});

it("o9o.38: close stops the re-check", () => {
  vi.useFakeTimers();
  const missions = legacyRoot();
  const unwatched = vi.fn(() => []);
  const instance = watchProofSources(missions, vi.fn(), realBus().bus, { watcher: { watch: () => ({ close() { return; } }), unwatched }, recheckMs: 1000 });
  const armed = unwatched.mock.calls.length;
  instance.close();
  vi.advanceTimersByTime(5000);
  expect(unwatched).toHaveBeenCalledTimes(armed);
  expect(instance.observation().state).toBe("unavailable");
});

it("o9o.38 review: evidence that cannot be read is unavailable with its cause, and arming does not throw", () => {
  vi.useFakeTimers();
  const missions = legacyRoot();
  const gaps = { current: [] as string[] | null };
  const port: SourceTreeWatcher = {
    watch: () => ({ close() { return; } }),
    unwatched: () => { if (gaps.current === null) throw new Error("could not read this process's inotify watches from /proc/self: EACCES"); return gaps.current; },
  };
  gaps.current = null;
  const { bus, pushed } = realBus();
  const instance = watchProofSources(missions, vi.fn(), bus, { watcher: port, recheckMs: 1000 });
  expect(instance.observation()).toEqual({ state: "unavailable", revision: "unavailable", cause: "the watch evidence could not be read: could not read this process's inotify watches from /proc/self: EACCES" });
  expect(pushed()).toEqual(["unavailable"]);
  gaps.current = [];
  vi.advanceTimersByTime(1000);
  expect(instance.observation().state).toBe("watching");
  instance.close();
});
