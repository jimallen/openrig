import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { systemClock } from "../src/adapters/system-clock.js";
// workspaces-ct2, verify-sec2 F1: codex-seat-home copies a shared Codex profile into the seat home with writeReplacingWith. An entry
// swapped in at that copy's temp name used to surface as a plain Error, which NodeLauncher and SuccessorSessionLauncher treat as an
// ordinary seeding failure: they launched on the SHARED CODEX_HOME (a foreign session identity risk). A swap is a credential refusal now,
// and both launchers stop on it before any session is made. Real files in a private temp folder; only the swap is simulated, at the moment
// the profile copy's temp file is created.
import * as nodePath from "node:path";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

const swap = vi.hoisted(() => ({ victim: "", fired: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const isProfileCopyTemp = (file: unknown): file is string =>
    typeof file === "string" && /\/\.p\.config\.toml\.openrig-\d+-[0-9a-z]+\.tmp$/.test(file);
  const openSync = ((file: import("node:fs").PathLike, flags: import("node:fs").OpenMode, mode?: import("node:fs").Mode | null) => {
    const fd = real.openSync(file, flags, mode);
    const exclusive = typeof flags === "number" && (flags & real.constants.O_CREAT) !== 0 && (flags & real.constants.O_EXCL) !== 0;
    if (swap.victim && exclusive && isProfileCopyTemp(file)) {
      real.unlinkSync(file);
      real.symlinkSync(swap.victim, file);
      swap.fired += 1;
    }
    return fd;
  }) as typeof real.openSync;
  return { ...real, default: { ...real, openSync }, openSync };
});

import fs from "node:fs";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { TmuxAdapter, type TmuxResult } from "../src/adapters/tmux.js";
import { nodeCredentialFileReader } from "../src/adapters/node-credential-file-reader.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

/** A tmux host that records the sessions it is asked to create and runs nothing else (the seat-credential-refusal precedent). */
class CountingTmux extends TmuxAdapter {
  readonly created: string[] = [];
  constructor() { super(() => Promise.reject(new Error("stand-in: no exec")), undefined, () => Promise.reject(new Error("stand-in: no exec"))); }
  override createSession(name: string): Promise<TmuxResult> { this.created.push(name); return Promise.resolve({ ok: true }); }
}

let dir: string;
let codex: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), "ct2-seat-swap-")));
  codex = nodePath.join(dir, "codex");
  fs.mkdirSync(codex, { mode: 0o700 });
  // A shared profile the rule accepts (this user's, 0600, no identity variables): the seat home copies it with writeReplacingWith.
  fs.writeFileSync(nodePath.join(codex, "p.config.toml"), "model = \"m\"\n", { mode: 0o600 });
  fs.chmodSync(nodePath.join(codex, "p.config.toml"), 0o600);
  swap.victim = nodePath.join(dir, "victim.txt");
  fs.writeFileSync(swap.victim, "keep me\n", { mode: 0o600 });
});
afterEach(() => {
  swap.victim = "";
  swap.fired = 0;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a temp-name swap at a seat home's profile copy stops the launch like a refusal (workspaces-ct2, verify-sec2 F1)", () => {
  it("NodeLauncher: seat_credential_refused naming the profile, and no session is created on the shared home", async () => {
    const db = createFullTestDb();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigRepo.createRig("swap-rig");
    rigRepo.addNode(rig.id, mintLogicalId("verify-qa"), { role: "qa", runtime: "codex" });
    const tmux = new CountingTmux();
    const launcher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), sessionRegistry: new SessionRegistry(new SqliteSessionRecords(db)), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(new SqliteRigEventLog(db)), tmuxAdapter: tmux, sessionEnv: { OPENRIG_HOME: nodePath.join(dir, "openrig"), CODEX_HOME: codex }, credentialFiles: nodeCredentialFileReader, codexSeatHomeFs: nodeCodexSeatHomeFs, db });
    const result = await launcher.launchNode(rig.id, mintLogicalId("verify-qa"));
    expect(swap.fired).toBe(1);
    expect(result).toMatchObject({ ok: false, code: "seat_credential_refused" });
    if (!result.ok) expect(result.message).toMatch(/p\.config\.toml was replaced while it was written/);
    expect(tmux.created).toEqual([]);
    expect(fs.readFileSync(swap.victim, "utf-8")).toBe("keep me\n");
    db.close();
  });

  it("SuccessorSessionLauncher: seat_credential_refused before the retiree is touched, no replacement started", async () => {
    const db = createFullTestDb();
    const tmux = new CountingTmux();
    const launcher = new SuccessorSessionLauncher(tmux, new SqliteDiscoveryRepository(db), { monotonicClock: { nowMs: () => Date.now() }, host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, clock: systemClock,
      sessionEnv: { OPENRIG_HOME: nodePath.join(dir, "openrig"), CODEX_HOME: codex },
      seatCwdFault: () => null,
      sleep: async () => { await Promise.resolve(); },
    });
    const result = await launcher.createSuccessor({ beforeReplacement: () => { return; },
      node: { id: mintNodeId("node-1"), runtime: "codex", cwd: "/w" },
      departingSessionName: mintSessionName("dev-impl@rig"),
      occupantGeneration: "g-1",
    });
    expect(swap.fired).toBe(1);
    expect(result).toMatchObject({ ok: false, code: "seat_credential_refused", replacementStarted: false });
    if (!result.ok) expect(result.message).toMatch(/p\.config\.toml was replaced while it was written/);
    expect(tmux.created).toEqual([]);
    expect(fs.readFileSync(swap.victim, "utf-8")).toBe("keep me\n");
    db.close();
  });
});
