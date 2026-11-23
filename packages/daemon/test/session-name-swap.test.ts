// workspaces-pocg.7 (Tier 2d of build-arch's review), fifth and last id: a session's name is a SessionName, not a bare string, and not any of the four other
// brands (RigId, NodeId, LogicalId, QitemId), so an id of another kind passed where a session name belongs is a compile error, and a session name passed where
// another id belongs is one too. The rows run the TypeScript checker over small in-memory sources that import the REAL session registry
// (helpers/hc-connection-census.ts fixtureProgram) and read back the diagnostics of the fixture file alone: a type error is only ever seen by the compiler, so
// this is the one place a swap is pinned. Each negative row has a positive control that compiles.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/session-name-swap.ts";
const mod = (stem: string) => JSON.stringify(nodePath.join(DAEMON, `src/domain/${stem}.js`));

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { SessionRegistry } from ${mod("session-registry")};
import type { SessionName } from ${mod("session-name")};
import type { RigId } from ${mod("rig-id")};
import type { NodeId } from ${mod("node-id")};
import type { LogicalId } from ${mod("logical-id")};
import type { QitemId } from ${mod("qitem-id")};
import type { RigRepository } from ${mod("rig-repository")};
import type { QueueRepository } from ${mod("queue-repository")};
declare const repo: RigRepository;
declare const queue: QueueRepository;
declare const registry: SessionRegistry;
declare const name: SessionName;
declare const rig: RigId;
declare const node: NodeId;
declare const logical: LogicalId;
declare const qitem: QitemId;
declare const otherKindOfText: string;
`;

describe("a session's name is not a bare string, and not any other id", () => {
  it("a bare string passed to registerSession as the session name is a type error", () => {
    expect(codesOf(PRELUDE + "registry.registerSession(node, otherKindOfText);\n")).toEqual([2345]);
  });

  it.each([["a rig id", "rig"], ["a node id", "node"], ["a logical id", "logical"], ["a queue item id", "qitem"]])(
    "%s passed where a session's name belongs is a type error (the swap against another brand)",
    (_label, expr) => {
      expect(codesOf(PRELUDE + `registry.registerSession(node, ${expr});\n`)).toEqual([2345]);
    },
  );

  it("a session's name passed where a node's id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "registry.registerSession(name, name);\n")).toEqual([2345]);
  });

  it("a session's name passed where a rig's id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "repo.getRig(name);\n")).toEqual([2345]);
  });

  it("a session's name passed where a seat's logical id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "repo.addNode(rig, name);\n")).toEqual([2345]);
  });

  it("a session's name passed where a queue item's id belongs is a type error (the swap, the other way)", () => {
    expect(codesOf(PRELUDE + "queue.getById(name);\n")).toEqual([2345]);
  });

  it("control: a rig id, a logical id and a queue item id each in their own place compile beside a session name", () => {
    expect(codesOf(PRELUDE + "repo.getRig(rig);\nrepo.addNode(rig, logical);\nqueue.getById(qitem);\nregistry.registerSession(node, name);\n")).toEqual([]);
  });

  it("control: each id in its own place compiles, and a session name widens to a string", () => {
    expect(codesOf(PRELUDE + "registry.registerSession(node, name);\nconst wide: string = name;\nvoid wide;\n")).toEqual([]);
  });

  it("control: the names the derivations build go straight into registerSession (canonical and legacy)", () => {
    const derived = `import { deriveCanonicalSessionName, deriveSessionName } from ${mod("session-name")};\n`;
    expect(codesOf(PRELUDE + derived + 'registry.registerSession(node, deriveCanonicalSessionName("dev", "impl", "team"));\nregistry.registerSession(node, deriveSessionName("r01-team", logical));\n')).toEqual([]);
  });

  it("a string literal is not a SessionName until it is minted", () => {
    expect(codesOf(PRELUDE + 'const n: SessionName = "dev-impl@team";\nvoid n;\n')).toEqual([2322]);
  });
});
