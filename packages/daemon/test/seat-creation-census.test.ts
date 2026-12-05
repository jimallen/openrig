import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// workspaces-gy8r PR-B census (Jim, 2026-11-30: "a seat cannot exist unless it is represented in a task").
// threat: in scope ordinary daemon code that creates a node on a path the add_member gate does not cover, without anyone choosing that;
// out of scope a caller that edits the census table to wave a new path through (that is a reviewed diff), and seats created outside this daemon.
//
// Every node-creating call site in packages/daemon/src is classified. A site is found by its call shape and named by the method or function
// that holds it, so moving code does not break the census but a new site, or an old one in a new place, does, until someone gives it a class:
//   GATED:    on the add_member path; the seat is admitted for a task before anything is created (convergeOp -> addMemberToPod -> admit).
//   SHARED:   below both a gated and a reported path; it records the task only when the gated path hands one down.
//   GUARDED:  a spec path that creates a NEW rig (its base seats are reported) or adds seats to an EXISTING one (expand, import into a target
//             rig); for the latter the door admits every new seat (admitNewSeats) and materializeValidatedSpec refuses any new member without an
//             admitted task, so a door that forgets the gate fails closed (gy8r fix round, verify-qa 2026-12-01).
//   REPORTED: a spec-driven path that only creates a new rig (rig up, the demo seed). Not gated: PR-A's representation report covers its seats.
//   STORE:    the repository's own INSERT, which every path above reaches through RigRepository.addNode; since workspaces-yn3o.2 the
//             INSERT sits in SqliteRigRepositoryRecords.insertNode, and addNode's call to the records port is itself a counted site.
const SRC = join(__dirname, "..", "src");

type SiteClass = "GATED" | "GUARDED" | "SHARED" | "REPORTED" | "STORE";

const CALL_SHAPES: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "addNode", re: /\.addNode\(/ },
  { name: "insertNode", re: /\.insertNode\(/ },
  { name: "createMemberNode", re: /\.createMemberNode\(/ },
  { name: "materializeValidatedSpec", re: /\.materializeValidatedSpec\(/ },
  { name: "materializeTopology", re: /\.materializeTopology\(/ },
  { name: "createSeatWithProvenance", re: /\.createSeatWithProvenance\(/ },
  { name: "addMemberToPod", re: /\.addMemberToPod\(/ },
  { name: "admitNewSeats", re: /\.admitNewSeats\(/ },
  { name: "INSERT INTO nodes", re: /INSERT INTO nodes\b/ },
];

// file (relative to src) :: holder :: call -> [class, count]
const EXPECTED: Readonly<Record<string, readonly [SiteClass, number]>> = {
  "domain/topology-converge.ts::convergeOp::addMemberToPod": ["GATED", 1],
  "domain/rigspec-instantiator.ts::addMemberToPod::materializeValidatedSpec": ["GATED", 1],
  "domain/rigspec-instantiator.ts::materializeValidatedSpec::materializeTopology": ["GUARDED", 1],
  "adapters/sqlite-rig-materialization-store.ts::materializeTopology::addNode": ["SHARED", 1],
  "domain/rigspec-instantiator.ts::createMemberNode::addNode": ["SHARED", 1],
  "domain/rigspec-instantiator.ts::materialize::materializeValidatedSpec": ["GUARDED", 1],
  "domain/rigspec-instantiator.ts::materializeStructured::materializeValidatedSpec": ["GUARDED", 1],
  "domain/rigspec-instantiator.ts::materialize::admitNewSeats": ["GUARDED", 1],
  "domain/rigspec-instantiator.ts::materializeStructured::admitNewSeats": ["GUARDED", 1],
  "adapters/sqlite-rig-materialization-store.ts::createRigWithTopology::addNode": ["REPORTED", 1],
  "domain/rigspec-instantiator.ts::instantiateOnce::createSeatWithProvenance": ["REPORTED", 1],
  "adapters/sqlite-rig-materialization-store.ts::createSeatWithProvenance::addNode": ["REPORTED", 1],
  "domain/rigspec-instantiator.ts::processTerminalMember::addNode": ["REPORTED", 1],
  "seed.ts::<module>::addNode": ["REPORTED", 4],
  "adapters/sqlite-rig-repository-records.ts::insertNode::INSERT INTO nodes": ["STORE", 3], // moved verbatim from RigRepository.addNode (workspaces-yn3o.2)
  "domain/rig-repository.ts::addNode::insertNode": ["STORE", 1],
};

// A method (two-space indent in a class body) or a top-level function; the nearest one above a line holds it.
const HOLDER = /^(?: {2}(?:(?:private|public|protected|static|readonly)\s+)*(?:async\s+)?([A-Za-z_$][\w$]*)\s*[(<]|(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[(<])/;
const KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "await", "const", "let", "new", "typeof", "throw"]);

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

function holderOf(lines: string[], index: number): string {
  for (let i = index; i >= 0; i--) {
    const m = HOLDER.exec(lines[i]!);
    const name = m?.[1] ?? m?.[2];
    if (name && !KEYWORDS.has(name)) return name;
  }
  return "<module>";
}

function census(): { files: number; sites: Map<string, number> } {
  const files = tsFiles(SRC);
  const sites = new Map<string, number>();
  for (const file of files) {
    const lines = readFileSync(file, "utf-8").split("\n");
    lines.forEach((line, i) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      for (const shape of CALL_SHAPES) {
        if (!shape.re.test(line)) continue;
        const key = `${relative(SRC, file)}::${holderOf(lines, i)}::${shape.name}`;
        sites.set(key, (sites.get(key) ?? 0) + 1);
      }
    });
  }
  return { files: files.length, sites };
}

describe("seat creation census (gy8r PR-B)", () => {
  it("every node-creating call site in daemon src is classified, and no unclassified site exists", () => {
    const { files, sites } = census();
    // Positive control: the walk saw the tree (the population), and found the sites (a wrong pattern would give a clean zero).
    expect(files).toBeGreaterThan(500);
    expect([...sites.values()].reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    const found = Object.fromEntries([...sites.entries()].sort());
    const expected = Object.fromEntries(Object.entries(EXPECTED).map(([k, [, n]]): [string, number] => [k, n]).sort());
    expect(found).toEqual(expected);
  });

  it("the GATED path is the only route to addMemberToPod, and it hands the admission gate down", () => {
    const converge = readFileSync(join(SRC, "domain/topology-converge.ts"), "utf-8");
    const call = converge.slice(converge.indexOf(".addMemberToPod("));
    expect(call.slice(0, call.indexOf("});"))).toMatch(/\badmit:\s*async\s*\(seat\)\s*=>\s*\(admission \? admitSeat\(seat, op\.task, admission\) : noAdmissionWired\(seat\)\)/);
  });

  it("addMemberToPod admits the seat before it materializes anything", () => {
    const src = readFileSync(join(SRC, "domain/rigspec-instantiator.ts"), "utf-8");
    const start = src.indexOf("  async addMemberToPod(");
    const body = src.slice(start, src.indexOf("\n  }\n", start));
    const admit = body.indexOf("await opts.admit(");
    const materialize = body.indexOf(".materializeValidatedSpec(");
    expect(admit).toBeGreaterThan(0);
    expect(materialize).toBeGreaterThan(admit);
    expect(body.slice(admit, materialize)).toMatch(/if \(!verdict\.admitted\) return \{ ok: false, code: verdict\.code, message: verdict\.message \};/);
  });

  it("materializeValidatedSpec refuses a member added to an existing rig without an admitted task before it opens the create transaction", () => {
    const src = readFileSync(join(SRC, "domain/rigspec-instantiator.ts"), "utf-8");
    const start = src.indexOf("  async materializeValidatedSpec(");
    const body = src.slice(start, src.indexOf("\n  }\n", start));
    const guard = body.indexOf("if (opts?.targetRigId) {");
    const tx = body.indexOf("this.deps.materialization.materializeTopology(");
    expect(guard).toBeGreaterThan(0);
    expect(tx).toBeGreaterThan(guard);
    const between = body.slice(guard, tx);
    expect(between).toMatch(/\.filter\(\(logicalId\) => !opts\.memberTasks\?\.has\(logicalId\)\)/);
    expect(between).toMatch(/return \{ ok: false, code: "task_required"/);
  });

  for (const front of ["materialize", "materializeStructured"]) {
    it(`${front} admits every seat it adds to an existing rig before the core creates anything`, () => {
      const src = readFileSync(join(SRC, "domain/rigspec-instantiator.ts"), "utf-8");
      const start = src.indexOf(`  async ${front}(`);
      const body = src.slice(start, src.indexOf("\n  }\n", start));
      const admit = body.indexOf("await this.admitNewSeats(");
      const core = body.indexOf(".materializeValidatedSpec(");
      expect(admit).toBeGreaterThan(0);
      expect(core).toBeGreaterThan(admit);
      expect(body.slice(admit, core)).toContain("if (!admitted.ok) return admitted;");
      expect(body.slice(core)).toMatch(/memberTasks: admitted\.tasks/);
    });
  }
});
