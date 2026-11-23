// workspaces-pocg.7 (Tier 2d of build-arch's review), third id (first of the swap pair): a rig's id is a RigId, not a bare string, so an id of another
// kind (a node id, a session name, a logical id: bare strings or brands of their own) passed where a rig id belongs is a compile error. The rows run the
// TypeScript checker over small in-memory sources that import the REAL rig repository (helpers/hc-connection-census.ts fixtureProgram) and read back the
// diagnostics of the fixture file alone: a type error is only ever seen by the compiler, so this is the one place a swap is pinned. Each negative row has a
// positive control that compiles.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const REPO = nodePath.join(DAEMON, "src/domain/rig-repository.js");
const RIG_ID = nodePath.join(DAEMON, "src/domain/rig-id.js");
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/rig-swap.ts";

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { RigRepository } from ${JSON.stringify(REPO)};
import type { Rig } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/types.js"))};
import type { LogicalId } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/logical-id.js"))};
import type { QitemId } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/qitem-id.js"))};
declare const repo: RigRepository;
declare const rig: Rig;
declare const otherKindOfId: string;
declare const logical: LogicalId;
declare const qitem: QitemId;
`;
const WITH_BRAND = `import type { RigId } from ${JSON.stringify(RIG_ID)};\n` + PRELUDE;

describe("a rig's id is not a bare string", () => {
  it("a bare string (a node id, a session name, a logical id) passed to getRig as the rig id is a type error", () => {
    expect(codesOf(PRELUDE + "repo.getRig(otherKindOfId);\n")).toEqual([2345]);
  });

  it("a bare string passed to findRigById is a type error: only the text lookup takes a ref of unknown kind", () => {
    expect(codesOf(PRELUDE + "repo.findRigById(otherKindOfId);\n")).toEqual([2345]);
  });

  it("a logical id passed where a rig's id belongs is a type error (the swap against another brand)", () => {
    expect(codesOf(PRELUDE + "repo.getRig(logical);\n")).toEqual([2345]);
  });

  it("a queue item id passed where a rig's id belongs is a type error (the swap against another brand)", () => {
    expect(codesOf(PRELUDE + "repo.getRig(qitem);\n")).toEqual([2345]);
  });

  it("a rig's id passed where a seat's logical id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rig.id, rig.id);\n")).toEqual([2345]);
  });

  it("control: each id in its own place compiles, and a rig ref of unknown kind goes to the lookup that takes text", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rig.id, logical);\nrepo.findRigByIdText(otherKindOfId);\n")).toEqual([]);
  });

  it("control: the id a rig carries goes straight back into getRig, and widens to a string", () => {
    expect(codesOf(PRELUDE + "repo.getRig(rig.id);\nconst wide: string = rig.id;\nvoid wide;\n")).toEqual([]);
  });

  it("a string literal is not a RigId until it is minted", () => {
    expect(codesOf(WITH_BRAND + 'const id: RigId = "01JABCDEFGHJKMNPQRSTVWXYZ0";\nvoid id;\n')).toEqual([2322]);
  });

  it("a rig's own id field is a RigId", () => {
    expect(codesOf(WITH_BRAND + "const id: RigId = rig.id;\nvoid id;\n")).toEqual([]);
  });
});
