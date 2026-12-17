import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { timestampDaemonOutput } from "../src/adapters/daemon-log-timestamps.js";
import { instantOf } from "../src/domain/time-values.js";

describe("daemon log line timestamps", () => {
  it("prefixes fragmented, multiline and interleaved stdout/stderr writes once per physical line", async () => {
    const chunks: Buffer[] = [];
    const sink = () => new Writable({ write(chunk: unknown, _encoding, done) {
      if (!Buffer.isBuffer(chunk)) { done(new Error("expected bytes")); return; }
      chunks.push(chunk);
      done();
    } });
    const stdout = sink(), stderr = sink();
    let ticks = 0;
    timestampDaemonOutput(stdout, stderr, { now: () => instantOf(new Date(Date.UTC(2026, 11, 12, 0, 0, ticks++))) });
    expect(stdout.write("first")).toBe(true);
    expect(stderr.write(Buffer.from(" part\nsecond\n\n"))).toBe(true);
    await new Promise<void>((done, fail) => { stdout.write("last\n", (error) => { if (error) fail(error); else done(); }); });
    expect(Buffer.concat(chunks).toString()).toBe([
      "2026-12-12T00:00:00.000Z first part",
      "2026-12-12T00:00:01.000Z second",
      "2026-12-12T00:00:02.000Z ",
      "2026-12-12T00:00:03.000Z last",
      "",
    ].join("\n"));
  });
});
