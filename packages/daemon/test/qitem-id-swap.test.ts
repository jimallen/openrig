// workspaces-pocg.7 (Tier 2d of build-arch's review): a queue item id is a QitemId, not a bare string, so an id of another kind (a rig
// id, a node id, a session name: bare strings still) passed where a queue item's id belongs is a compile error. The rows below run
// the TypeScript checker over small in-memory sources that import the REAL queue repository (helpers/hc-connection-census.ts
// fixtureProgram) and read back the diagnostics of the fixture file alone: a type error is only ever seen by the compiler, so this
// is the one place a swap is pinned. Each negative row has a positive control that compiles.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const REPO = nodePath.join(DAEMON, "src/domain/queue-repository.js");
const QITEM_ID = nodePath.join(DAEMON, "src/domain/qitem-id.js");
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/qitem-swap.ts";

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { QueueRepository, QueueItem } from ${JSON.stringify(REPO)};
declare const repo: QueueRepository;
declare const item: QueueItem;
declare const otherKindOfId: string;
`;
const WITH_BRAND = `import type { QitemId } from ${JSON.stringify(QITEM_ID)};\n` + PRELUDE;

describe("a queue item id is not a bare string", () => {
  it("a bare string (a rig id, a node id, a session name) passed to getById is a type error", () => {
    expect(codesOf(PRELUDE + "repo.getById(otherKindOfId);\n")).toEqual([2345]);
  });

  it("control: the id a queue item carries goes straight back into getById, and widens to a string", () => {
    expect(codesOf(PRELUDE + "repo.getById(item.qitemId);\nconst wide: string = item.qitemId;\nvoid wide;\n")).toEqual([]);
  });

  it("a string literal is not a QitemId until it is minted", () => {
    expect(codesOf(WITH_BRAND + 'const id: QitemId = "qitem-20260101000000-deadbeef";\nvoid id;\n')).toEqual([2322]);
  });

  it("a queue item's own id field is a QitemId", () => {
    expect(codesOf(WITH_BRAND + "const id: QitemId = item.qitemId;\nvoid id;\n")).toEqual([]);
  });
});
