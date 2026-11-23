// workspaces-pocg.7 (Tier 2d of build-arch's review), second id: a seat's logical id (`<pod>.<member>`) is a LogicalId, not a bare string, so an id
// of another kind (a rig id, a node id, a session name: bare strings still) passed where a logical id belongs is a compile error. The rows run
// the TypeScript checker over small in-memory sources that import the REAL rig repository (helpers/hc-connection-census.ts fixtureProgram) and
// read back the diagnostics of the fixture file alone: a type error is only ever seen by the compiler, so this is the one place a swap is pinned.
// Each negative row has a positive control that compiles.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const REPO = nodePath.join(DAEMON, "src/domain/rig-repository.js");
const LOGICAL_ID = nodePath.join(DAEMON, "src/domain/logical-id.js");
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/logical-swap.ts";

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { RigRepository } from ${JSON.stringify(REPO)};
import type { Node } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/types.js"))};
import type { RigId } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/rig-id.js"))};
declare const repo: RigRepository;
declare const node: Node;
declare const rigId: RigId;
declare const otherKindOfId: string;
`;
const WITH_BRAND = `import type { LogicalId } from ${JSON.stringify(LOGICAL_ID)};\n` + PRELUDE;

describe("a seat's logical id is not a bare string", () => {
  it("a bare string (a rig id, a node id, a session name) passed to addNode as the logical id is a type error", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rigId, otherKindOfId);\n")).toEqual([2345]);
  });

  it("control: the logical id a node carries goes straight back into addNode, and widens to a string", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rigId, node.logicalId);\nconst wide: string = node.logicalId;\nvoid wide;\n")).toEqual([]);
  });

  it("a string literal is not a LogicalId until it is minted", () => {
    expect(codesOf(WITH_BRAND + 'const id: LogicalId = "dev.impl";\nvoid id;\n')).toEqual([2322]);
  });

  it("a node's own logical id field is a LogicalId", () => {
    expect(codesOf(WITH_BRAND + "const id: LogicalId = node.logicalId;\nvoid id;\n")).toEqual([]);
  });
});
