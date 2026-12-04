import { describe, expect, it } from "vitest";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { piLiveIdentityMatchesResume, type PiSeatLiveIdentity } from "../src/domain/pi-seat-identity.js";
import { classifyPaneRuntimeMatch } from "../src/domain/seat-identity-reconciler.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { seatId } from "../src/domain/seat/seat.js";
import { sessionName } from "../src/domain/session-name.js";
import type { SeatTerminalSurface } from "../src/domain/seat-terminal.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

describe("Roadmap #41 — Pi pane classification, domain identity proof & resume probe", () => {
  it("classifyPaneRuntimeMatch catches bare shells and foreign runtimes on Pi panes", () => {
    expect(classifyPaneRuntimeMatch("pi", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("node", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("zsh", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("-bash", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("codex", "pi")).toBe("mismatch");
  });

  it("piLiveIdentityMatchesResume requires ready + alive + unexited + existing matching sessionFile", () => {
    const good: PiSeatLiveIdentity = {
      ready: true,
      alive: true,
      exited: false,
      sessionFile: "/state/s1/sessions/abc.jsonl",
      sessionFileExists: true,
      launchId: "l-1",
    };
    expect(piLiveIdentityMatchesResume(good, "/state/s1/sessions/abc.jsonl")).toBe(true);
    expect(piLiveIdentityMatchesResume(good, "/state/s1/sessions/other.jsonl")).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, ready: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, alive: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, exited: true }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, sessionFileExists: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume(null, good.sessionFile)).toBe(false);
  });

  it("assessNativeResumeProbe handles Pi verified, unverified, exited, error, and bare-shell states", () => {
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] READY", piResumeIdentityVerified: true }).status).toBe("resumed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] READY", piResumeIdentityVerified: false }).status).toBe("inconclusive");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "zsh", paneContent: "$ ", piResumeIdentityVerified: true }).status).toBe("failed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] EXITED pi exited (code 1)", piResumeIdentityVerified: true }).status).toBe("failed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] ERROR launch: boom", piResumeIdentityVerified: true }).status).toBe("failed");
  });

  it("rebindAndVerifyPaneIdentity proves Pi exact resume identity via the domain port and refuses without it", async () => {
    const db = createFullTestDb();
    try {
      const rId = rigId("rig-pi-41");
      const nId = nodeId("node-pi-41");
      const lId = logicalId("dev.pi");
      const sName = sessionName("dev-pi@rig");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "rig", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES (?, ?, ?, ?, ?)").run(nId, rId, lId, "pi", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, '%1')").run("b-1", nId, sName);

      const tmux: Pick<SeatTerminalSurface, "listPanes" | "getPanePid" | "getPaneCommand"> = {
        listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]),
        getPanePid: () => Promise.resolve(4242),
        getPaneCommand: () => Promise.resolve("node"),
      };

      const expectedFile = "/state/dev-pi@rig/sessions/s1.jsonl";
      const sessionRecords = new SqliteSessionRecords(db);
      const baseInput = {
        db,
        sessionRecords,
        seatWriter: new SqliteSeatWriter(db, new SessionRegistry(db, sessionRecords)),
        tmux,
        seat: seatId(rId, lId),
        nodeId: nId,
        sessionName: sName,
        runtime: "pi",
        expectedResumeToken: expectedFile,
        requireExactResumeLineage: true,
      };

      // Fail-closed when no reader is supplied.
      const noReader = await rebindAndVerifyPaneIdentity(baseInput);
      expect(noReader.ok).toBe(false);

      // Fail-closed when sidecar serves a different session file.
      const wrongSession = await rebindAndVerifyPaneIdentity({
        ...baseInput,
        piIdentityReader: () => ({
          ready: true, alive: true, exited: false, sessionFile: "/state/other.jsonl", sessionFileExists: true, launchId: "l1",
        }),
      });
      expect(wrongSession.ok).toBe(false);

      // Succeeds when live sidecar matches exact session file on disk and pane is not a shell.
      const verified = await rebindAndVerifyPaneIdentity({
        ...baseInput,
        piIdentityReader: () => ({
          ready: true, alive: true, exited: false, sessionFile: expectedFile, sessionFileExists: true, launchId: "l1",
        }),
      });
      expect(verified).toEqual({ ok: true, pane: "%1", pid: 4242, command: "node" });
    } finally {
      db.close();
    }
  });

  it("PiRuntimeAdapter.readLiveIdentity implements the port against runner-state.json", () => {
    const stateRoot = "/state/pi";
    const sName = "dev-pi@rig";
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = `${paths.sessionsDir}/sess-1.jsonl`;
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const files: Record<string, string> = {
      [paths.runnerStatePath]: JSON.stringify({
        ready: true,
        launchId: "l-9",
        sessionFile,
        updatedAt: new Date(nowMs).toISOString(),
        aliveAt: new Date(nowMs - 5_000).toISOString(),
      }),
      [sessionFile]: "{}\n",
    };
    const adapter = new PiRuntimeAdapter({
      tmux: {} as TmuxAdapter,
      fsOps: {
        readFile: (p) => { if (!(p in files)) throw new Error("ENOENT"); return files[p]!; },
        writeFile: () => undefined,
        exists: (p) => p in files,
        mkdirp: () => undefined,
      },
      stateRoot,
      runnerEntryPath: "/fake/pi-runner.js",
      now: () => new Date(nowMs),
    });

    expect(adapter.readLiveIdentity(sName)).toEqual({
      ready: true,
      alive: true,
      exited: false,
      sessionFile,
      sessionFileExists: true,
      launchId: "l-9",
    });

    // Missing session file on disk is honestly reported.
    delete files[sessionFile];
    expect(adapter.readLiveIdentity(sName)?.sessionFileExists).toBe(false);
  });
});
