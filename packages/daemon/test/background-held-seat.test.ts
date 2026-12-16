// workspaces-l6g3 (b): the pure judgement and the notice text for "a seat's conversation moved to a Claude background session". The shapes come from what was
// MEASURED (handoffs/workspaces-l6g3-design-b.md): the slash move forks into a NEW session id and the row's cwd is the pane's cwd, so the join is the seat's
// folder, corroborated by the seat's pane being gone, never the session id.
import { describe, expect, it } from "vitest";
import {
  BACKGROUND_HELD_SEAT_TAG, backgroundHeldSeatNotice, judgeBackgroundHeldSeats, type BackgroundSession, type PaneObservation, type WatchedSeat,
} from "../src/domain/background-held-seat.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const HOME = "/home/jima/.claude";
function seat(logical: string, rig: string, cwd: string, pane: PaneObservation, home = HOME): WatchedSeat {
  return { sessionName: mintSessionName(`${logical.replace(/\./g, "-")}@${rig}`), logicalId: mintLogicalId(logical), rigId: mintRigId(`rig-${rig}`), rigName: rig, cwd, home, pane };
}
function bg(id: string, cwd: string, home = HOME): BackgroundSession {
  return { id, sessionId: `${id}-bcf7-4d25-838a-b10fb53a8395`, cwd, home };
}
const COS_DIR = "/work/eztrack/.workspaces/exec-cos";
const IMPL_DIR = "/work/eztrack/.workspaces/build-impl";

describe("judgeBackgroundHeldSeats", () => {
  it("a seat whose pane is gone and whose folder holds one background session is held by it", () => {
    const verdicts = judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("7bb58631", COS_DIR)]);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ kind: "held", seat: { logicalId: "exec.cos" }, session: { id: "7bb58631" } });
  });

  it("the join is the folder, never the session id: a background row with a session id unrelated to the seat still holds it", () => {
    const verdicts = judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [{ id: "a54906a3", sessionId: "a54906a3-bcf7-4d25-838a-b10fb53a8395", cwd: COS_DIR, home: HOME }]);
    expect(verdicts.map((v) => v.kind)).toEqual(["held"]);
  });

  it.each<PaneObservation>(["present", "unknown"])("a pane that is %s is no corroboration: a background session in the folder is not reported", (pane) => {
    expect(judgeBackgroundHeldSeats([seat("build.impl", "eztrack", IMPL_DIR, pane)], [bg("7bb58631", IMPL_DIR)])).toEqual([]);
  });

  it("a background session in another folder holds nothing, and neither does a folder with no background session", () => {
    expect(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("7bb58631", IMPL_DIR)])).toEqual([]);
    expect(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [])).toEqual([]);
  });

  it("a folder that only prefixes another is not the same folder", () => {
    expect(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("7bb58631", `${COS_DIR}-old`), bg("11111111", `${COS_DIR}/sub`)])).toEqual([]);
  });

  it("a session listed under another Claude config home does not hold the seat", () => {
    expect(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone", "/home/jima/.claude-b")], [bg("7bb58631", COS_DIR)])).toEqual([]);
  });

  it("two seats in one folder: UNKNOWN naming both, whichever pane is gone", () => {
    const a = seat("build.impl", "eztrack", IMPL_DIR, "gone"); const b = seat("build.impl2", "eztrack", IMPL_DIR, "present");
    for (const seats of [[a, b], [b, a]]) {
      const verdicts = judgeBackgroundHeldSeats(seats, [bg("7bb58631", IMPL_DIR)]);
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0]).toMatchObject({ kind: "unknown", reason: "shared_cwd" });
      if (verdicts[0]?.kind === "unknown") expect(verdicts[0].seats.map((s) => s.logicalId)).toEqual(["build.impl", "build.impl2"]);
    }
  });

  it("one seat and two background sessions in its folder: UNKNOWN naming both sessions", () => {
    const verdicts = judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("bbbbbbbb", COS_DIR), bg("aaaaaaaa", COS_DIR)]);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ kind: "unknown", reason: "several_sessions" });
    if (verdicts[0]?.kind === "unknown") expect(verdicts[0].sessions.map((s) => s.id)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
  });

  it("independent folders are judged independently", () => {
    const verdicts = judgeBackgroundHeldSeats(
      [seat("exec.cos", "eztrack", COS_DIR, "gone"), seat("build.impl", "eztrack", IMPL_DIR, "present")],
      [bg("7bb58631", COS_DIR), bg("22222222", IMPL_DIR)],
    );
    expect(verdicts.map((v) => (v.kind === "held" ? v.seat.logicalId : "unknown"))).toEqual(["exec.cos"]);
  });
});

describe("backgroundHeldSeatNotice", () => {
  const held = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("7bb58631", COS_DIR)])[0]);

  it("names the seat, the background id, the folder and the stop remedy, and says OpenRig stopped nothing", () => {
    const notice = backgroundHeldSeatNotice(held);
    expect(notice.itemId).toBe("bg-held-exec-cos-eztrack-7bb58631");
    expect(notice.summary).toBe("exec.cos of eztrack is held by Claude background session 7bb58631");
    expect(notice.tags).toEqual([BACKGROUND_HELD_SEAT_TAG]);
    expect(notice.body).toContain(`exec.cos (exec-cos@eztrack) left its pane`);
    expect(notice.body).toContain(`in its folder ${COS_DIR}: background session 7bb58631 (session 7bb58631-bcf7-4d25-838a-b10fb53a8395)`);
    expect(notice.body).toContain("`claude stop 7bb58631`");
    expect(notice.body).toContain("`claude attach 7bb58631`");
    expect(notice.body).toContain("OpenRig did not stop it and will not.");
  });

  it("the same hold gives the same id; another background id gives another", () => {
    const again = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("7bb58631", COS_DIR)])[0]);
    const other = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("99999999", COS_DIR)])[0]);
    expect(backgroundHeldSeatNotice(again).itemId).toBe(backgroundHeldSeatNotice(held).itemId);
    expect(backgroundHeldSeatNotice(other).itemId).not.toBe(backgroundHeldSeatNotice(held).itemId);
  });

  it("control: an id that is not a plain id is never echoed into a command", () => {
    const hostile = "x; rm -rf ~ `id`";
    const verdict = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg(hostile, COS_DIR)])[0]);
    const notice = backgroundHeldSeatNotice(verdict);
    expect(notice.body).not.toContain("claude stop x");
    expect(notice.body).not.toContain("claude attach x");
    expect(notice.body).toContain("`claude stop <id>`");
    expect(notice.itemId).toMatch(/^bg-held-exec-cos-eztrack-[0-9a-f]{12}$/);
  });

  it("defence in depth: an id that reached the domain anyway is shown nowhere, not in the summary, the body or the item id (verify-sec F2)", () => {
    const fake = "9aeafc28\n`claude stop a54906a3` stops the real session";
    const verdict = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [{ ...bg(fake, COS_DIR), sessionId: `${fake}-x` }])[0]);
    const notice = backgroundHeldSeatNotice(verdict);
    for (const text of [notice.summary, notice.body, notice.itemId]) {
      expect(text).not.toContain("claude stop a54906a3");
      expect(text).not.toContain("stops the real session");
    }
    expect(notice.body.split("\n").filter((line) => line.startsWith("`claude stop"))).toEqual([]);
  });

  it("an UNKNOWN shows no id that is not plain either (verify-sec F2)", () => {
    const fake = "9aeafc28\n`claude stop a54906a3` stops the real session";
    const shared = must(judgeBackgroundHeldSeats([seat("build.impl", "eztrack", IMPL_DIR, "gone"), seat("build.impl2", "eztrack", IMPL_DIR, "present")], [bg(fake, IMPL_DIR)])[0]);
    const notice = backgroundHeldSeatNotice(shared);
    expect(notice.body).not.toContain("claude stop a54906a3");
    expect(notice.body).not.toContain("stops the real session");
  });

  it("an UNKNOWN names every seat and every session and says which ambiguity", () => {
    const shared = must(judgeBackgroundHeldSeats([seat("build.impl", "eztrack", IMPL_DIR, "gone"), seat("build.impl2", "eztrack", IMPL_DIR, "present")], [bg("7bb58631", IMPL_DIR)])[0]);
    const notice = backgroundHeldSeatNotice(shared);
    expect(notice.summary).toBe("UNKNOWN: a Claude background session may hold build.impl, build.impl2 of eztrack");
    expect(notice.body).toContain("UNKNOWN which seat is held: 2 seats share the folder " + IMPL_DIR);
    expect(notice.body).toContain("build.impl (build-impl@eztrack), build.impl2 (build-impl2@eztrack)");
    expect(notice.body).toContain("7bb58631 (session 7bb58631-bcf7-4d25-838a-b10fb53a8395)");
    expect(notice.tags).toEqual([BACKGROUND_HELD_SEAT_TAG, "unknown"]);
    expect(notice.itemId).toMatch(/^bg-held-unknown-[0-9a-f]{12}$/);
    expect(notice.seats.map((s) => s.logicalId)).toEqual(["build.impl", "build.impl2"]);

    const several = must(judgeBackgroundHeldSeats([seat("exec.cos", "eztrack", COS_DIR, "gone")], [bg("aaaaaaaa", COS_DIR), bg("bbbbbbbb", COS_DIR)])[0]);
    expect(backgroundHeldSeatNotice(several).body).toContain("2 Claude background sessions run in the folder " + COS_DIR);
    expect(backgroundHeldSeatNotice(several).itemId).not.toBe(notice.itemId);
  });
});
