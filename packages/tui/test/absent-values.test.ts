// workspaces-oi4t.21.4: where a served value can be absent, the screen says so in words. Before the strict template rules,
// each of these printed the JavaScript word for the absence ("null", "undefined") as if it were the value.
import { assert, describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { localLines, type LocalResult } from "../src/local-reading-lines.js";
import { fileLines } from "../src/reading.js";
import { costHeadLine } from "../src/cost/cost-model.js";
import { scopeIdentityLines } from "../src/scopes/scopes-model.js";
import { startupLines, type StartupSeat, type StartupState } from "../src/startup-lines.js";

const text = (lines: readonly { text: string }[]) => lines.map((line) => line.text).join("\n");

describe("an absent value is named, never printed as null or undefined", () => {
  it("the startup seat detail: a seat with no runtime reads 'unknown'", () => {
    const seat: StartupSeat = { nodeId: "n1", logicalId: "operator.agent", runtime: null, model: null, revision: "r1", hasHistory: false,
      intendedAction: "fresh", freshRequired: false, tokenState: "missing", observed: { state: "stopped", detail: "No terminal", sessionName: "operator-agent@kernel" } };
    const state: StartupState = { connection: "up", open: true, busy: false, page: "seats", target: "local", home: "/instance", notice: "", detail: "",
      expanded: false, selected: 0, scroll: 0, rigs: [], rig: { rigId: "r1", rigName: "kernel", seats: [seat] } };
    const shown = text(startupLines(state));
    expect(shown).toContain("operator.agent · unknown · model configured default");
    expect(shown).not.toContain("null");
  });

  it("local reading: a read result without its stamp, size or hash reads 'unknown' for each", () => {
    const result: LocalResult = { content: "body", truncated: true };
    const shown = text(localLines({ request: { op: "read", root: "books" }, result, busy: false, selected: 0, scroll: 0 }));
    expect(shown).toContain("Source: books/\n");
    expect(shown).toContain("Modified unknown · unknown bytes");
    expect(shown).toContain("SHA-256 unknown");
    expect(shown).toContain("TRUNCATED at unknown of unknown bytes.");
    expect(shown).not.toMatch(/undefined|null/);
  });

  it("file reading: a truncated read that does not say where reads 'unknown'", () => {
    const shown = text(fileLines(
      { root: "books", path: "a.md", absolutePath: "/books/a.md", content: "body", truncated: true, truncatedAtBytes: null, totalBytes: 10, size: 10,
        mtime: "2026-01-01T00:00:00Z", contentHash: "h" },
      { root: "books", path: "a.md" },
    ));
    expect(shown).toContain("TRUNCATED at unknown bytes of 10; incomplete content.");
  });

  it("cost: a body that leaves out session ids and charge counts reads '?' and 'unknown'", () => {
    const seat = (extra: Record<string, unknown>) => costHeadLine({ seatSession: "dev@rig", status: "absent", ...extra }, "Europe/London");
    const pi = (providerCharge: unknown) => seat({ runtime: "pi", status: "absent", reason: "none", providerCharge });
    expect(pi({ status: "reported", costUsd: 1, requests: {} })).toContain("for Pi session unknown; OpenRouter charge $1.00 USD for ? of ? requests");
    expect(pi({ status: "pending", requests: {} })).toContain("OpenRouter charge pending for ? requests");
    expect(pi({ status: "unavailable" })).toContain("OpenRouter charge unavailable (unknown)");
    expect(seat({ runtime: "pi", status: "reported", costUsd: 1 })).toContain("for Pi session unknown  tokens in ? / out ?");
    expect(seat({ runtime: "claude-code", status: "reported", costUsd: 1, window: {} })).toContain("for session unknown since");
  });

  it("a slice whose source is unavailable, with no mission known, is named by its own directory", () => {
    const slice = demoSnapshot().scopes?.[0]?.slices[0];
    assert(slice, "the demo snapshot has a slice");
    const detail = { ...slice, dirName: "01-story", error: "SPEC unreadable" };
    expect(text(scopeIdentityLines(detail, null, 80))).toBe("01-story · Source unavailable: SPEC unreadable");
    expect(text(scopeIdentityLines(detail, "release-x", 80))).toBe("release-x/01-story · Source unavailable: SPEC unreadable");
  });
});
