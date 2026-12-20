// workspaces-kpp: the resume-metadata refresher's Claude scrape writes follow sl1's fork-only rule, as its Codex write already
// does: a forked seat whose own id is pending never records an id another row holds (in a fork's process that is its parent's
// conversation). Both scrape sites: the live PID-keyed session file at shutdown, and the status-line sidecar's null-fill.
// A same-node continuation (not a fork) still records the id it resumed. Real registry and schema; a fork's parent on ANOTHER
// node is workspaces-dnec's refusal, not pinned here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeResumeMetadataFiles } from "../src/adapters/node-resume-metadata-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { psStartText } from "./helpers/process-start-instant.js";
const PARENT = "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001";
const OWN = "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e002";
const SEAT = mintSessionName("worker@kpp-scrape");
// A start the process table dated, as the domain stamps it (workspaces-43k2.99): the same instant as 2020-01-01T01:00:00Z.
const STARTED = psStartText(Date.parse("2020-01-01T01:00:00Z"));

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A Claude seat handed over once on the same node: the retiree's superseded row holds PARENT, the successor's running row none. */
/** `site` picks the one source that reports `observed`: the PID-keyed session file, or the sidecar (the other reports nothing). */
function handedOver(forked: boolean, observed: string, site: "session-file" | "sidecar") {
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kpp-claude-scrape-"));
  const configDir = path.join(root, ".claude");
  const file = path.join(configDir, "sessions", "901.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ name: SEAT, sessionId: site === "session-file" ? observed : "not-a-session-id" }));
  fs.utimesSync(file, new Date("2020-01-01T02:00:00Z"), new Date("2020-01-01T02:00:00Z"));
  cleanups.push(() => { fs.unlinkSync(file); fs.rmdirSync(path.dirname(file)); fs.rmdirSync(configDir); fs.rmdirSync(root); });
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("kpp-scrape");
  const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", cwd: root });
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const retiree = registry.registerSession(node.id, mintSessionName(SEAT));
  updateResumeToken(registry, retiree.id, "claude_id", PARENT, "hook");
  forceSessionStatus(registry, retiree.id, "superseded");
  const successor = registry.registerSession(node.id, SEAT);
  forceSessionStatus(registry, successor.id, "running");
  seedSeatBinding(registry, node.id, { tmuxSession: SEAT, tmuxPane: "%1" });
  if (forked) db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(node.id);
  const rows = [
    { pid: 900, ppid: 1, pgid: 900, tpgid: 901, executableName: "bash", command: "bash", startedAt: STARTED },
    { pid: 901, ppid: 900, pgid: 901, tpgid: 901, executableName: "claude", command: `claude --name ${SEAT}`, startedAt: STARTED },
  ];
  const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), host: fixedHostEnvironment(),
    sessionRecords: registry.sessionRecords,
    tmuxAdapter: tmuxStub({ getPanePid: vi.fn(() => Promise.resolve(900)) }),
    homeDir: root,
    claudeConfigDir: configDir,
    files: nodeResumeMetadataFiles,
    listClaudeProcesses: vi.fn(() => Promise.resolve(rows)),
    probeClaudeResume: vi.fn(() => Promise.resolve("resumable" as const)),
    contextUsageStore: { readSidecar: () => (site === "sidecar" ? { ok: true as const, data: { session_id: observed } } : { ok: false as const, reason: "missing_sidecar" }) },
    sleep: () => Promise.resolve(),
    clock: systemClock, monotonicClock: nodeMonotonicClock,
  });
  const session = { sessionId: successor.id, sessionName: SEAT, runtime: "claude-code", resumeType: null, resumeToken: null, cwd: root };
  const token = (id: string) => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(id) as { resume_token: string | null }).resume_token;
  return { refresher, session, token, successorId: successor.id, retireeId: retiree.id };
}

describe("workspaces-kpp: the refresher's Claude scrape writes never give a fork its parent's id", () => {
  for (const [label, site, fillNullOnly] of [["the live session file at shutdown", "session-file", false], ["the status-line sidecar's null-fill", "sidecar", true]] as const) {
    describe(label, () => {
      it("a forked seat's running row does not take the id the retiree's row holds", async () => {
        const f = handedOver(true, PARENT, site);
        await f.refresher.refresh([f.session], { fillNullOnly });
        expect(f.token(f.successorId)).toBeNull();
        expect(f.token(f.retireeId), "the parent's own row keeps its id").toBe(PARENT);
      });

      it("control: a forked seat records its OWN new id", async () => {
        const f = handedOver(true, OWN, site);
        await f.refresher.refresh([f.session], { fillNullOnly });
        expect(f.token(f.successorId)).toBe(OWN);
      });

      it("a same-node continuation (not a fork) records the id it resumed", async () => {
        const f = handedOver(false, PARENT, site);
        await f.refresher.refresh([f.session], { fillNullOnly });
        expect(f.token(f.successorId)).toBe(PARENT);
      });
    });
  }
});
