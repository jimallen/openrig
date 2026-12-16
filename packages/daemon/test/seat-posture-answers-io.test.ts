// workspaces-w9l6v: pins both sides of the answers-file partial-write race between seat-posture-startup-daemon.ts
// and its parent tests (codex-open-calls-startup.real.test.ts, seat-posture-startup.real.test.ts).
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { until } from "./hc-private-core.js";
import { parseSeatPostureAnswers, waitForAnswersJson, writeAnswersAtomically } from "./helpers/seat-posture-answers-io.js";

describe("seat-posture answers file atomic write and partial-write reader", () => {
  it("reader waits through a forced partial-write window without killing the child or throwing Unexpected end of JSON input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sps-answers-reader-"));
    try {
      const out = join(dir, "answers.json");
      const script = [
        'const fs = require("node:fs");',
        'const out = process.env.OUT;',
        'const fd = fs.openSync(out, "w");',
        'fs.writeSync(fd, \'{"hasReaderInDeps":true,"viaTransport":\');',
        'setTimeout(() => {',
        '  fs.writeSync(fd, \'{"kind":"busy","tool":"exec","line":"busy: running exec"},"viaRoute":{"kind":"busy","tool":"exec"}}\');',
        '  fs.closeSync(fd);',
        '  process.exit(0);',
        '}, 150);',
      ].join("\n");
      const stderr: string[] = [];
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, OUT: out },
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => { stderr.push(chunk.toString()); });

      const answers = parseSeatPostureAnswers(
        await waitForAnswersJson(out, child, () => stderr.join(""), until, "partial-write answers", 3_000),
      );
      expect(answers.hasReaderInDeps).toBe(true);
      expect(answers.viaTransport).toMatchObject({ kind: "busy", tool: "exec" });
      expect(answers.viaRoute).toMatchObject({ kind: "busy", tool: "exec" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writer never exposes a partial or empty file at the destination path during write", () => {
    const dir = mkdtempSync(join(tmpdir(), "sps-answers-writer-"));
    try {
      const out = join(dir, "answers.json");
      const payload = {
        hasReaderInDeps: true,
        viaTransport: { kind: "busy", tool: "exec", line: "busy: running exec" },
        viaRoute: { kind: "busy", tool: "exec" },
      };
      let outExistedMidWrite = false;
      let observedWritePath = "";

      writeAnswersAtomically(out, payload, {
        writeFileSync(targetPath, data, encoding) {
          observedWritePath = targetPath;
          // Simulate a partial write window: create the file with truncated JSON before writing the full content.
          writeFileSync(targetPath, data.slice(0, 12), encoding);
          outExistedMidWrite = existsSync(out);
          writeFileSync(targetPath, data, encoding);
        },
        renameSync,
        unlinkSync,
      });

      expect(observedWritePath).not.toBe(out);
      expect(outExistedMidWrite, "destination path must not exist while the write is still in progress").toBe(false);
      expect(existsSync(out)).toBe(true);
      expect(parseSeatPostureAnswers(JSON.parse(readFileSync(out, "utf8")))).toEqual(payload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("negative control: raw existsSync + JSON.parse on a truncated file throws Unexpected end of JSON input", () => {
    const dir = mkdtempSync(join(tmpdir(), "sps-answers-neg-"));
    try {
      const out = join(dir, "answers.json");
      writeFileSync(out, '{"hasReaderInDeps":true,"viaTransport":', "utf8");
      expect(existsSync(out)).toBe(true);
      expect(() => {
        JSON.parse(readFileSync(out, "utf8"));
      }).toThrow(/Unexpected end of JSON input/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reader reports daemon death cleanly if the child exits while leaving truncated JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sps-answers-dead-"));
    try {
      const out = join(dir, "answers.json");
      const script = [
        'const fs = require("node:fs");',
        'fs.writeFileSync(process.env.OUT, \'{"hasReaderInDeps":\');',
        'process.stderr.write("simulated crash mid-write\\n");',
        'process.exit(1);',
      ].join("\n");
      const stderr: string[] = [];
      const child = spawn(process.execPath, ["-e", script], {
        env: { ...process.env, OUT: out },
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => { stderr.push(chunk.toString()); });

      await expect(
        waitForAnswersJson(out, child, () => stderr.join(""), until, "crashed daemon answers", 3_000),
      ).rejects.toThrow(/daemon died:.*simulated crash mid-write/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
