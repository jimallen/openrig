// workspaces-ckoha: the seat-lease probe's `ps -o lstart=` runs off the daemon's event loop. While a slow ps runs for one request (a lease
// registration, which reads its holder's start time), another HTTP request is answered at once. The client is a separate process, so a
// blocked daemon loop cannot hide the wait from it. (The probe's bound and fail-closed timeout: test/6rya-sync-child-bounds.test.ts.)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeatLeaseStore } from "../src/adapters/seat-lease-store.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { leaseJudgeOf } from "../src/routes/restore-lease-judge.js";
import { must } from "./helpers/must.js";

const STUB_STARTED_AT = "Sat Dec 12 23:00:00 2026";
const SLOW_PS_SECONDS = 2;

let scratch: string;
let db: Database.Database | undefined;
let server: ServerType | undefined;

function writeExecutable(dir: string, name: string, body: string): void {
  fs.writeFileSync(nodePath.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), "ckoha-lease-"));
  fs.mkdirSync(nodePath.join(scratch, "bin"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) await new Promise<void>((resolve) => { must(server).close(() => { resolve(); }); });
  server = undefined;
  db?.close();
  db = undefined;
  fs.rmSync(scratch, { recursive: true, force: true });
});

interface ClientResult { first: { status: number; ms: number; body: string }; second: { status: number; ms: number } }

const clientExitError = (code: number | null, stderr: string): Error =>
  new Error(`client exited ${code === null ? "null" : String(code)}: ${stderr}`);

function clientResultOf(out: string): ClientResult {
  const parsed: unknown = JSON.parse(out);
  const timed = (v: unknown): v is { status: number; ms: number } =>
    typeof v === "object" && v !== null && typeof (v as { status?: unknown }).status === "number" && typeof (v as { ms?: unknown }).ms === "number";
  if (typeof parsed !== "object" || parsed === null) throw new Error(`client printed no result: ${out}`);
  const { first, second } = parsed as { first?: unknown; second?: unknown };
  if (!timed(first) || typeof (first as { body?: unknown }).body !== "string" || !timed(second)) throw new Error(`client result is malformed: ${out}`);
  return { first: first as ClientResult["first"], second };
}

/** Runs the client in its own node process: it sends `first`, then `second` 300 ms later, and reports each one's status and wall time. */
function clientRun(url: string): Promise<ClientResult> {
  const script = `
    const base = ${JSON.stringify(url)};
    const timed = async (path, init) => { const t = performance.now(); const r = await fetch(base + path, init); const body = await r.text(); return { status: r.status, ms: Math.round(performance.now() - t), body }; };
    const first = timed("/api/seat/lease/dev.impl", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ holder: "ui-host", pid: ${String(process.pid)} }) });
    await new Promise((r) => setTimeout(r, 300));
    const second = await timed("/healthz");
    const done = await first;
    process.stdout.write(JSON.stringify({ first: done, second: { status: second.status, ms: second.ms } }));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => { if (code === 0) resolve(clientResultOf(out)); else reject(clientExitError(code, err)); });
  });
}

describe("workspaces-ckoha: the lease probe's ps does not hold the daemon's event loop", () => {
  it("reports a signalled client's null exit code", () => {
    expect(clientExitError(null, "terminated").message).toBe("client exited null: terminated");
    expect(clientExitError(2, "failed").message).toBe("client exited 2: failed");
  });
  it("another HTTP request is answered while a slow ps runs for a lease registration, which still records the holder's start time", async () => {
    writeExecutable(nodePath.join(scratch, "bin"), "ps", `sleep ${String(SLOW_PS_SECONDS)}\necho "${STUB_STARTED_AT}"`);
    vi.stubEnv("PATH", `${nodePath.join(scratch, "bin")}:/usr/bin:/bin`);
    db = createFullTestDb();
    const leases = new SeatLeaseStore(nodePath.join(scratch, "leases"));
    const setup = createTestApp(db, { appDeps: { seatLeases: leases } });
    const rig = setup.rigRepo.createRig("seat-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", model: "fable" });
    const port = await new Promise<number>((resolve) => {
      server = serve({ fetch: setup.app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => { resolve(info.port); });
    });

    const result = await clientRun(`http://127.0.0.1:${String(port)}`);

    expect(result.first.status).toBe(200);
    expect(JSON.parse(result.first.body)).toMatchObject({ ok: true, lease: { holder: "ui-host", holderStartedAt: STUB_STARTED_AT } });
    expect(result.first.ms).toBeGreaterThanOrEqual(SLOW_PS_SECONDS * 1000 - 100);
    expect(result.second.status).toBe(200);
    expect(result.second.ms, `healthz waited ${String(result.second.ms)} ms behind the ps`).toBeLessThan(1000);
  }, 20_000);

});

describe("workspaces-ckoha: a restore plan judges the leases it read before the plan was built", () => {
  it("each seat of the rig is judged from its read leases; a seat that was not read is reported as not judged, never as clear", async () => {
    const read: string[] = [];
    const store = {
      leases: (seat: string) => {
        read.push(seat);
        return Promise.resolve(seat === "dev-held@plan-rig" ? [{ holder: "ui-test-host", pid: 4242, liveness: "alive" as const }] : []);
      },
    };
    const judge = await leaseJudgeOf(store, { rig: { name: "plan-rig" }, nodes: [{ logicalId: mintLogicalId("dev.held") }, { logicalId: mintLogicalId("dev.free") }] });
    expect(read.sort()).toEqual(["dev-free@plan-rig", "dev-held@plan-rig"]);
    const held = judge?.(mintLogicalId("dev.held"));
    expect(held !== null && held !== undefined && "refusal" in held ? held.refusal : held).toContain("ui-test-host");
    expect(judge?.(mintLogicalId("dev.free"))).toBeNull();
    const unread = judge?.(mintLogicalId("dev.other"));
    expect(unread !== null && unread !== undefined && "warning" in unread ? unread.warning : unread).toMatch(/dev\.other: its leases were not judged/);
    expect(await leaseJudgeOf(undefined, { rig: { name: "plan-rig" }, nodes: [] })).toBeUndefined();
  });
});
