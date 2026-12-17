// workspaces-1tob (CoS ruling 2026-11-27): the CLI now sends this home's terminal token on every request to its own daemon, reads
// included, so the daemon must never log or echo an Authorization header: not in a response body or header, not on the console or
// stdio, not in a database row (events, audit, diagnostics), not in a file under its home. The first row drives a canary bearer, as
// the right token and as a wrong one, through the real middleware stack (createApp) at guarded, unguarded, refused, malformed and
// unknown routes, then searches every one of those surfaces for it. workspaces-06u5: the daemon holds no token any more and the CLI
// sends none, but a stale client or a stranger may still present one, so the rule stands: the canary is now a bearer the daemon ignores,
// presented from a trusted peer and from an outside one (refused 403). The second row is the census of the daemon src lines that read
// the header at all: each is classified, so a new reader fails it until someone says what it does with the value.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const CANARY = "tok-1tob" + "c".repeat(24); // a leftover terminal token a stale client might still send
const WRONG = "tok-1tob" + "w".repeat(24); // any other bearer
const TAILNET_PEER = "100.64.0.9";
const OUTSIDE_PEER = "192.168.1.20";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address, localAddress: "100.64.7.8" } }, outgoing: {} });

/** Every row of every table, as text: events, audit records and diagnostics are all rows. */
function dumpDb(db: Database.Database): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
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
    const maybeString = (v: string | undefined): string | undefined => v;
    const keep = (...args: unknown[]) => {
      printed.push(args.map((a) => (typeof a === "string" ? a : (maybeString(JSON.stringify(a)) ?? String(a)))).join(" "));
    };
    for (const level of ["log", "error", "warn", "info", "debug"] as const) vi.spyOn(console, level).mockImplementation(keep);
    for (const stream of [process.stdout, process.stderr]) {
      vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array) => { printed.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("latin1")); return true; });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("a canary bearer, right and wrong, at every kind of route, appears on no surface (with positive controls for each instrument)", async () => {
    const { app } = createTestApp(db);
    const requests: { method: string; path: string; from: string; body?: string }[] = [
      { method: "GET", path: "/api/transcripts/dev%40r/tail", from: OUTSIDE_PEER }, // refused before any route
      { method: "POST", path: "/api/queue/create", from: OUTSIDE_PEER, body: "{}" },
      { method: "GET", path: "/api/transcripts/dev%40r/tail", from: TAILNET_PEER },
      { method: "GET", path: "/api/compaction/state?session=dev%40r", from: TAILNET_PEER },
      { method: "POST", path: "/api/transport/capture", from: TAILNET_PEER, body: JSON.stringify({ session: "dev@r" }) }, // guarded write
      { method: "GET", path: "/api/rigs", from: TAILNET_PEER }, // unguarded read
      { method: "GET", path: "/api/worktree/seat-inventory", from: TAILNET_PEER }, // the worktree seat inventory (no token since 06u5)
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
        if (response.status === 403) refused++;
        answers.push(`${r.method} ${r.path} ${String(response.status)} ${JSON.stringify([...response.headers.entries()])} ${await response.text()}`);
      }
    }
    // Both bearers were refused somewhere (so its refusal bodies are among those searched), and every request was answered.
    expect(refused).toBeGreaterThan(0);
    expect(answers).toHaveLength(requests.length * 2);
    // Reach: the rows got a success, a refusal, a malformed-body error, a handler failure and an unknown route, so the bodies searched
    // include every error path, not only the happy one.
    const statuses = new Set(answers.map((a) => Number(a.split(" ")[2])));
    for (const status of [200, 400, 403, 404, 500]) expect(statuses.has(status), `status ${String(status)} reached`).toBe(true);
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
    const control = path.join(home, `onetob-control-${String(process.pid)}`);
    fs.writeFileSync(control, CANARY);
    try {
      expect(dumpFiles(home)).toContain(CANARY);
    } finally {
      fs.unlinkSync(control);
    }
    expect(answers.join("\n")).toContain("outside_tailnet");
  });
});

/** Where a daemon src line reads the Authorization header, and what it does with the value. Keyed by file, with the exact count of
 *  reading lines: a new reader, or one more in a classified file, fails the census until it is classified here. */
// workspaces-06u5: the daemon holds no token, so no src line reads a request's Authorization header (the server's health check, the
// token gate, the browser boundary's waiver, the activity hook token, the sender-identity bearer, the spec-source audit and the
// terminal upgrade all stopped). The census stays at zero: a new reader fails it until it is classified here.
const READERS: Record<string, { lines: number; does: string }> = {};

const READ = /\.header\(\s*["'`]authorization["'`]\s*\)|\.get\(\s*["'`]authorization["'`]\s*\)/i;

/** Count access to whole header collections, including Node's raw and distinct forms. This deliberately includes outbound and
 *  response headers too: each site is classified, so a new raw read cannot hide behind an assumption about the receiver. */
function headerCollectionReads(source: string): number {
  const tree = ts.createSourceFile("header-census.ts", source, ts.ScriptTarget.Latest, true);
  const names = new Set(["headers", "rawHeaders", "headersDistinct"]);
  const requestAliases: Set<string> = new Set();
  const headerMethodAliases: Set<string> = new Set();
  const isDirectRequestName = (name: string): boolean => /^(req|request|incoming)$/.test(name);
  const isRequestName = (node: ts.Node): boolean => ts.isIdentifier(node) && (isDirectRequestName(node.text) || requestAliases.has(node.text));
  const isRequestReceiver = (node: ts.Node): boolean => isRequestName(node) ||
    (ts.isPropertyAccessExpression(node) && isDirectRequestName(node.name.text));
  const isHeaderMethodExpr = (node: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(node) && node.name.text === "header" && isRequestReceiver(node.expression))
    || (ts.isIdentifier(node) && headerMethodAliases.has(node.text));
  let changed = true;
  while (changed) {
    changed = false;
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) {
          if (isRequestReceiver(node.initializer) && !requestAliases.has(node.name.text)) {
            requestAliases.add(node.name.text);
            changed = true;
          } else if (isHeaderMethodExpr(node.initializer) && !headerMethodAliases.has(node.name.text)) {
            headerMethodAliases.add(node.name.text);
            changed = true;
          }
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const prop = el.propertyName ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text : undefined) : el.name.text;
            if (prop !== undefined && isDirectRequestName(prop) && !requestAliases.has(el.name.text)) {
              requestAliases.add(el.name.text);
              changed = true;
            } else if (prop === "header" && isRequestReceiver(node.initializer) && !headerMethodAliases.has(el.name.text)) {
              headerMethodAliases.add(el.name.text);
              changed = true;
            }
          }
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
        if (isRequestReceiver(node.right) && !requestAliases.has(node.left.text)) {
          requestAliases.add(node.left.text);
          changed = true;
        } else if (isHeaderMethodExpr(node.right) && !headerMethodAliases.has(node.left.text)) {
          headerMethodAliases.add(node.left.text);
          changed = true;
        }
      }
      ts.forEachChild(node, collect);
    };
    collect(tree);
  }
  const staticName = (node: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isComputedPropertyName(node)) return staticName(node.expression);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticName(node.left), right = staticName(node.right);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    return undefined;
  };
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length === 0 && isHeaderMethodExpr(node.expression)) count++;
    if (ts.isPropertyAccessExpression(node) && names.has(node.name.text)) count++;
    if (ts.isElementAccessExpression(node)) {
      const key = staticName(node.argumentExpression);
      if ((key !== undefined && names.has(key)) ||
        (key === undefined && isRequestName(node.expression))) count++;
    }
    if (ts.isBindingElement(node)) {
      const property = node.propertyName ?? node.name;
      const key = ts.isIdentifier(property) ? property.text : staticName(property);
      if (key !== undefined && names.has(key)) count++;
      if (node.propertyName && ts.isComputedPropertyName(node.propertyName) && key === undefined) count++;
    }
    if ((ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) && isRequestName(node.expression)) count++;
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "Object.assign" && node.arguments.some(isRequestName)) count++;
    if (ts.isCallExpression(node) && ["Reflect.get", "Object.getOwnPropertyDescriptor"].includes(node.expression.getText(tree))) {
      const target = node.arguments[0], property = node.arguments[1];
      const key = property ? staticName(property) : undefined;
      if ((key !== undefined && names.has(key)) || (key === undefined && target && isRequestName(target))) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return count;
}

const HEADER_COLLECTIONS: Record<string, { count: number; does: string }> = {
  "packages/daemon/src/adapters/node-request-arrival.ts": { count: 2, does: "reads Node raw headers only to retain diagnostic-attempt pairs" },
  "packages/daemon/src/adapters/node-websocket.ts": { count: 2, does: "reads upgrade host from raw headers and an outbound response content type" },
  "packages/daemon/src/adapters/pi-openrouter-charge.ts": { count: 1, does: "reads outbound response content length" },
  "packages/daemon/src/domain/provider/pi/pi-credential-gate.ts": { count: 1, does: "checks whether model configuration includes headers" },
  "packages/daemon/src/adapters/remote-daemon-http.ts": { count: 6, does: "spreads adapter-created outbound request options, forwards caller-provided headers and reads response metadata; no inbound Authorization header read" },
  "packages/daemon/src/adapters/slack-http-transport.ts": { count: 3, does: "constructs three outbound Slack bearer headers for GET, form POST and JSON POST; returns response status/body metadata, never a request header" },
  "packages/daemon/src/adapters/verified-credential-fetch.ts": { count: 7, does: "constructs and validates outbound request headers and response metadata" },
  "packages/daemon/src/domain/provider/claude/claude-managed-launch.ts": { count: 1, does: "copies a Claude launch request, not HTTP headers" },
  "packages/daemon/src/domain/request-phase-observer.ts": { count: 1, does: "reads the arrival port's diagnostic-only headers" },
  "packages/daemon/src/middleware/browser-boundary.ts": { count: 1, does: "reads Node raw headers to enforce the browser boundary" },
  "packages/daemon/src/middleware/native-nonce-redaction.ts": { count: 2, does: "reads and copies response headers while redacting the native nonce" },
};

describe("workspaces-1tob census: every daemon src line that reads the Authorization header is classified", () => {
  it("the reader census recognizes raw Node header reads", () => {
    for (const source of [
      "request.rawHeaders", "req['headers']", "incoming.headersDistinct", "const {rawHeaders: h} = req", "const {headers} = req",
      "req['raw' + 'Headers']", "request[key]", "const {[key]: h} = req", "const copy = {...request}", "Object.assign({}, request)",
      "Reflect.get(req, 'rawHeaders')", "Object.getOwnPropertyDescriptor(req, 'headers')", "void c.req.header()", "request.header()",
      "const r = c.req; void r.header()", "const r = c.req; const r2 = r; void r2.header()", "const { req: r } = c; void r.header()",
      "const h = c.req.header; void h()", "const { header: h } = c.req; void h()", "const r = c.req; void r[key]", "const r = c.req; const copy = { ...r }",
    ]) {
      expect(headerCollectionReads(source), source).toBe(1);
    }
    expect(headerCollectionReads("const header = 'rawHeaders'; // req.headers")).toBe(0);
    expect(headerCollectionReads("res.header(); c.req.header('authorization'); facts.header(); const r = other; void r.header();")).toBe(0);
  });
  it("a planted whole-header Hono read changes the classified count", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/daemon/src/middleware/request-phase.ts";
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const baseline = HEADER_COLLECTIONS[file]?.count ?? 0;
    expect(headerCollectionReads(source)).toBe(baseline);
    expect(headerCollectionReads(`${source}\nvoid c.req.header();\n`)).toBe(baseline + 1);
  });
  it("the reader pattern finds a read by name (positive control for the zero below)", () => {
    for (const line of ['c.req.header("Authorization")', "c.req.header('authorization')", 'headers.get("Authorization")']) expect(READ.test(line), line).toBe(true);
    for (const line of ['headers: { authorization: `Bearer ${t}` }', 'c.req.header("X-OpenRig-Session")']) expect(READ.test(line), line).toBe(false);
  });
  it("the readers are exactly the classified ones (the population is printed)", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/daemon/src"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(ts|js|mjs)$/.test(f));
    // A request's Authorization header, read by name (Hono's c.req.header, or a Headers get). Outbound requests the daemon makes SET
    // the header (`authorization: \`Bearer ...\``, headers.Authorization = ...) and are not reads.

    const found: Record<string, number> = {};
    for (const file of files) {
      const n = fs.readFileSync(path.join(root, file), "utf8").split("\n").filter((line) => READ.test(line)).length;
      if (n > 0) found[file] = n;
    }
    process.stdout.write(`1tob authorization census: ${String(files.length)} daemon src files, ${String(Object.values(found).reduce((a, b) => a + b, 0))} reading lines in ${String(Object.keys(found).length)} files\n`);
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual(Object.fromEntries(Object.entries(READERS).map(([file, r]) => [file, r.lines])));
  });

  it("every whole-header collection access is classified", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/daemon/src"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => /\.(ts|js|mjs)$/.test(f));
    const found: Record<string, number> = {};
    for (const file of files) {
      const count = headerCollectionReads(fs.readFileSync(path.join(root, file), "utf8"));
      if (count > 0) found[file] = count;
    }
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual(Object.fromEntries(Object.entries(HEADER_COLLECTIONS).map(([file, r]) => [file, r.count])));
  });
});
