// OPR.0.4.6.MH5 C5 — the arch-P1 IMPORT-AUDIT static test (the FAC-1
// commit-4 pattern): the C1 module boundary made MECHANICAL so it survives
// every future editor.
//
// The Q2 purity discipline: the local review composer is a PURE function
// over LOCAL state — network I/O never enters the review domain. MH-5's
// fleet composer is the ONE sanctioned exception (the sibling aggregate's
// fan-out shell), so: every module under domain/review/ EXCEPT the fleet
// module must import NO hosts TRANSPORT/REGISTRY module and no node
// network primitive.
//
// ALLOWLISTED for everyone: domain/hosts/fanout-contract.js — a ZERO-I/O
// shared CONTRACT module whose own header pins "defined ONCE, imported
// everywhere, never retyped" (types.ts imports PerHostStatus from it; the
// boundary this audit defends is network I/O + registry reads, not a
// types-only contract).

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REVIEW_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/domain/review");
const FLEET_MODULE = "fleet-compose.ts";

/** Transport/registry/I-O import specifiers forbidden in the pure review
 *  domain. fanout-contract is deliberately NOT here (see header). */
const FORBIDDEN_SPECIFIERS = [
  // workspaces-o9o.161: the doorway to another daemon is the domain's RemoteDaemonClient port; its HTTP adapter sits in adapters/.
  "hosts/remote-daemon-client",
  "adapters/remote-daemon-http",
  "hosts/remote-daemon-http",
  "hosts/hosts-registry-reader",
  "hosts/read-through",
  "node:http",
  "node:https",
  "node:net",
  "undici",
];

// workspaces-43k2.18: other contexts reach hosts through its published ports.ts (Jim's Q001 rule), which only re-exports. A specifier
// of hosts/ports therefore names no module; each name imported through it is resolved to the hosts module ports.ts re-exports it
// from, and the checks below judge that module. A name ports.ts does not re-export by name (a default, a namespace import, a dynamic
// import, a local export) resolves to an UNRESOLVED marker, which no check accepts: the boundary cannot be dodged through the facade.
const HOSTS_PORTS = path.join(REVIEW_DIR, "../hosts/ports.ts");
const UNRESOLVED = "hosts/ports.js#UNRESOLVED:";

/** name -> source specifier ("./fanout-contract.js") for every named re-export in hosts/ports.ts. */
function hostsPortsReExports(): Map<string, string> {
  const map = new Map<string, string>();
  const re = /export\s+(?:type\s+)?\{([^}]*)\}\s*from\s+["']([^"']+)["']/g;
  const source = readFileSync(HOSTS_PORTS, "utf-8");
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    for (const part of m[1]!.split(",")) {
      const exported = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()?.trim();
      if (exported) map.set(exported, m[2]!);
    }
  }
  return map;
}

function isHostsPorts(spec: string): boolean {
  return /(^|\/)hosts\/ports(\.js|\.ts)?$/.test(spec);
}

/** The hosts modules a statement importing from hosts/ports reaches, one specifier per imported name. */
function resolveThroughHostsPorts(statement: string, spec: string, reExports: Map<string, string>): string[] {
  const braces = /\{([^}]*)\}/.exec(statement);
  const head = statement.replace(/\{[^}]*\}/, "");
  const out: string[] = [];
  // A default or namespace binding (import X / import * as X) names no re-export.
  if (/^\s*import\s+(?:type\s+)?(?:\*\s*as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*)\s*(?:,|from\b)/.test(head) && !/^\s*import\s+type\s+from\b/.test(head)) out.push(`${UNRESOLVED}default-or-namespace`);
  if (/^\s*export\s*\*/.test(statement)) out.push(`${UNRESOLVED}export-star`);
  for (const part of braces ? braces[1]!.split(",") : []) {
    const imported = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim();
    if (!imported) continue;
    const from = reExports.get(imported);
    out.push(from ? spec.replace(/hosts\/ports(\.js|\.ts)?$/, `hosts/${path.basename(from)}`) : `${UNRESOLVED}${imported}`);
  }
  return out.length > 0 ? out : [`${UNRESOLVED}side-effect`];
}

function importSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const reExports = hostsPortsReExports();
  const re = /(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (!spec) continue;
    if (!isHostsPorts(spec)) { specs.push(spec); continue; }
    specs.push(...(m[1] ? resolveThroughHostsPorts(m[0], spec, reExports) : [`${UNRESOLVED}dynamic`]));
  }
  return specs;
}

describe("MH-5 P1 — the review-domain import boundary (static audit)", () => {
  const files = readdirSync(REVIEW_DIR).filter((f) => f.endsWith(".ts"));

  it("an import through hosts/ports resolves to the hosts module behind each name (the facade hides nothing)", () => {
    expect(importSpecifiers('import type { PerHostStatus } from "../hosts/ports.js";')).toEqual(["../hosts/fanout-contract.js"]);
    expect(importSpecifiers('import { resolveHost, LOCAL_HOST_ID as L } from "../hosts/ports.js";'))
      .toEqual(["../hosts/hosts-registry-reader.js", "../hosts/fanout-contract.js"]);
    expect(importSpecifiers('import { type RemoteDaemonClient } from "../hosts/ports.js";')).toEqual(["../hosts/remote-daemon-client.js"]);
    expect(importSpecifiers('import * as hosts from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}default-or-namespace`]);
    expect(importSpecifiers('import { notPublished } from "../hosts/ports.js";')).toEqual([`${UNRESOLVED}notPublished`]);
    expect(importSpecifiers('const h = import("../hosts/ports.js");')).toEqual([`${UNRESOLVED}dynamic`]);
  });

  it("the review dir is non-empty and carries the fleet module (the audit is not vacuous)", () => {
    expect(files.length).toBeGreaterThan(1);
    expect(files).toContain(FLEET_MODULE);
  });

  it("every review-domain module EXCEPT the fleet module imports no hosts transport/registry or network primitive", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file === FLEET_MODULE) continue;
      const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, file), "utf-8"));
      for (const spec of specs) {
        if (FORBIDDEN_SPECIFIERS.some((f) => spec.includes(f))) {
          offenders.push(`${file} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the fleet module IS the transport importer (the boundary is real, not a dead rule)", () => {
    const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, FLEET_MODULE), "utf-8"));
    expect(specs.some((s) => s.includes("hosts/remote-daemon-client"))).toBe(true);
    expect(specs.some((s) => s.includes("hosts/hosts-registry-reader"))).toBe(true);
  });

  it("outside the fleet module, hosts/ imports are AT MOST the zero-I/O fanout contract", () => {
    for (const file of files) {
      if (file === FLEET_MODULE) continue;
      const specs = importSpecifiers(readFileSync(path.join(REVIEW_DIR, file), "utf-8"));
      const hostsImports = specs.filter((s) => s.includes("/hosts/") || s.startsWith("hosts/"));
      for (const spec of hostsImports) {
        expect(spec).toContain("hosts/fanout-contract");
      }
    }
  });
});
