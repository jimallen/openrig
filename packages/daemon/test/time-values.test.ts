// workspaces-pocg.15: Instant and BootEpoch are pure brands, minted where a string becomes the value. The runtime rows pin the two validating mints and the Date mint; the
// swap rows run the TypeScript checker over small in-memory sources that import the REAL daemon-lifecycle port (helpers/hc-connection-census.ts fixtureProgram, as
// logical-id-swap-census.test.ts does) and read back the diagnostics of the fixture alone: a type error is only ever seen by the compiler. Each negative row has a positive control.
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_BOOT_EPOCH_BYTES, InvalidTimeValueError, instantOf, mintBootEpoch, parseInstant, parseSqliteUtcInstant, sqliteUtcOf } from "../src/domain/time-values.js";
import { fixtureProgram } from "./helpers/hc-connection-census.js";

/** The error a refusing mint throws, typed; a mint that does not refuse fails the row. */
function refusal(mint: () => unknown): InvalidTimeValueError {
  try { mint(); } catch (error) { if (error instanceof InvalidTimeValueError) return error; throw error; }
  throw new Error("the mint accepted a value it must refuse");
}

describe("instantOf: a moment off the daemon's own clock", () => {
  it("is the canonical ISO-8601 UTC string with milliseconds, and parses back to the same moment", () => {
    const at = new Date("2026-11-23T10:00:00.123Z");
    expect(instantOf(at)).toBe("2026-11-23T10:00:00.123Z");
    expect(Date.parse(instantOf(at))).toBe(at.getTime());
  });
  it("refuses an invalid Date, loudly", () => {
    expect(() => instantOf(new Date(Number.NaN))).toThrow(InvalidTimeValueError);
  });
});

describe("parseSqliteUtcInstant / sqliteUtcOf: SQLite's UTC datetime text and back", () => {
  it.each(["2026-11-23 10:00:00", "1970-01-01 00:00:00", "2026-02-28 23:59:59"])("%s round-trips exactly", (text) => {
    expect(sqliteUtcOf(parseSqliteUtcInstant(text))).toBe(text);
  });
  it("mints the canonical Instant for the same moment", () => {
    expect(parseSqliteUtcInstant("2026-11-23 10:00:00")).toBe("2026-11-23T10:00:00.000Z");
    expect(Date.parse(parseSqliteUtcInstant("2026-11-23 10:00:00"))).toBe(Date.UTC(2026, 10, 23, 10, 0, 0));
  });
  it.each([
    ["empty", ""], ["free text", "yesterday"], ["the T form", "2026-11-23T10:00:00"], ["with a fraction", "2026-11-23 10:00:00.5"],
    ["with a zone", "2026-11-23 10:00:00Z"], ["an impossible month", "2026-13-23 10:00:00"], ["a leap day that is not", "2026-02-29 00:00:00"],
    ["surrounding space", " 2026-11-23 10:00:00"], ["an impossible hour", "2026-11-23 25:00:00"],
  ])("refuses %s, loudly", (_name, text) => {
    expect(refusal(() => parseSqliteUtcInstant(text, "col")).kind).toBe("instant");
  });
});

describe("parseInstant: a stored or received string becomes an Instant only if it is the canonical form", () => {
  it.each(["2026-11-23T10:00:00.000Z", "1970-01-01T00:00:00.000Z", "2026-02-28T23:59:59.999Z"])("accepts %s", (text) => {
    expect(parseInstant(text)).toBe(text);
  });
  it.each([
    ["empty", ""],
    ["free text", "yesterday"],
    ["SQLite's datetime form", "2026-11-23 10:00:00"],
    ["no milliseconds", "2026-11-23T10:00:00Z"],
    ["an offset instead of Z", "2026-11-23T10:00:00.000+01:00"],
    ["an impossible month", "2026-13-45T00:00:00.000Z"],
    ["a leap day that is not", "2026-02-29T00:00:00.000Z"],
    ["surrounding space", " 2026-11-23T10:00:00.000Z"],
    ["a date alone", "2026-11-23"],
    ["an epoch number as text", "1795000000000"],
  ])("refuses %s, naming where it was read", (_what, text) => {
    const error = refusal(() => parseInstant(text, "a.b_at"));
    expect({ code: error.code, kind: error.kind, namesWhere: error.message.includes("a.b_at") }).toEqual({ code: "invalid_time_value", kind: "instant", namesWhere: true });
  });
});

describe("mintBootEpoch: a string becomes a BootEpoch only if it names a boot", () => {
  it.each(["3f2b8c1e-6a0d-4a49-9e21-0c8f9d7a1b22", "epoch-1", "x"])("accepts %s", (text) => {
    expect(mintBootEpoch(text)).toBe(text);
  });
  it.each([["empty", ""], ["blank", "   "], ["padded", " e1 "], ["over the bound", "e".repeat(MAX_BOOT_EPOCH_BYTES + 1)], ["over the bound in bytes", "é".repeat(MAX_BOOT_EPOCH_BYTES / 2 + 1)]])("refuses %s", (_what, text) => {
    const error = refusal(() => mintBootEpoch(text));
    expect({ code: error.code, kind: error.kind }).toEqual({ code: "invalid_time_value", kind: "boot-epoch" });
  });
  it("accepts exactly the bound, in bytes", () => {
    expect(mintBootEpoch("e".repeat(MAX_BOOT_EPOCH_BYTES))).toHaveLength(MAX_BOOT_EPOCH_BYTES);
    expect(mintBootEpoch("é".repeat(MAX_BOOT_EPOCH_BYTES / 2))).toHaveLength(MAX_BOOT_EPOCH_BYTES / 2);
  });
});

// ---- the swaps, by the compiler ---------------------------------------------------------------------------------------------------

const DAEMON = fileURLToPath(new URL("../", import.meta.url));
const TYPES = nodePath.resolve(DAEMON, "../../node_modules/@types");
const FIXTURE = "/openrig-fixture/time-swap.ts";
const mod = (rel: string) => JSON.stringify(nodePath.join(DAEMON, "src/domain", rel));

/** The TypeScript error codes the fixture source draws, by running the checker over it beside the real daemon modules. */
function codesOf(source: string): number[] {
  const program = fixtureProgram({ [FIXTURE]: source }, TYPES);
  const file = program.getSourceFile(FIXTURE);
  if (!file) throw new Error("the fixture was not part of the program");
  return program.getSemanticDiagnostics(file).map((d) => d.code);
}

const PRELUDE = `import type { DaemonLifecycle } from ${mod("daemon-lifecycle.js")};
import type { BootEpoch, Instant } from ${mod("time-values.js")};
import type { QitemId } from ${mod("qitem-id.js")};
import type { RigId } from ${mod("rig-id.js")};
import type { LogicalId } from ${mod("logical-id.js")};
import type { NodeId } from ${mod("node-id.js")};
import type { SessionName } from ${mod("session-name.js")};
declare const lifecycle: DaemonLifecycle;
declare const epoch: BootEpoch;
declare const at: Instant;
declare const bare: string;
declare const qitem: QitemId;
declare const rigId: RigId;
declare const logical: LogicalId;
declare const nodeBrand: NodeId;
declare const session: SessionName;
`;

/** Every id brand on this base (each a string with its own unique-symbol tag), by the name its source module exports: the matrix below crosses each with both time brands, each way. */
const ID_BRANDS: ReadonlyArray<{ brand: string; value: string }> = [
  { brand: "LogicalId", value: "logical" },
  { brand: "RigId", value: "rigId" },
  { brand: "NodeId", value: "nodeBrand" },
  { brand: "QitemId", value: "qitem" },
  { brand: "SessionName", value: "session" },
];
const TIME_BRANDS: ReadonlyArray<{ brand: string; value: string; port: (arg: string) => string }> = [
  { brand: "Instant", value: "at", port: (arg) => `lifecycle.recordHeartbeat(${arg});` },
  { brand: "BootEpoch", value: "epoch", port: (arg) => `lifecycle.recordStop(${arg}, at);` },
];

describe("an Instant and a BootEpoch are not bare strings, and not each other, and not an id", () => {
  it("control: the right brands go straight in, and both widen to a string", () => {
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(epoch, at);\nlifecycle.recordHeartbeat(at);\nlifecycle.recordStop(epoch, at);\nconst a: string = at;\nconst b: string = epoch;\nvoid a; void b;\n")).toEqual([]);
  });
  it("a bare string (an epoch or a time, as text) where either belongs is a type error", () => {
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(bare, at);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(epoch, bare);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordHeartbeat(bare);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordStop(bare, at);\n")).toEqual([2345]);
  });
  it("the epoch and the instant swapped for each other are type errors", () => {
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(at, at);\n")).toEqual([2345]);   // the checker reports the first mismatched argument
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(epoch, epoch);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordHeartbeat(epoch);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordStop(at, at);\n")).toEqual([2345]);
  });
  it("an id of another brand (a queue item's, a rig's) where an epoch or a time belongs is a type error", () => {
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(qitem, at);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordBoot(epoch, rigId);\n")).toEqual([2345]);
    expect(codesOf(PRELUDE + "lifecycle.recordHeartbeat(qitem);\n")).toEqual([2345]);
  });
  it("and the other way: an Instant or a BootEpoch is not a queue item's id or a rig's", () => {
    expect(codesOf(PRELUDE + "const q: QitemId = at;\nvoid q;\n")).toEqual([2322]);
    expect(codesOf(PRELUDE + "const r: RigId = epoch;\nvoid r;\n")).toEqual([2322]);
  });
  it("a string literal is neither until it is minted", () => {
    expect(codesOf(PRELUDE + 'const i: Instant = "2026-11-23T10:00:00.000Z";\nvoid i;\n')).toEqual([2322]);
    expect(codesOf(PRELUDE + 'const e: BootEpoch = "e1";\nvoid e;\n')).toEqual([2322]);
  });
  it("a record read from the port carries the brands (an epoch where an instant is read is an error; the read widens to a string)", () => {
    expect(codesOf(PRELUDE + "const rec = lifecycle.get();\nif (rec) { const t: Instant = rec.startedAt; const e: BootEpoch = rec.bootEpoch; const s: string = rec.bootEpoch; void t; void e; void s; }\n")).toEqual([]);
    expect(codesOf(PRELUDE + "const rec = lifecycle.get();\nif (rec) { const t: Instant = rec.bootEpoch; void t; }\n")).toEqual([2322]);
  });
});

describe("the full matrix: each time brand against each id brand, each way, every one TS2345 in argument position", () => {
  it("control: every brand goes into its own parameter and the time brands into the real port", () => {
    const wants = ID_BRANDS.map(({ brand }) => `declare function wants${brand}(v: ${brand}): void;`).join("\n");
    const own = ID_BRANDS.map(({ brand, value }) => `wants${brand}(${value});`).join("\n");
    expect(codesOf(PRELUDE + wants + "\n" + own + "\n" + TIME_BRANDS.map(({ port, value }) => port(value)).join("\n") + "\n")).toEqual([]);
  });
  describe("an id brand where a time brand belongs (5 ids x 2 time brands, through the real port)", () => {
    for (const id of ID_BRANDS) for (const time of TIME_BRANDS) {
      it(`${id.brand} where a ${time.brand} belongs`, () => {
        expect(codesOf(PRELUDE + time.port(id.value) + "\n")).toEqual([2345]);
      });
    }
  });
  describe("a time brand where an id brand belongs (2 time brands x 5 ids)", () => {
    for (const time of TIME_BRANDS) for (const id of ID_BRANDS) {
      it(`${time.brand} where a ${id.brand} belongs`, () => {
        expect(codesOf(PRELUDE + `declare function wants(v: ${id.brand}): void;\nwants(${time.value});\n`)).toEqual([2345]);
      });
    }
  });
});
