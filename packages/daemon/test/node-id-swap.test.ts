// workspaces-pocg.7 (Tier 2d of build-arch's review), fourth id (second of the swap pair): a node's id is a NodeId, not a bare string, and not a RigId, so an
// id of another kind (a rig id, a session name, a logical id) passed where a node id belongs is a compile error, and the other way round. The rows run the
// TypeScript checker over small in-memory sources that import the REAL rig repository (helpers/hc-connection-census.ts fixtureProgram) and read back the
// diagnostics of the fixture file alone: a type error is only ever seen by the compiler, so this is the one place a swap is pinned. Each negative row has a
// positive control that compiles.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const REPO = nodePath.join(DAEMON, "src/domain/rig-repository.js");
const NODE_ID = nodePath.join(DAEMON, "src/domain/node-id.js");
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/node-swap.ts";

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { RigRepository } from ${JSON.stringify(REPO)};
import type { Node, Rig } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/types.js"))};
import type { QueueRepository } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/queue-repository.js"))};
import type { LogicalId } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/logical-id.js"))};
import type { QitemId } from ${JSON.stringify(nodePath.join(DAEMON, "src/domain/qitem-id.js"))};
declare const repo: RigRepository;
declare const queue: QueueRepository;
declare const node: Node;
declare const rig: Rig;
declare const logical: LogicalId;
declare const qitem: QitemId;
declare const otherKindOfId: string;
`;
const WITH_BRAND = `import type { NodeId } from ${JSON.stringify(NODE_ID)};\n` + PRELUDE;

describe("a node's id is not a bare string, and not a rig's id", () => {
  it("a bare string (a session name, a logical id) passed to setNodeRestorePolicy as the node id is a type error", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(otherKindOfId, "m");\n')).toEqual([2345]);
  });

  it("a rig's id passed where a node's id belongs is a type error (the swap)", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(rig.id, "m");\n')).toEqual([2345]);
  });

  it("a logical id passed where a node's id belongs is a type error (the swap against another brand)", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(logical, "m");\n')).toEqual([2345]);
  });

  it("a queue item id passed where a node's id belongs is a type error (the swap against another brand)", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(qitem, "m");\n')).toEqual([2345]);
  });

  it("a node's id passed where a rig's id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "repo.getRig(node.id);\n")).toEqual([2345]);
  });

  it("a node's id passed where a seat's logical id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rig.id, node.id);\n")).toEqual([2345]);
  });

  it("a node's id passed where a queue item's id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "queue.getById(node.id);\n")).toEqual([2345]);
  });

  it("control: each id in its own place compiles", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(node.id, "m");\nrepo.getRig(rig.id);\nrepo.addNode(rig.id, logical);\nqueue.getById(qitem);\n')).toEqual([]);
  });

  it("control: the id a node carries goes straight back into setNodeRestorePolicy, and widens to a string", () => {
    expect(codesOf(PRELUDE + 'repo.setNodeRestorePolicy(node.id, "m");\nconst wide: string = node.id;\nvoid wide;\n')).toEqual([]);
  });

  it("a string literal is not a NodeId until it is minted", () => {
    expect(codesOf(WITH_BRAND + 'const id: NodeId = "01JABCDEFGHJKMNPQRSTVWXYZ0";\nvoid id;\n')).toEqual([2322]);
  });

  it("a node's own id field is a NodeId", () => {
    expect(codesOf(WITH_BRAND + "const id: NodeId = node.id;\nvoid id;\n")).toEqual([]);
  });
});
