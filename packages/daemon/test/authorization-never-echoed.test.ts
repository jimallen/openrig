// workspaces-1tob (CoS ruling 2026-11-27): the CLI now sends this home's terminal token on every request to its own daemon, reads
// included, so the daemon must never log or echo an Authorization header: not in a response body or header, not on the console or
// stdio, not in a database row (events, audit, diagnostics), not in a file under its home. The first row drives a canary bearer, as
// the right token and as a wrong one, through the real middleware stack (createApp) at guarded, unguarded, refused, malformed and
// unknown routes, then searches every one of those surfaces for it. The second row is the census of the daemon src lines that read
// the header at all: each is classified, so a new reader fails it until someone says what it does with the value.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const CANARY = "tok-1tob" + "c".repeat(24); // the daemon's own terminal token for these rows
const WRONG = "tok-1tob" + "w".repeat(24); // a bearer this daemon does not hold
const TAILNET_PEER = "100.64.0.9";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });

/** Every row of every table, as text: events, audit records and diagnostics are all rows. */
function dumpDb(db: Database.Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return tables.map(({ name }) => `${name}:${JSON.stringify(db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all())}`).join("\n");
}

/** Every regular file under `root`, as text (a daemon writes its logs and records under its home). */
function dumpFiles(root: string): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(`${full}:${fs.readFileSync(full, "latin1")}`);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.join("\n");
}

describe("workspaces-1tob: the daemon never logs or echoes an Authorization header", () => {
  let db: Database.Database;
  let printed: string[];
  beforeEach(() => {
    db = createFullTestDb();
    printed = [];
    const keep = (...args: unknown[]) => { printed.push(args.map((a) => typeof a === "string" ? a : JSON.stringify(a) ?? String(a)).join(" ")); };
    for (const level of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, level).mockImplementation(keep);
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => { printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1")); return true; });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("a canary bearer, right and wrong, at every kind of route, appears on no surface (with positive controls for each instrument)", async () => {
    const { app } = createTestApp(db, { terminalBearerToken: CANARY, missionControlBearerToken: null });
    const requests: Array<{ method: string; path: string; from: string; body?: string }> = [
      { method: "GET", path: "/api/transcripts/dev%40r/tail", from: "127.0.0.1" }, // terminal-guarded read
      { method: "GET", path: "/api/transcripts/dev%40r/tail", from: TAILNET_PEER },
      { method: "GET", path: "/api/compaction/state?session=dev%40r", from: TAILNET_PEER },
      { method: "POST", path: "/api/transport/capture", from: TAILNET_PEER, body: JSON.stringify({ session: "dev@r" }) }, // guarded write
      { method: "GET", path: "/api/rigs", from: TAILNET_PEER }, // unguarded read
      { method: "GET", path: "/api/seat/held-messages/dev%40r", from: TAILNET_PEER },
      { method: "POST", path: "/api/queue/create", from: TAILNET_PEER, body: "{not json" }, // malformed write
      { method: "GET", path: "/api/no-such-route", from: TAILNET_PEER }, // unknown route
    ];
    const answers: string[] = [];
    let refused = 0;
    for (const bearer of [CANARY, WRONG]) {
      for (const r of requests) {
        const headers: Record<string, string> = { authorization: `Bearer ${bearer}`, ...(r.body !== undefined ? { "content-type": "application/json" } : {}) };
        const response = await app.request(r.path, { method: r.method, headers, ...(r.body !== undefined ? { body: r.body } : {}) }, peer(r.from));
        if (response.status === 401) refused++;
        answers.push(`${r.method} ${r.path} ${response.status} ${JSON.stringify([...response.headers.entries()])} ${await response.text()}`);
      }
    }
    // The wrong bearer was refused somewhere (so its refusal bodies are among those searched), and every request was answered.
    expect(refused).toBeGreaterThan(0);
    expect(answers).toHaveLength(requests.length * 2);
    // Reach: the rows got a success, a refusal, a malformed-body error, a handler failure and an unknown route, so the bodies searched
    // include every error path, not only the happy one.
    const statuses = new Set(answers.map((a) => Number(a.split(" ")[2])));
    for (const status of [200, 400, 401, 404, 500]) expect(statuses.has(status), `status ${status} reached`).toBe(true);
    const home = process.env["OPENRIG_HOME"] ?? "";
    const surfaces = { responses: answers.join("\n"), printed: printed.join("\n"), db: dumpDb(db), files: dumpFiles(home) };
    for (const [surface, text] of Object.entries(surfaces)) {
      expect({ surface, canary: text.includes(CANARY), wrong: text.includes(WRONG), bare: /tok-1tob[cw]{24}/.test(text) }).toEqual({ surface, canary: false, wrong: false, bare: false });
    }

    // Positive controls: each instrument finds the canary when it is there.
    console.error(`control ${CANARY}`);
    expect(printed.join("\n")).toContain(CANARY);
    db.exec("CREATE TABLE onetob_control (v TEXT)");
    db.prepare("INSERT INTO onetob_control (v) VALUES (?)").run(WRONG);
    expect(dumpDb(db)).toContain(WRONG);
    expect(home).not.toBe("");
    const control = path.join(home, `onetob-control-${process.pid}`);
    fs.writeFileSync(control, CANARY);
    try {
      expect(dumpFiles(home)).toContain(CANARY);
    } finally {
      fs.unlinkSync(control);
    }
    expect(answers.join("\n")).toContain("401");
  });
});

/** Where a daemon src line reads the Authorization header, and what it does with the value. Keyed by file, with the exact count of
 *  reading lines: a new reader, or one more in a classified file, fails the census until it is classified here. */
const READERS: Record<string, { lines: number; does: string }> = {
  "packages/daemon/src/server.ts": { lines: 1, does: "compares a health request bearer with held tokens before returning detailed health; never echoes it" },
  "packages/daemon/src/middleware/auth-bearer-token.ts": { lines: 2, does: "compares the bearer with the held tokens; the refusal body names only what failed" },
  "packages/daemon/src/middleware/browser-boundary.ts": { lines: 1, does: "compares the bearer with the held tokens (bearerFrom), for the browser boundary's verdict" },
  "packages/daemon/src/routes/activity.ts": { lines: 5, does: "compares the bearer with the activity hook token" },
  "packages/daemon/src/routes/require-sender-identity.ts": { lines: 1, does: "compares the bearer with the held tokens (presentedBearer) so a missing identity or a body-named actor acts only with one (workspaces-kzjz); answers true or false, never the value" },
  "packages/daemon/src/routes/rig-spec-source.ts": { lines: 1, does: "compares the bearer with the held token to classify the audit event; never records the credential" },
  "packages/daemon/src/routes/terminal-ws.ts": { lines: 1, does: "compares the bearer with the terminal token before the upgrade" },
};

describe("workspaces-1tob census: every daemon src line that reads the Authorization header is classified", () => {
  it("the readers are exactly the classified ones (the population is printed)", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/daemon/src"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(ts|js|mjs)$/.test(f));
    // A request's Authorization header, read by name (Hono's c.req.header, or a Headers get). Outbound requests the daemon makes SET
    // the header (`authorization: \`Bearer ...\``, headers.Authorization = ...) and are not reads.
    const READ = /\.header\(\s*["'`]authorization["'`]\s*\)|\.get\(\s*["'`]authorization["'`]\s*\)/i;
    const found: Record<string, number> = {};
    for (const file of files) {
      const n = fs.readFileSync(path.join(root, file), "utf8").split("\n").filter((line) => READ.test(line)).length;
      if (n > 0) found[file] = n;
    }
    process.stdout.write(`1tob authorization census: ${files.length} daemon src files, ${Object.values(found).reduce((a, b) => a + b, 0)} reading lines in ${Object.keys(found).length} files\n`);
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual(Object.fromEntries(Object.entries(READERS).map(([file, r]) => [file, r.lines])));
  });
});
