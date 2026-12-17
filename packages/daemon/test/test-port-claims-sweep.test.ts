// workspaces-bd1: the test-port claims folder is swept of leftovers, bounded per call, so it stops growing without bound (on Sparky
// 2026-11-19 it held 6,249 dead claims of 6,298, and 118 temp files). Every row runs the helper in a child process whose TMPDIR is a
// private folder (the claims folder is resolved from TMPDIR when the helper loads), and asserts that before anything is swept: no row
// ever sweeps the shared <tmpdir>/openrig-test-ports.
import { spawnSync } from "node:child_process";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const HELPER = resolve(import.meta.dirname, "helpers/test-ports-core.mjs");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/** A private TMPDIR with its claims folder made, for one row. */
function privateTmp(): { tmp: string; claims: string } {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "bd1-sweep-")));
  roots.push(tmp);
  const claims = join(tmp, "openrig-test-ports");
  mkdirSync(claims);
  return { tmp, claims };
}

/** Runs `body` (with `h`, the helper) in a node child whose TMPDIR is `tmp`; returns its JSON result. The child refuses unless the
 *  helper's claims folder is inside `tmp`. */
function inChild(tmp: string, body: string): unknown {
  const code = `const h = await import(${JSON.stringify(pathToFileURL(HELPER).href)});
if (!h.TEST_PORT_CLAIMS_DIR.startsWith(${JSON.stringify(tmp + "/")})) { console.log(JSON.stringify({ refused: h.TEST_PORT_CLAIMS_DIR })); process.exit(0); }
const out = await (async () => { ${body} })();
console.log(JSON.stringify(out ?? null));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`child failed (${fixtureNumberText(run.status)}): ${run.stderr}`);
  return JSON.parse(must(run.stdout.trim().split("\n").pop()));
}

const gonePid = () => spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
const old = (file: string) => { const t = (Date.now() - 10 * 60_000) / 1000; utimesSync(file, t, t); };

describe("workspaces-bd1: the claims folder is swept of what is provably left over, and nothing else", () => {
  it("removes dead claims and stale temp files; keeps live, own, fresh and unknown entries; never a folder", () => {
    const { tmp, claims } = privateTmp();
    const gone = gonePid();
    const f = (name: string, content = "") => { const p = join(claims, name); writeFileSync(p, content); return p; };
    f("40001", gone);                                           // dead claim: removed
    f("40002", String(process.pid));                            // live claim (this test's own process): kept
    f("40003", "");                                             // empty, fresh (a writer mid-write): kept
    old(f("40004", ""));                                        // empty, older than the grace: removed
    old(f("40005", "not a pid"));                               // unparseable, older than the grace: removed
    f("40006.writing-123-abc");                                 // fresh temp file: kept
    old(f("40007.writing-123-abc"));                            // old temp file: removed
    old(f("40008.stale-123-def"));                              // old aside file: removed
    old(f("notes.txt", "x"));                                   // a name the helper does not know: kept
    mkdirSync(join(claims, "40009.stale-1-dir")); old(join(claims, "40009.stale-1-dir"));   // a folder with a temp name: kept, not recursed
    writeFileSync(join(claims, "40009.stale-1-dir", "inner"), "x");
    const liveBefore = statSync(join(claims, "40002"), { bigint: true }).ctimeNs;
    const out = inChild(tmp, `const removed = h.sweepDeadClaims();
      const own = await h.claimTestPort({ probe: async () => 40010 }); return { own, removed };`) as { own: number; removed: number; refused?: string };
    expect(out.refused, "the child's claims folder is the private one").toBeUndefined();
    expect(out.own).toBe(40010);
    expect(readdirSync(claims).sort()).toEqual(["40002", "40003", "40006.writing-123-abc", "40009.stale-1-dir", "notes.txt"].sort());
    expect(existsSync(join(claims, "40009.stale-1-dir", "inner")), "nothing inside a folder is touched").toBe(true);
    // A live claim is not even moved aside and back (a rename and a re-link change its ctime): while it is aside, another process could
    // take the port. The sweep judges it live before it touches it.
    expect(statSync(join(claims, "40002"), { bigint: true }).ctimeNs, "the live claim was never moved").toBe(liveBefore);
    // Exactly the 5 left over: the dead claim, the two old unreadable claims, the two old temp files. The child's own claim (40010) went
    // with its exit hook.
    expect(out.removed).toBe(5);
  });

  it("is bounded per call: SWEEP_MAX_PER_CALL entries at most, so a large folder drains over several calls", () => {
    const { tmp, claims } = privateTmp();
    const gone = gonePid();
    for (let p = 41000; p < 41000 + 150; p += 1) writeFileSync(join(claims, String(p)), gone);
    const out = inChild(tmp, `return { max: h.SWEEP_MAX_PER_CALL, first: h.sweepDeadClaims(), second: h.sweepDeadClaims(), third: h.sweepDeadClaims() };`) as
      { max: number; first: number; second: number; third: number };
    expect(out.max).toBe(64);
    expect([out.first, out.second, out.third]).toEqual([64, 64, 22]);
    expect(readdirSync(claims)).toEqual([]);
  });

  it("claimTestPort sweeps on every call, within the bound", () => {
    const { tmp, claims } = privateTmp();
    const gone = gonePid();
    for (let p = 42000; p < 42000 + 100; p += 1) writeFileSync(join(claims, String(p)), gone);
    const out = inChild(tmp, `const port = await h.claimTestPort({ probe: async () => 42500 }); return { port };`) as { port: number };
    expect(out.port).toBe(42500);
    expect(readdirSync(claims).filter((n) => /^42[0-9]{3}$/.test(n) && Number(n) < 42100), "100 dead claims less one call's bound").toHaveLength(100 - 64);
  });
});
