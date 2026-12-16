// workspaces-pocg.8 F4: the destination-advisory decision in the domain (domain/seat-destination.ts), its SQLite adapter, and the route's
// one helper that says it in words. The reference for "nothing observable changed" is the OLD closure, copied below verbatim from
// startup.ts at release-7 36c226a75 (raw SQL included): the new path must answer the same JSON, byte for byte, over a matrix of
// destinations on a real database.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { deriveCanonicalSessionName, isHumanSeatSessionRef, parseSessionName } from "../src/domain/session-name.js";
import { findUnmatchedDestination, seatMemberOf, type LocalSeatDirectory } from "../src/domain/seat-destination.js";
import { SqliteLocalSeatDirectory } from "../src/adapters/sqlite-local-seat-directory.js";
import { unmatchedDestinationAdvisory } from "../src/routes/queue.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

/** The closure as it was in startup.ts, verbatim apart from its two inputs. */
function oldTopologyDestinationAdvisory(db: Database.Database, rigRepo: RigRepository, sessionRef: string) {
  const parsed = parseSessionName(sessionRef);
  if (isHumanSeatSessionRef(sessionRef) || parsed.kind !== "canonical") return null;
  const rigs = rigRepo.findUnarchivedRigsByName(parsed.rig);
  if (rigs.length === 0) return null;
  for (const rig of rigs) {
    if (db.prepare(`SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id
        WHERE n.rig_id = ? AND s.session_name = ? LIMIT 1`).get(rig.id, sessionRef)) return null;
    if (db.prepare(`SELECT 1 FROM nodes WHERE rig_id = ? AND
        CASE WHEN instr(logical_id, '.') = 0 THEN logical_id
          WHEN instr(logical_id, '.') > 1 AND instr(logical_id, '.') < length(logical_id)
          THEN substr(logical_id, 1, instr(logical_id, '.') - 1) || '-' || substr(logical_id, instr(logical_id, '.') + 1)
        END = ? LIMIT 1`).get(rig.id, parsed.member)) return null;
  }
  const names = rigs.flatMap((rig) => db.prepare(`SELECT n.logical_id, s.session_name
      FROM nodes n LEFT JOIN sessions s ON s.id =
        (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
      WHERE n.rig_id = ?`).all(rig.id) as { logical_id: string; session_name: string | null }[]);
  const canonicalName = (logicalId: string) => {
    const dot = logicalId.indexOf(".");
    if (dot < 0) return `${logicalId}@${parsed.rig}`;
    return dot > 0 && dot < logicalId.length - 1
      ? deriveCanonicalSessionName(logicalId.slice(0, dot), logicalId.slice(dot + 1), parsed.rig) : null;
  };
  const availableDestinations = [...new Set(names.flatMap((entry) => [
    entry.session_name, canonicalName(entry.logical_id),
  ]).filter((destination): destination is string => !!destination && parseSessionName(destination).kind === "canonical"))].sort();
  return {
    code: "unmatched_destination_seat" as const,
    destinationSession: sessionRef,
    availableDestinations,
    message: `Suspected seat typo: '${sessionRef}' matches no session address of locally known rig '${parsed.rig}'. `
      + `Available destinations: ${availableDestinations.join(", ") || "(none)"}. `
      + "The row keeps the exact destination as typed; this warning does not guarantee pickup or delivery.",
  };
}

function seededDatabase() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = (id: string, name: string, archived = false) => {
    db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?,?,datetime('now'),datetime('now'))").run(id, name);
    if (archived) db.prepare("UPDATE rigs SET archived_at = datetime('now') WHERE id = ?").run(id);
  };
  let sessionSeq = 100;
  const node = (rigId: string, nodeId: string, logicalId: string, sessions: string[] = []) => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?,?,?)").run(nodeId, rigId, logicalId);
    // an explicit, increasing id: "the latest session of a seat" is read by id, and an id left NULL makes a seat's latest session invisible
    for (const name of sessions) db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s-${String(sessionSeq += 1)}`, nodeId, name);
  };
  rig("r-target", "target");
  node("r-target", "n1", "product.ba", ["product-ba@target"]);
  node("r-target", "n2", "product.member.dot");
  node("r-target", "n3", "flat");
  node("r-target", "n4", "product.adopted", ["adopted-alias@target"]);
  node("r-target", "n5", "edge.", []);
  node("r-target", "n6", ".edge", []);
  node("r-target", "n7", "multi.dot.id", ["old-name@target", "newer-name@target"]);
  rig("r-empty", "empty");
  rig("r-archived", "archived-only", true);
  node("r-archived", "n8", "ghost.seat", ["ghost-seat@archived-only"]);
  rig("r-twin-a", "twin");
  node("r-twin-a", "n9", "twin.a");
  rig("r-twin-b", "twin");
  node("r-twin-b", "n10", "twin.b");
  // logical-id order is not address order: the unsorted list differs from the sorted one only here (the first seat's session name sorts last, the second seat's sorts first)
  rig("r-sortme", "sortme");
  node("r-sortme", "n11", "a.one", ["z-late@sortme"]);
  node("r-sortme", "n12", "b.two", ["a-early@sortme"]);
  return { db, rigRepo, directory: new SqliteLocalSeatDirectory(db, rigRepo) };
}

const DESTINATIONS = [
  "product-ba@target", "product-stopped@target", "product-member.dot@target", "flat@target", "adopted-alias@target", "prodcut-ba@target",
  "product.ba@target", "adopted.dot@target", "old-name@target", "newer-name@target", "multi-dot.id@target", "edge.@target", ".edge@target",
  "twin-a@twin", "twin-b@twin", "twin-c@twin", "anything@empty", "ghost-seat@archived-only", "ghost-typo@archived-only", "typo@sortme", "a-one@sortme", "x@unknown-rig", "bare-seat", "human@kernel",
  "", "a@b@c", "UPPER@target",
];

describe("seatMemberOf: the logical-id to seat-name rule, pinned against the SQL CASE it replaced", () => {
  const LOGICAL_IDS = ["flat", "product.ba", "a.b.c", ".lead", "lead.", ".", "..", "x.y.", "pod.member.dot", "a-b.c", "", "p.q-r", "single.", ".single"];
  it("answers what the old SQL answered for every id (including the ids that name nothing)", () => {
    const db = createDb();
    const sql = db.prepare(`SELECT CASE WHEN instr(@id, '.') = 0 THEN @id
        WHEN instr(@id, '.') > 1 AND instr(@id, '.') < length(@id)
        THEN substr(@id, 1, instr(@id, '.') - 1) || '-' || substr(@id, instr(@id, '.') + 1)
      END AS member`);
    for (const id of LOGICAL_IDS) expect(seatMemberOf(id), JSON.stringify(id)).toBe((sql.get({ id }) as { member: string | null }).member);
    db.close();
  });
  it("positive control: the table has ids of every kind (a plain id, a pod member, and ids that name nothing)", () => {
    expect(LOGICAL_IDS.map((id) => seatMemberOf(id))).toEqual(["flat", "product-ba", "a-b.c", null, null, null, null, "x-y.", "pod-member.dot", "a-b-c", "", "p-q-r", null, null]);
  });
});

describe("the new path answers what the old closure answered, byte for byte", () => {
  it("over every destination, on a real database (key order and sentence included)", () => {
    const { db, rigRepo, directory } = seededDatabase();
    const outcomes = DESTINATIONS.map((destination) => {
      const found = findUnmatchedDestination(destination, directory);
      return { destination, now: found ? unmatchedDestinationAdvisory(found) : null, was: oldTopologyDestinationAdvisory(db, rigRepo, destination) };
    });
    for (const outcome of outcomes) expect(JSON.stringify(outcome.now), outcome.destination).toBe(JSON.stringify(outcome.was));
    // positive controls: the matrix has both kinds of answer, and the old closure advised exactly where a typo or a dotted spelling was typed
    const advised = outcomes.filter((outcome) => outcome.was !== null).map((outcome) => outcome.destination);
    expect(advised).toEqual(expect.arrayContaining(["prodcut-ba@target", "product.ba@target", "twin-c@twin", "edge.@target", ".edge@target", "typo@sortme"]));
    // an archived rig is not a known rig: even an address that matches nothing in it is no advice
    expect(advised).not.toContain("ghost-typo@archived-only");
    expect(must(must(outcomes.find((outcome) => outcome.destination === "typo@sortme")).now).availableDestinations).toEqual(["a-early@sortme", "a-one@sortme", "b-two@sortme", "z-late@sortme"]);
    expect(outcomes.filter((outcome) => outcome.was === null).length).toBeGreaterThan(10);
    const typo = must(must(outcomes.find((outcome) => outcome.destination === "prodcut-ba@target")).now);
    expect(typo.availableDestinations).toContain("product-ba@target");
    db.close();
  });
  it("reads no more than membership needs when the address is known: not the seat names, not snapshots or events", () => {
    const { db, directory } = seededDatabase();
    const reads = vi.spyOn(db, "prepare");
    for (const known of ["product-ba@target", "flat@target", "adopted-alias@target", "product-member.dot@target"]) expect(findUnmatchedDestination(known, directory), known).toBeNull();
    const sql = reads.mock.calls.map(([query]) => query).join("\n");
    reads.mockRestore();
    expect(sql, "positive control: the membership reads happened").toContain("SELECT 1 FROM sessions");
    expect(sql).not.toMatch(/\b(?:snapshots|events|node_startup_context)\b/);
    expect(sql).not.toContain("SELECT n.logical_id, s.session_name");
    db.close();
  });
});

describe("findUnmatchedDestination through a fake directory (no database)", () => {
  function fake(rigs: Record<string, { id: string; sessions?: string[]; seats: { logicalId: string; latest?: string | null }[] }[]>): LocalSeatDirectory & { reads: string[] } {
    const reads: string[] = [];
    const all = Object.values(rigs).flat();
    return {
      reads,
      unarchivedRigsNamed: (name) => { reads.push(`rigs:${name}`); return (rigs[name] ?? []).map((rig) => ({ id: rig.id })); },
      hasSessionNamed: (rigId, session) => { reads.push(`session:${rigId}`); return (all.find((rig) => rig.id === rigId)?.sessions ?? []).includes(session); },
      logicalIds: (rigId) => { reads.push(`ids:${rigId}`); return (all.find((rig) => rig.id === rigId)?.seats ?? []).map((seat) => seat.logicalId); },
      seatNames: (rigId) => { reads.push(`names:${rigId}`); return (all.find((rig) => rig.id === rigId)?.seats ?? []).map((seat) => ({ logicalId: seat.logicalId, latestSessionName: seat.latest ? mintSessionName(seat.latest) : null })); },
    };
  }
  const world = { r: [{ id: "r1", sessions: ["alias@r"], seats: [{ logicalId: "dev.one", latest: "dev-one@r" }, { logicalId: "solo" }] }] };

  it("says nothing for a human seat, a non-canonical address, or a rig it does not know", () => {
    const directory = fake(world);
    for (const ref of ["human@kernel", "bare", "dev-one@elsewhere", ""]) expect(findUnmatchedDestination(ref, directory), ref).toBeNull();
  });
  it("says nothing for an address that names a session or a seat, and then reads no seat names", () => {
    const directory = fake(world);
    for (const ref of ["alias@r", "dev-one@r", "solo@r"]) expect(findUnmatchedDestination(ref, directory), ref).toBeNull();
    expect(directory.reads.filter((read) => read.startsWith("names:")), "the names are read only to say what the rig has").toEqual([]);
  });
  it("returns the facts for an unmatched address: the rig, and every address it does have, sorted", () => {
    const directory = fake(world);
    expect(findUnmatchedDestination("dev-oen@r", directory)).toEqual({
      kind: "unmatched-seat", destinationSession: "dev-oen@r", rig: "r", availableDestinations: ["dev-one@r", "solo@r"],
    });
  });
  it("carries facts and no sentence", () => {
    const found = must(findUnmatchedDestination("dev-oen@r", fake(world)));
    expect(Object.keys(found).sort()).toEqual(["availableDestinations", "destinationSession", "kind", "rig"]);
    expect(JSON.stringify(found)).not.toMatch(/Suspected|typo|guarantee/);
  });
  it("two rigs of one name: a match in either is a match; otherwise both rigs' seats are offered", () => {
    const twins = { t: [{ id: "a", seats: [{ logicalId: "x.a" }] }, { id: "b", seats: [{ logicalId: "x.b" }] }] };
    expect(findUnmatchedDestination("x-b@t", fake(twins))).toBeNull();
    expect(findUnmatchedDestination("x-c@t", fake(twins))?.availableDestinations).toEqual(["x-a@t", "x-b@t"]);
  });
});

describe("unmatchedDestinationAdvisory: the one place the sentence is said", () => {
  it("builds the wire shape, in the old key order, with the sentence the CLI shows", () => {
    expect(JSON.stringify(unmatchedDestinationAdvisory({ kind: "unmatched-seat", destinationSession: "wrkr@r", rig: "r", availableDestinations: ["worker@r", "z@r"] }))).toBe(
      JSON.stringify({
        code: "unmatched_destination_seat", destinationSession: "wrkr@r", availableDestinations: ["worker@r", "z@r"],
        message: "Suspected seat typo: 'wrkr@r' matches no session address of locally known rig 'r'. Available destinations: worker@r, z@r. "
          + "The row keeps the exact destination as typed; this warning does not guarantee pickup or delivery.",
      }));
  });
  it("says (none) for a rig with no addresses", () => {
    expect(unmatchedDestinationAdvisory({ kind: "unmatched-seat", destinationSession: "a@e", rig: "e", availableDestinations: [] }).message).toContain("Available destinations: (none). ");
  });
});

// the membership statement, by its distinctive tail (other SQL joins sessions to nodes for other reasons)
const MEMBERSHIP_SQL = /FROM sessions s JOIN nodes n ON n\.id = s\.node_id\s+WHERE n\.rig_id = \? AND s\.session_name = \? LIMIT 1/;

describe("the advisory rule is not in the composition root (workspaces-pocg.8 F4)", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : name.endsWith(".ts") ? [path] : [];
  });
  const SOURCES = walk(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));
  const textOf = (path: string) => SOURCES.find((file) => file.path === path)?.text ?? "";
  it("the population is the daemon's whole source (positive control for every row below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
    expect(textOf("startup.ts").length).toBeGreaterThan(0);
    expect(textOf(join("domain", "seat-destination.ts")).length).toBeGreaterThan(0);
  });
  it("startup.ts holds none of the rule: no SQL over sessions or nodes for membership, no sentence, no CASE", () => {
    const startup = textOf("startup.ts");
    expect(startup).not.toMatch(/instr\(logical_id/);
    expect(startup).not.toMatch(/Suspected seat typo/);
    expect(startup).not.toMatch(MEMBERSHIP_SQL);
    expect(startup).toMatch(/findUnmatchedDestination\(/);
  });
  it("the membership SQL is in one file (the adapter) and the sentence in one file (the route helper)", () => {
    expect(SOURCES.filter((file) => MEMBERSHIP_SQL.test(file.text)).map((file) => file.path)).toEqual([join("adapters", "sqlite-local-seat-directory.ts")]);
    expect(SOURCES.filter((file) => file.text.includes("Suspected seat typo")).map((file) => file.path)).toEqual([join("routes", "queue.ts")]);
  });
  it("the domain module carries no sentence and imports only the session-name grammar", () => {
    const text = textOf(join("domain", "seat-destination.ts"));
    expect([...text.matchAll(/from "([^"]+)"/g)].map((match) => match[1])).toEqual(["./session-name.js"]);
    expect(text).not.toMatch(/Suspected|Available destinations|guarantee pickup/);
  });
  it("the repository no longer carries the advisory's wire type or its sentence", () => {
    const text = textOf(join("domain", "queue-repository.ts"));
    expect(text).not.toMatch(/interface QueueDestinationAdvisory/);
    expect(text).not.toMatch(/Suspected seat typo/);
  });
});
