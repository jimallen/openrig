// workspaces-6ul: SettingsStore keeps the settings rules in the domain (env > file > default, validation, verify-after-write) and
// reaches config.json only through its SettingsFile port; the file mechanics live in adapters/node-settings-file.ts. These rows drive
// the store through an in-memory SettingsFile, with no file at all, and pin the null-object reader the domain falls back to.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialFileRead } from "../src/domain/credential-file.js";
import { NOOP_DIAGNOSTIC_SINK, type DiagnosticSink } from "../src/domain/diagnostic-sink.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { DEFAULT_SETTINGS, SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NodeSettingsFile, openSettingsStore, STDERR_DIAGNOSTIC_SINK } from "../src/adapters/node-settings-file.js";
import { must } from "./helpers/must.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** config.json in memory: `content` null means absent; `refusal` makes every read refuse. */
function memoryFile(content: string | null = null, refusal?: CredentialFileRead & { ok: false }) {
  const file = {
    path: "/mem/.openrig/config.json",
    content,
    writes: 0,
    read: (): CredentialFileRead => refusal ?? (file.content === null
      ? { ok: false, problem: "missing", message: "no config.json" } : { ok: true, content: file.content }),
    exists: () => file.content !== null,
    write: (next: string) => { file.content = next; file.writes++; },
    remove: () => { file.content = null; },
  };
  const port: SettingsFile = file;
  return { file, port };
}

afterEach(() => { delete process.env["OPENRIG_QUEUE_WAKE_RETRY_CAP"]; });

describe("workspaces-9z6: the ui.timezone default is the host zone the adapter supplies", () => {
  it("an unset key resolves to the zone the store was given, asked afresh on every resolve", () => {
    const { port } = memoryFile();
    let host = "Asia/Kolkata";
    const store = new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK, () => host);
    expect(store.resolveOne("ui.timezone")).toMatchObject({ value: "Asia/Kolkata", source: "default", defaultValue: "Asia/Kolkata" });
    host = "Europe/Berlin";
    expect(store.resolveOne("ui.timezone").value).toBe("Europe/Berlin");
  });

  it("a set zone wins over the host zone", () => {
    const { port } = memoryFile(JSON.stringify({ ui: { timezone: "America/Los_Angeles" } }));
    expect(new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK, () => "Asia/Kolkata").resolveOne("ui.timezone")).toMatchObject({ value: "America/Los_Angeles", source: "file" });
  });

  it("with no host zone given, and in the null-object reader that reads nothing, the default is UTC", () => {
    expect(new SettingsStore(memoryFile().port, "/h", {}, NOOP_DIAGNOSTIC_SINK).resolveOne("ui.timezone").value).toBe("UTC");
    expect(DEFAULT_SETTINGS.resolveOne("ui.timezone").value).toBe("UTC");
  });
});

describe("workspaces-6ul: SettingsStore reaches config.json only through its SettingsFile port", () => {
  it("settings-store imports no node:fs, node:os or node:crypto", () => {
    const text = readFileSync(SRC + "domain/user-settings/settings-store.ts", "utf8");
    const imports = text.split("\n").filter((l) => /^import\b/.test(l) && /from\s+["']node:(fs|os|crypto)["']/.test(l));
    expect(imports).toEqual([]);
  });

  it("resolves env > file > default through the port, and path defaults under the home it was given", () => {
    const { port } = memoryFile(JSON.stringify({ queue: { wakeRetryCap: 5 } }));
    const env: Record<string, string | undefined> = {};
    const store = new SettingsStore(port, "/home/x/.openrig", env, NOOP_DIAGNOSTIC_SINK);
    expect(store.resolveOne("queue.wake_retry_cap")).toMatchObject({ value: 5, source: "file" });
    env["OPENRIG_QUEUE_WAKE_RETRY_CAP"] = "7";
    expect(store.resolveOne("queue.wake_retry_cap")).toMatchObject({ value: 7, source: "env" });
    expect(store.resolveOne("queue.wake_swap_grace_seconds")).toMatchObject({ value: 180, source: "default" });
    expect(store.resolveOne("topology.root").value).toBe("/home/x/.openrig/topology");
    expect(store.resolveOne("workspace.specs_root").value).toBe("/home/x/.openrig/workspace/specs");
  });

  // workspaces-ilu0, group C: the overrides come from the environment the store is handed; the process's own is never read.
  it("an override only in the process environment is not seen; one in the handed environment is", () => {
    const { port } = memoryFile(JSON.stringify({ queue: { wakeRetryCap: 5 } }));
    process.env["OPENRIG_QUEUE_WAKE_RETRY_CAP"] = "9";
    expect(new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK).resolveOne("queue.wake_retry_cap")).toMatchObject({ value: 5, source: "file" });
    expect(new SettingsStore(port, "/h", { ["OPENRIG_QUEUE_WAKE_RETRY_CAP"]: "7" }, NOOP_DIAGNOSTIC_SINK).resolveOne("queue.wake_retry_cap")).toMatchObject({ value: 7, source: "env" });
  });

  it("the workspace root and a legacy-named override come from the handed environment", () => {
    const { port } = memoryFile();
    const store = new SettingsStore(port, "/h", { OPENRIG_WORKSPACE_ROOT: "/ws/handed", RIGGED_PORT: "4321" }, NOOP_DIAGNOSTIC_SINK);
    expect(store.resolveOne("workspace.root")).toMatchObject({ value: "/ws/handed", source: "env" });
    expect(store.resolveOne("daemon.port")).toMatchObject({ value: 4321, source: "env" });
    // a workspace-derived default follows the handed root (resolveWorkspaceRootRaw reads the same environment)
    expect(store.resolveOne("workspace.specs_root")).toMatchObject({ source: "default" });
    expect(String(store.resolveOne("workspace.specs_root").value)).toContain("/ws/handed");
  });

  it("the removed context-packs override is refused from the handed environment only", () => {
    const { port } = memoryFile();
    process.env["OPENRIG_CONTEXT_PACKS_ROOT"] = "/old";
    try {
      expect(() => new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK).resolveOne("queue.wake_retry_cap")).not.toThrow();
      expect(() => new SettingsStore(port, "/h", { OPENRIG_CONTEXT_PACKS_ROOT: "/old" }, NOOP_DIAGNOSTIC_SINK).resolveOne("queue.wake_retry_cap")).toThrow(/OPENRIG_CONTEXT_PACKS_ROOT was removed/);
    } finally { delete process.env["OPENRIG_CONTEXT_PACKS_ROOT"]; }
  });

  it("writes and resets through the port, verifying the write by reading it back", () => {
    const { file, port } = memoryFile();
    const store = new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK);
    store.set("queue.wake_retry_cap", "4");
    expect(JSON.parse(must(file.content))).toEqual({ queue: { wakeRetryCap: 4 } });
    store.reset("queue.wake_retry_cap");
    expect(JSON.parse(must(file.content))).toEqual({ queue: {} });
    store.reset();
    expect(file.content).toBeNull();
  });

  it("a refused read throws, naming the fix; a write that does not persist is refused", () => {
    const { port } = memoryFile(null, { ok: false, problem: "wrong_owner", message: "config.json belongs to another user" });
    expect(() => new SettingsStore(port, "/h", {}, NOOP_DIAGNOSTIC_SINK).resolveOne("queue.wake_retry_cap"))
      .toThrow("refusing to read the OpenRig config: config.json belongs to another user");
    const lossy = memoryFile();
    lossy.file.write = () => { lossy.file.writes++; };
    expect(() => { new SettingsStore(lossy.port, "/h", {}, NOOP_DIAGNOSTIC_SINK).set("queue.wake_retry_cap", "4"); }).toThrow(/did NOT persist/);
  });

  it("the config.json adapter creates the folder a first write lands in, as the store's set always did", () => {
    const dir = mkdtempSync(join(tmpdir(), "settings-file-"));
    try {
      const file = new NodeSettingsFile(join(dir, "fresh", ".openrig", "config.json"));
      new SettingsStore(file, dir, {}, NOOP_DIAGNOSTIC_SINK).set("queue.wake_retry_cap", "4");
      expect(JSON.parse(readFileSync(file.path, "utf8"))).toEqual({ queue: { wakeRetryCap: 4 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("DEFAULT_SETTINGS resolves a key to its built-in default and reads nothing; a home-derived key has no default there", () => {
    process.env["OPENRIG_QUEUE_WAKE_RETRY_CAP"] = "9";
    expect(DEFAULT_SETTINGS.resolveOne("queue.wake_retry_cap")).toEqual({ value: 3, source: "default", defaultValue: 3 });
    expect(() => DEFAULT_SETTINGS.resolveOne("topology.root")).toThrow("topology.root has no default without an OpenRig home");
    expect(() => DEFAULT_SETTINGS.resolveOne("policies.claude_compaction.message_file_path")).toThrow(/no default without an OpenRig home/);
  });
});

describe("workspaces-pocg.32.4: SettingsStore reports diagnostics through its DiagnosticSink port", () => {
  function recordingSink() {
    const messages: string[] = [];
    const sink: DiagnosticSink = {
      warn(message: string): void {
        messages.push(message);
      },
    };
    return { messages, sink };
  }

  it("settings-store never names process.stderr", () => {
    const text = readFileSync(SRC + "domain/user-settings/settings-store.ts", "utf8");
    const matches = text.match(/\bprocess\.stderr\b/g) ?? [];
    expect(matches).toEqual([]);
  });

  it("an ignored feed subscription value is reported to the injected sink", () => {
    const { port } = memoryFile(JSON.stringify({ feed: { subscriptions: { "half-baked": { enabled: "yes" } } } }));
    const { messages, sink } = recordingSink();
    const store = new SettingsStore(port, "/h", {}, sink);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(store.listFeedHostSubscriptions()).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("feed.subscriptions.half-baked.enabled ignored");
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it("a reserved or malformed feed subscription segment is reported to the injected sink", () => {
    const { port } = memoryFile(JSON.stringify({
      feed: { subscriptions: { auditLog: { enabled: true }, "bad seg!": { enabled: true }, "ok-host": { enabled: true } } },
    }));
    const { messages, sink } = recordingSink();
    const store = new SettingsStore(port, "/h", {}, sink);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(store.listFeedHostSubscriptions()).toEqual([{ hostId: "ok-host", enabled: true }]);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain("feed.subscriptions.auditLog ignored");
      expect(messages[1]).toContain("feed.subscriptions.bad seg! ignored");
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it("rejected context-pressure policy, env override, and file value are each reported to the injected sink, never process.stderr", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // 1. Context-pressure pair rejected (warning >= critical)
      const pairRec = recordingSink();
      const pairStore = new SettingsStore(
        memoryFile(JSON.stringify({ health: { contextPressure: { warningPercent: 95, criticalPercent: 90 } } })).port,
        "/h",
        {},
        pairRec.sink,
      );
      expect(pairStore.resolveContextPressurePolicy()).toEqual({ warningPercent: 95, criticalPercent: 99 });
      expect(pairRec.messages).toHaveLength(1);
      expect(pairRec.messages[0]).toContain("context-pressure policy rejected");

      // 2. Invalid env override rejected
      const envRec = recordingSink();
      const envStore = new SettingsStore(
        memoryFile().port,
        "/h",
        { OPENRIG_POLICIES_CLAUDE_COMPACTION_THRESHOLD_PERCENT: "80abc" },
        envRec.sink,
      );
      expect(envStore.resolveOne("policies.claude_compaction.threshold_percent")).toMatchObject({ value: 80, source: "default" });
      expect(envRec.messages).toHaveLength(1);
      expect(envRec.messages[0]).toContain("env override for policies.claude_compaction.threshold_percent rejected");

      // 3. Invalid file value rejected
      const fileRec = recordingSink();
      const fileStore = new SettingsStore(
        memoryFile(JSON.stringify({ daemon: { port: 99999 } })).port,
        "/h",
        {},
        fileRec.sink,
      );
      expect(fileStore.resolveOne("daemon.port")).toMatchObject({ value: 7433, source: "default" });
      expect(fileRec.messages).toHaveLength(1);
      expect(fileRec.messages[0]).toContain("file value for daemon.port rejected");

      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  });

  it("STDERR_DIAGNOSTIC_SINK and openSettingsStore route warnings to process.stderr with single-newline framing", () => {
    const writes: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const dir = mkdtempSync(join(tmpdir(), "settings-diag-"));
    try {
      STDERR_DIAGNOSTIC_SINK.warn("plain warning");
      STDERR_DIAGNOSTIC_SINK.warn("already-terminated\n");
      expect(writes).toEqual(["plain warning\n", "already-terminated\n"]);

      writes.length = 0;
      const store = openSettingsStore(join(dir, "config.json"));
      store.set("daemon.port", "7434");
      expect(writes).toEqual([]);
    } finally {
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
