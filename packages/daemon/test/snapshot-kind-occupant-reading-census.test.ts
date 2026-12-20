// workspaces-xdac4: census of how each snapshot kind reads a seat's occupant (src/domain/snapshot-occupant-reading.ts). The kinds are
// derived from the source, so a new capture kind fails here until it has a decision. The post-reboot rows themselves are in
// xdac4-periodic-capture-after-host-loss.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { OCCUPANT_READING_BY_KIND, occupantReadingOf } from "../src/domain/snapshot-occupant-reading.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

type Row = "running" | "detached" | "exited*";

describe("snapshot kinds and how they read occupants after a host loss (workspaces-xdac4)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  beforeEach(() => { db = createFullTestDb(); setup = createTestApp(db); });
  afterEach(() => { db.close(); });

  /** One seat of the rig, its rows oldest first, each with a saved native conversation. "exited*" = stopped on purpose. */
  function addSeat(rigId: Parameters<typeof setup.rigRepo.addNode>[0], name: string, rows: Row[]) {
    const { rigRepo, sessionRegistry } = setup;
    const node = rigRepo.addNode(rigId, mintLogicalId(name), { runtime: "claude-code" });
    const made = rows.map((state, i) => {
      const row = sessionRegistry.registerSession(node.id, mintSessionName(`${name}@eztrack`));
      updateResumeToken(sessionRegistry, row.id, "claude_name", `${name}-native-${String(i)}`, "hook");
      if (state === "exited*") sessionRegistry.markIntentionallyStopped(row.id);
      else forceSessionStatus(sessionRegistry, row.id, state);
      return row;
    });
    return { node, made };
  }

  /** eztrack after the reboot: a seat that came back (running), a seat whose row boot reconcile detached, a seat stopped on purpose
   *  before the reboot, and a seat whose detached row a later deliberate stop left behind. */
  function rebootedRig() {
    const rig = setup.rigRepo.createRig("eztrack");
    return {
      rig,
      back: addSeat(rig.id, "build.impl", ["running"]),
      lost: addSeat(rig.id, "exec.cos", ["detached"]),
      stopped: addSeat(rig.id, "verify.qa", ["exited*"]),
      stoppedBehind: addSeat(rig.id, "verify.ops", ["detached", "exited*"]),
    };
  }

  describe("census: every snapshot kind the daemon captures has a decision, and captures as decided", () => {
    // Kinds are derived from the source: the literal kind of every captureSnapshot / captureSkippingUnreadable call (not their
    // declarations), plus the
    // kind the snapshot route defaults to. A new capture site joins this census without anyone listing it, and fails it until
    // snapshot-occupant-reading.ts decides how that kind reads occupants.
    const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
    const sources = readdirSync(srcRoot, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => readFileSync(join(srcRoot, path), "utf8"));
    const kindsAt = (pattern: RegExp) => sources.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1] ?? ""));
    const derived = [...new Set([
      ...kindsAt(/(?<!function )captureSnapshot\(\s*[^,()]+,\s*"([^"]+)"/g),
      ...kindsAt(/(?<!function )captureSkippingUnreadable\(\s*[^,()]+,[^,()]+,\s*"([^"]+)"/g),
      ...kindsAt(/body\["kind"\]\s*:\s*"([^"]+)"/g),
    ])].sort();

    it("positive control: the scan finds the five kinds captured at 72c558634f", () => {
      expect(derived).toEqual(["auto-periodic", "auto-pre-down", "auto-rehydrate", "manual", "pre_restore"]);
    });

    it("every kind captured in the source has a decision, and every decision names a kind the source captures", () => {
      expect(Object.keys(OCCUPANT_READING_BY_KIND).sort()).toEqual(derived);
    });

    // An operator may name any kind through the route; one no source names stands for them, and reads as the default (manual).
    it.each([...derived, "operator-chosen-kind"])("%s", (kind) => {
      const { rig, back, lost, stopped, stoppedBehind } = rebootedRig();
      const occupants = setup.snapshotCapture.captureSnapshot(rig.id, kind).data.activeOccupantsByNode;
      // The oracle is the decision table itself (an undecided kind reads as manual), not occupantReadingOf.
      const decided = Object.entries(OCCUPANT_READING_BY_KIND).find(([name]) => name === kind)?.[1] ?? OCCUPANT_READING_BY_KIND.manual;
      expect(occupantReadingOf(kind)).toBe(decided);
      const lostOccupant = decided === "lost-occupants" ? { kind: "resolved", sessionId: lost.made[0]?.id } : { kind: "absent" };
      expect({
        back: occupants?.[back.node.id], lost: occupants?.[lost.node.id], stopped: occupants?.[stopped.node.id], stoppedBehind: occupants?.[stoppedBehind.node.id],
      }).toEqual({
        back: { kind: "resolved", sessionId: back.made[0]?.id }, lost: lostOccupant, stopped: { kind: "absent" }, stoppedBehind: { kind: "absent" },
      });
    });

    it("the decisions as made for workspaces-xdac4: the three automatic captures a restore prefers read lost occupants", () => {
      expect(OCCUPANT_READING_BY_KIND).toEqual({
        "auto-rehydrate": "lost-occupants", "auto-pre-down": "lost-occupants", "auto-periodic": "lost-occupants",
        manual: "running-only", pre_restore: "running-only",
      });
    });
  });
});
