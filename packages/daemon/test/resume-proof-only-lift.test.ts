// workspaces-a01a (egy6.12 Q002, CoS ruling 2026-11-26): only the resume-proof rule can lift a resume id's `unproven` mark.
// A caller convention is not the guarantee: the store's lift takes a ResumeProof, which only domain/resume-proof.ts mints
// (for a prompt that proves the current occupant), and both stores refuse anything else and write nothing.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import * as resumeProof from "../src/domain/resume-proof.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function unprovenSeat() {
  const db = createFullTestDb();
  open.push(db);
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const node = repo.addNode(repo.createRig("r").id, mintLogicalId("dev.impl"), { runtime: "claude-code" }).id;
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at, resume_type, resume_token, resume_last_probe_status) VALUES ('s1', ?, 'dev-impl@r', 'running', '2020-01-01 00:00:01', 'claude_id', 'tok', 'unproven')").run(node);
  const registry = new SessionRegistry(new SqliteSessionRecords(db));
  const status = (): unknown => db.prepare("SELECT resume_last_probe_status AS s, resume_last_verified IS NULL AS never FROM sessions WHERE id = 's1'").get();
  return { registry, records: new SqliteSessionRecords(db), status };
}

/** Call a store's lift with a value the type system would refuse: what a caller outside the rule could try at run time. */
function forgedLift(store: object, forged: unknown): boolean {
  const lift = Reflect.get(store, "confirmResumeProven") as (this: object, value: unknown) => boolean;
  return lift.call(store, forged);
}

describe("a01a: nothing but the resume-proof rule lifts the unproven mark", () => {
  const forgeries: readonly (readonly [string, unknown])[] = [
    ["the session id itself", "s1"],
    ["a look-alike object", { sessionId: "s1", id: "s1" }],
    ["nothing", undefined],
  ];

  it.each(forgeries)("the session port refuses %s and writes nothing", (_name, forged) => {
    const w = unprovenSeat();
    expect(forgedLift(w.records, forged)).toBe(false);
    expect(w.status()).toEqual({ s: "unproven", never: 1 });
  });

  it.each(forgeries)("the legacy registry refuses %s and writes nothing", (_name, forged) => {
    const w = unprovenSeat();
    expect(forgedLift(w.registry, forged)).toBe(false);
    expect(w.status()).toEqual({ s: "unproven", never: 1 });
  });

  it("the rule's module exports no way to mint a proof: only the rule and the read-only helpers", () => {
    expect(Object.keys(resumeProof).sort()).toEqual(["confirmResumeProvenByPrompt", "isResumeProof", "provenSessionOf"]);
  });
});
