// FORK-OWNED (jimallen/openrig; not in upstream mvschwarz/openrig). OF-223, Jim's decision "enforce + ratchet": the domain
// (src/domain) depends on no adapter, no src/db and no infrastructure module. Today's violations are recorded in
// local/architecture/hexagonal-baseline.txt; this file fails on any violation not recorded there, and on any recorded one that
// is gone, so the baseline only shrinks. The rule, the type-only decision and the procedure for porting upstream code are in
// local/architecture/hexagonal-boundary.md.
//
// Census (instrument: the TypeScript parser over every file under packages/daemon/src/domain that the daemon's tsconfig compiles:
// .ts, .tsx, .mts, .cts and their .d.* forms; helpers/fork-hexagonal-boundary.ts).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import {
  ALLOWED_DOMAIN_NODE_BUILTINS, BASELINE_PATH, DAEMON_ROOT, DOMAIN_DIR, FORK_BASE, GLOBAL_FETCH, GLOBAL_REQUEST, GLOBAL_RESPONSE, INFRASTRUCTURE_MODULES, RULE_DOC, SYNC_COMMAND, attributeToUpstream, chooseUpstreamRef, classifyEdge, compareToBaseline,
  describeComparison, isForbiddenInfrastructureSpecifier, isForkUrl,
  formatBaseline, isPerimeterPath, parseBaseline, planSync, scanDomain, scanGlobalFetch, scanImports, violationKey, violationsInSource, type BaselineEntry, type Violation,
} from "./helpers/fork-hexagonal-boundary.js";

const scan = scanDomain();
const baseline = parseBaseline(readFileSync(BASELINE_PATH, "utf8"));

describe("egy6.1 S5b: provider filesystem boundary", () => {
  it("keeps provider identity and usage readers free of filesystem imports", () => {
    const affected = new Set([
      "src/domain/provider/claude-auth-status-reader.ts",
      "src/domain/provider/claude-usage-reader.ts",
      "src/domain/provider/codex-auth-reader.ts",
    ]);
    expect(scan.violations.filter((v) => affected.has(v.file) && v.target === "node:fs").map(violationKey)).toEqual([]);
  });
});

describe("egy6.1 S5c: review filesystem boundary", () => {
  it("keeps review gather, proof and freeze free of filesystem imports", () => {
    const affected = new Set([
      "src/domain/review/freeze.ts",
      "src/domain/review/gather.ts",
      "src/domain/review/proof-io.ts",
    ]);
    expect(scan.violations.filter((v) => affected.has(v.file) && v.target === "node:fs").map(violationKey)).toEqual([]);
  });
});

describe("egy6.1 S5a: health filesystem boundary", () => {
  it("keeps health domain files free of filesystem imports", () => {
    const health = new Set([
      "src/domain/health/health-checkpoints.ts",
      "src/domain/health/health-context.ts",
      "src/domain/health/health-passive-ceremony.ts",
      "src/domain/health/health-policy.ts",
    ]);
    expect(scan.violations.filter((v) => health.has(v.file) && (v.target === "node:fs" || v.target === "node:fs/promises")).map(violationKey)).toEqual([]);
  });
});

describe("egy6.1 S4a: Slack file I/O boundary", () => {
  it("keeps config and attachment orchestration free of filesystem imports", () => {
    const affected = new Set([
      "src/domain/gateway/slack/config.ts",
      "src/domain/gateway/slack/slack-delivery.ts",
      "src/domain/gateway/slack/slack-subsystem.ts",
    ]);
    expect(scan.violations.filter((v) => affected.has(v.file) && v.target === "node:fs").map(violationKey)).toEqual([]);
  });
});

describe("egy6.1 S4b: durable gateway filesystem boundary", () => {
  it("keeps the durable gateway stores free of filesystem imports", () => {
    const affected = new Set([
      "src/domain/gateway/connections-projection.ts",
      "src/domain/gateway/dispatch-buffer.ts",
      "src/domain/gateway/human-registry.ts",
      "src/domain/gateway/slack/state-store.ts",
    ]);
    expect(scan.violations.filter((v) => affected.has(v.file) && v.target === "node:fs").map(violationKey)).toEqual([]);
  });
});

// Node filesystem adapter calls must live outside the domain even when the
// implementation is passed structurally and therefore imports no node:fs.
function nodeFsAdapterCalls(source: string, file = "domain.ts"): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const methods = new Set(["openSync", "fstatSync", "readSync", "closeSync", "lstatSync", "realpathSync"]);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && methods.has(node.name.text)) found.push(node.name.text);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && methods.has(node.argumentExpression.text)) {
      found.push(node.argumentExpression.text);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const name = node.propertyName ?? node.name;
      if (ts.isIdentifier(name) && methods.has(name.text)) found.push(name.text);
    }
    if (ts.isMethodSignature(node) && ts.isIdentifier(node.name) && methods.has(node.name.text)) found.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

describe("guarded file Node adapter boundary", () => {
  it("keeps Node filesystem adapter calls out of every domain source", () => {
    expect(nodeFsAdapterCalls('const x = renamed.openSync(path, flags); const y = renamed["readSync"](fd, buf);')).toEqual(["openSync", "readSync"]);
    expect(nodeFsAdapterCalls('const { openSync: open } = fs; interface Reader { readSync(): void }')).toEqual(["openSync", "readSync"]);
    expect(nodeFsAdapterCalls('// fs.openSync(path) is a comment\nconst s = "fs.readSync(fd)";')).toEqual([]);
    const found = scan.files.flatMap((file) => nodeFsAdapterCalls(readFileSync(path.join(DAEMON_ROOT, file), "utf8"), file)
      .map((method) => `${file}: ${method}`));
    expect(found).toEqual([]);
  });
});

describe("hexagonal boundary census: the scan", () => {
  it("positive control: the scan saw the whole domain tree, nested folders included", () => {
    console.log(`[OF-223] scanned ${String(scan.files.length)} domain files; ${String(scan.violations.length)} violations (${String(scan.statements)} import statements); baseline ${String(baseline.length)} lines (${String(baseline.filter((e) => e.origin === "upstream").length)} upstream, ${String(baseline.filter((e) => e.origin === "fork").length)} fork)`);
    expect(scan.files.length).toBeGreaterThan(500);
    expect(scan.files).toContain("src/domain/event-bus.ts");
    expect(scan.files.some((f) => f.startsWith("src/domain/gateway/"))).toBe(true);
    expect(scan.files.every((f) => f.startsWith("src/domain/"))).toBe(true);
    // The domain tree is clean (0 violations), and the scan catches a planted infrastructure import.
    expect(scan.violations).toEqual([]);
    const planted = violationsInSource("src/domain/event-bus.ts", 'import type Database from "better-sqlite3";\n');
    expect(planted.violations.map(violationKey)).toEqual(["src/domain/event-bus.ts better-sqlite3 type"]);
  });

  it("every import whose module cannot be read statically is a known one (a new one would be invisible to this census)", () => {
    expect(scan.unresolved.map((u) => `${u.file} ${u.form}`)).toEqual([]);
  });
});

describe("hexagonal boundary census: every file the daemon build compiles is scanned (review F1)", () => {
  it("every TypeScript source under src/domain (a plain directory walk, any of .ts .tsx .mts .cts) is scanned", () => {
    const walk = (rel: string): string[] => readdirSync(path.join(DAEMON_ROOT, rel), { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? walk(`${rel}/${d.name}`) : d.isFile() ? [`${rel}/${d.name}`] : []);
    const sources = walk(DOMAIN_DIR).filter((f) => /\.[cm]?tsx?$/.test(f));
    expect(sources.length).toBeGreaterThan(500);
    expect(sources.filter((f) => !scan.files.includes(f))).toEqual([]);
  });

  // A daemon root in a temp folder, holding one domain file of each extension tsc compiles, each importing a forbidden module.
  const probeRoot = (files: Record<string, string>, run: (root: string) => void): void => {
    const root = mkdtempSync(path.join(tmpdir(), "of223-ext-"));
    try {
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), text);
      }
      run(root);
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const IMPORT_CP = `import { execFileSync } from "node:child_process";\n`;

  for (const ext of [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts"]) {
    it(`a domain file ending in ${ext} is scanned, and its forbidden import is a violation`, () => {
      probeRoot({ [`src/domain/nested/probe${ext}`]: IMPORT_CP }, (root) => {
        const s = scanDomain(root);
        expect(s.files).toEqual([`src/domain/nested/probe${ext}`]);
        expect(s.violations.map(violationKey)).toEqual([`src/domain/nested/probe${ext} node:child_process value`]);
      });
    });
  }

  it("a .tsx file is parsed as TSX (JSX text that reads like an import is not one), and files tsc does not compile are not scanned", () => {
    // Parsed as plain TS, `<p>import("node:fs") ...</p>` is a type assertion on a real dynamic import of node:fs.
    probeRoot({
      "src/domain/view.tsx": `${IMPORT_CP}export const v = <p>import("node:fs") is text here</p>;\n`,
      "src/domain/plain.js": IMPORT_CP,
      "src/domain/notes.md": IMPORT_CP,
    }, (root) => {
      const s = scanDomain(root);
      expect(s.files).toEqual(["src/domain/view.tsx"]);
      expect(s.violations.map(violationKey)).toEqual(["src/domain/view.tsx node:child_process value"]);
    });
  });

  // workspaces-39r49 L363: the one-hop perimeter covers everything under src/lib (M6), and node:net is infrastructure a perimeter module can reach (M8).
  it("a domain file reaching node:net through a nested src/lib module is a perimeter violation (39r49 L363 M6)", () => {
    expect(isPerimeterPath("src/lib/nested/net-wrap.ts")).toBe(true);
    probeRoot({
      "src/domain/uses-wrap.ts": "import { wrap } from \"../lib/nested/net-wrap.js\";\nexport const w = wrap;\n",
      "src/lib/nested/net-wrap.ts": "import { connect } from \"node:net\";\nexport const wrap = connect;\n",
    }, (root) => {
      const s = scanDomain(root);
      expect(s.perimeter).toEqual(["src/lib/nested/net-wrap.ts"]);
      expect(s.violations.map((v) => [v.file, v.target, v.rule, v.reaches?.join(",")].join(" "))).toEqual(["src/domain/uses-wrap.ts src/lib/nested/net-wrap.js domain-reaches-infrastructure node:net"]);
    });
  });

  it("a top-level src module importing node:net carries node:net to the domain file that imports it (39r49 L363 M8)", () => {
    probeRoot({
      "src/domain/uses-net.ts": "import { dial } from \"../dialer.js\";\nexport const d = dial;\n",
      "src/dialer.ts": "import { connect } from \"node:net\";\nexport const dial = connect;\n",
    }, (root) => {
      const s = scanDomain(root);
      expect(s.violations.map((v) => [v.file, v.target, v.rule, v.reaches?.join(",")].join(" "))).toEqual(["src/domain/uses-net.ts src/dialer.js domain-reaches-infrastructure node:net"]);
    });
  });
});

describe("hexagonal boundary census: the ratchet against the baseline", () => {
  it("has no violation the baseline does not record, no stale line and no line to tighten", () => {
    const comparison = compareToBaseline(scan.violations, baseline);
    expect(describeComparison(comparison)).toBe("");
  });

  it("every baseline line names a domain file and a target the rule forbids", () => {
    for (const e of baseline) {
      expect(e.file.startsWith("src/domain/"), e.file).toBe(true);
      if (e.target === GLOBAL_FETCH || e.target === GLOBAL_RESPONSE || e.target === GLOBAL_REQUEST) { expect(e.kind, `${e.file} ${e.target}`).toBe("value"); continue; }
      expect(classifyEdge(e.file, e.target.startsWith("src/") ? relativeFrom(e.file, e.target) : e.target), `${e.file} ${e.target}`).not.toBeNull();
    }
  });
});

describe("the parser: every import form, and nothing that only mentions a module", () => {
  const edges = (source: string) => scanImports("src/domain/x.ts", source).edges.map((e) => `${e.form} ${e.kind} ${e.specifier}`);

  it("reads static, side-effect, type-only, inline-type, export-from, import-equals, dynamic, require and type-position imports", () => {
    const source = [
      `import { a } from "../adapters/a.js";`,
      `import "../adapters/side.js";`,
      `import type { T } from "../adapters/t.js";`,
      `import { type U, type V } from "../adapters/uv.js";`,
      `import { type W, x } from "../adapters/wx.js";`,
      `import Default, { type Y } from "../adapters/dy.js";`,
      `import * as ns from "node:os";`,
      `export { e } from "../adapters/e.js";`,
      `export type { F } from "../adapters/f.js";`,
      `export { type G } from "../adapters/g.js";`,
      `export * from "../adapters/star.js";`,
      `import cp = require("child_process");`,
      `const lazy = await import("node:net");`,
      `const fs = require("fs");`,
      `let d: import("better-sqlite3").Database;`,
      `import {`,
      `  one,`,
      `  type two,`,
      `} from "../adapters/multi.js";`,
    ].join("\n");
    expect(edges(source)).toEqual([
      "import value ../adapters/a.js",
      "import value ../adapters/side.js",
      "import-type type ../adapters/t.js",
      "import-type type ../adapters/uv.js",
      "import value ../adapters/wx.js",
      "import value ../adapters/dy.js",
      "import value node:os",
      "export-from value ../adapters/e.js",
      "export-from type ../adapters/f.js",
      "export-from type ../adapters/g.js",
      "export-from value ../adapters/star.js",
      "import-equals value child_process",
      "dynamic-import value node:net",
      "require value fs",
      "type-position-import type better-sqlite3",
      "import value ../adapters/multi.js",
    ]);
    // The multi-line import is reported at the line it starts on.
    expect(scanImports("src/domain/x.ts", source).edges.at(-1)?.line).toBe(16);
  });

  it("does not count a module named in a string, a template, a comment or a JSDoc type", () => {
    const source = [
      `// import { a } from "../adapters/a.js";`,
      `/* import "node:child_process"; require("node:fs") */`,
      `/** @type {import("better-sqlite3").Database} */`,
      `const s = "import x from '../adapters/tmux.js'";`,
      "const t = `require(\"node:fs\"); import(\"node:net\")`;",
      `const u = ["node:child_process", "../db/connection.js"];`,
      `const worker = String.raw\`const fs = require("node:fs");\`;`,
    ].join("\n");
    expect(scanImports("src/domain/x.ts", source)).toEqual({ edges: [], unresolved: [] });
  });

  it("reports a dynamic import or require it cannot resolve, instead of dropping it", () => {
    const result = scanImports("src/domain/x.ts", `const m = await import(path);\nconst n = require(name);`);
    expect(result.edges).toEqual([]);
    expect(result.unresolved.map((u) => `${u.form}@${String(u.line)}`)).toEqual(["dynamic-import@1", "require@2"]);
  });
});

describe("the rule: which targets a domain file may not import", () => {
  it.each([
    ['import { gate } from "../../middleware/gate.js";', "value"],
    ['export { gate } from "../../middleware/gate.js";', "value"],
    ['const gate = import("../../middleware/gate.js");', "value"],
    ['import type { Gate } from "../../middleware/gate.js";', "type"],
  ] as const)("rejects a domain-to-middleware edge: %s", (source, kind) => {
    const file = "src/domain/nested/probe.ts";
    const violations = violationsInSource(file, source).violations;
    expect(violations.map(violationKey)).toEqual([`${file} src/middleware/gate.js ${kind}`]);
    expect(describeComparison(compareToBaseline(violations, []))).toContain("src/middleware/gate.js");
  });

  it("does not confuse a sibling with middleware", () => {
    expect(classifyEdge("src/domain/a.ts", "../middleware-extra/gate.js")).toBeNull();
    expect(classifyEdge("src/domain/a.ts", "../middleware")).toEqual({ target: "src/middleware", rule: "domain-imports-adapter" });
  });

  it("the domain census rejects a planted middleware import", () => {
    const root = mkdtempSync(path.join(tmpdir(), "middleware-boundary-"));
    try {
      const domain = path.join(root, "src/domain");
      mkdirSync(domain, { recursive: true });
      writeFileSync(path.join(domain, "probe.ts"), 'import "../middleware/gate.js";\n');
      const scan = scanDomain(root);
      expect(scan.files).toEqual(["src/domain/probe.ts"]);
      expect(describeComparison(compareToBaseline(scan.violations, []))).toContain("src/middleware/gate.js");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forbids adapters, src/db and the infrastructure modules, by position; allows the rest", () => {
    expect(classifyEdge("src/domain/a.ts", "../adapters/tmux.js")).toEqual({ target: "src/adapters/tmux.js", rule: "domain-imports-adapter" });
    expect(classifyEdge("src/domain/gateway/b.ts", "../../adapters/hc-client.js")).toEqual({ target: "src/adapters/hc-client.js", rule: "domain-imports-adapter" });
    expect(classifyEdge("src/domain/a.ts", "../db/connection.js")).toEqual({ target: "src/db/connection.js", rule: "domain-imports-db" });
    expect(classifyEdge("src/domain/a.ts", "../db/migrations/001_x.js")?.rule).toBe("domain-imports-db");
    for (const spec of [
      "better-sqlite3", "fs", "node:fs", "fs/promises", "node:fs/promises", "child_process", "node:child_process",
      "net", "node:net", "http", "node:http", "https", "node:https", "os", "node:os", "worker_threads", "node:worker_threads",
      "async_hooks", "node:async_hooks", "dns", "node:dns", "dns/promises", "node:dns/promises", "tls", "node:tls",
      "dgram", "node:dgram", "cluster", "node:cluster", "vm", "node:vm", "v8", "node:v8", "inspector", "node:inspector",
      "readline", "node:readline", "tty", "node:tty", "process", "node:process", "module", "node:module", "timers", "node:timers",
      "perf_hooks", "node:perf_hooks", "timers/promises", "node:timers/promises",
    ]) {
      expect(classifyEdge("src/domain/a.ts", spec)?.rule, spec).toBe("domain-imports-infrastructure");
      expect(isForbiddenInfrastructureSpecifier(spec), spec).toBe(true);
    }
    // Any explicit node:* specifier outside the closed allowlist is refused by default (including future builtins).
    expect(classifyEdge("src/domain/a.ts", "node:future_builtin")?.rule).toBe("domain-imports-infrastructure");
    expect(classifyEdge("src/domain/a.ts", "fs")?.target).toBe("node:fs");
    expect(classifyEdge("src/domain/a.ts", "async_hooks")?.target).toBe("node:async_hooks");
    expect(classifyEdge("src/domain/a.ts", "perf_hooks")?.target).toBe("node:perf_hooks");
    expect(classifyEdge("src/domain/a.ts", "timers/promises")?.target).toBe("node:timers/promises");
    expect(INFRASTRUCTURE_MODULES.has("node:async_hooks")).toBe(true);
    expect(INFRASTRUCTURE_MODULES.has("node:perf_hooks")).toBe(true);
    expect(INFRASTRUCTURE_MODULES.has("node:timers/promises")).toBe(true);
    expect([...ALLOWED_DOMAIN_NODE_BUILTINS].sort()).toEqual([
      "node:buffer", "node:crypto", "node:path", "node:path/posix",
      "node:string_decoder", "node:url", "node:util",
    ]);
    for (const spec of ["./types.js", "../lib/pane-envelope.js", "node:path", "path", "node:crypto", "crypto", "yaml", "ulid", "../adapters-like/x.js"]) {
      expect(classifyEdge("src/domain/a.ts", spec), spec).toBeNull();
    }
  });

  it("workspaces-j8q5z: default-deny Node builtin census prints the allowed domain population and rejects planted node:http / node:async_hooks", () => {
    const byModule: Map<string, number> = new Map();
    for (const file of scan.files) {
      const { edges } = scanImports(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8"));
      for (const edge of edges) {
        if (edge.specifier.startsWith(".")) continue;
        const norm = edge.specifier.startsWith("node:") ? edge.specifier : `node:${edge.specifier}`;
        if (ALLOWED_DOMAIN_NODE_BUILTINS.has(norm)) {
          byModule.set(norm, (byModule.get(norm) ?? 0) + 1);
        }
      }
    }
    const summary = [...byModule.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([m, n]) => `${m}=${String(n)}`).join(", ");
    console.log(`[j8q5z] domain Node builtin population across ${String(scan.files.length)} files: ${summary}`);
    expect([...byModule.keys()].every((m) => ALLOWED_DOMAIN_NODE_BUILTINS.has(m))).toBe(true);

    // Prove the allowlist is closed: adding node:http, bare async_hooks, node:perf_hooks, or node:timers/promises fails the census.
    const root = mkdtempSync(path.join(tmpdir(), "j8q5z-closed-allowlist-"));
    try {
      const domain = path.join(root, "src/domain");
      mkdirSync(domain, { recursive: true });
      writeFileSync(path.join(domain, "probe-http.ts"), 'import http from "node:http";\nexport const x = http;\n');
      writeFileSync(path.join(domain, "probe-async.ts"), 'import { AsyncLocalStorage } from "async_hooks";\nexport const y = AsyncLocalStorage;\n');
      writeFileSync(path.join(domain, "probe-perf.ts"), 'import { performance } from "node:perf_hooks";\nexport const z = performance;\n');
      writeFileSync(path.join(domain, "probe-timers.ts"), 'import { setImmediate } from "node:timers/promises";\nexport const w = setImmediate;\n');
      const probed = scanDomain(root);
      expect(probed.violations.map(violationKey)).toEqual([
        "src/domain/probe-async.ts node:async_hooks value",
        "src/domain/probe-http.ts node:http value",
        "src/domain/probe-perf.ts node:perf_hooks value",
        "src/domain/probe-timers.ts node:timers/promises value",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("collapses statements of one target and kind in one file into one violation, keeping value and type apart", () => {
    const { violations } = violationsInSource("src/domain/a.ts", [
      `import { a } from "../adapters/tmux.js";`,
      `import { b } from "../adapters/tmux.js";`,
      `import type { C } from "../adapters/tmux.js";`,
    ].join("\n"));
    expect(violations.map((v) => `${violationKey(v)} @${v.lines.join(",")}`)).toEqual([
      "src/domain/a.ts src/adapters/tmux.js value @1,2",
      "src/domain/a.ts src/adapters/tmux.js type @3",
    ]);
  });
});

describe("the comparison and its messages", () => {
  const v = (file: string, target: string, kind: "value" | "type"): Violation => ({ file, target, kind, rule: target.startsWith("src/adapters/") ? "domain-imports-adapter" : "domain-imports-infrastructure", lines: [7], forms: ["import"] });
  const e = (file: string, target: string, kind: "value" | "type", origin: "upstream" | "fork", lineNo: number): BaselineEntry => ({ file, target, kind, origin, lineNo });

  it("a new violation fails, naming the file, the import and the rule, and says how to fix it", () => {
    const c = compareToBaseline([v("src/domain/a.ts", "node:child_process", "value")], []);
    const message = describeComparison(c);
    expect(c.added).toHaveLength(1);
    expect(message).toContain("packages/daemon/src/domain/a.ts:7 imports node:child_process (value; import)");
    expect(message).toContain("the domain imports an infrastructure module");
    expect(message).toContain("declare what the domain needs as a port");
    expect(message).toContain("implement it in\n  src/adapters");
    expect(message).toContain(SYNC_COMMAND);
    expect(message).toContain(RULE_DOC);
  });

  it("a type-only violation is a violation of its own: a recorded type line does not cover a new value import", () => {
    const c = compareToBaseline([v("src/domain/a.ts", "src/adapters/tmux.js", "value")], [e("src/domain/a.ts", "src/adapters/tmux.js", "type", "upstream", 5)]);
    expect(c.added.map(violationKey)).toEqual(["src/domain/a.ts src/adapters/tmux.js value"]);
    expect(c.stale.map(violationKey)).toEqual(["src/domain/a.ts src/adapters/tmux.js type"]);
  });

  it("a stale line fails and says to delete it, naming its line; an upstream one says upstream removed it", () => {
    const c = compareToBaseline([], [e("src/domain/a.ts", "node:os", "value", "fork", 9), e("src/domain/b.ts", "node:os", "value", "upstream", 10)]);
    const message = describeComparison(c);
    expect(message).toContain("2 STALE baseline line(s)");
    expect(message).toContain("delete the line");
    expect(message).toContain("line 9: src/domain/a.ts node:os value fork\n");
    expect(message).toContain("line 10: src/domain/b.ts node:os value upstream (upstream removed it)");
  });

  it("a value line whose import became type-only must be tightened, not left", () => {
    const c = compareToBaseline([v("src/domain/a.ts", "src/adapters/tmux.js", "type")], [e("src/domain/a.ts", "src/adapters/tmux.js", "value", "upstream", 5)]);
    expect(c.tightened).toHaveLength(1);
    expect(c.added).toHaveLength(1);
    expect(describeComparison(c)).toContain('change "value" to "type"');
  });

  it("a value line whose import became type-only, in a file whose type line is recorded already, is stale (no duplicate line)", () => {
    const c = compareToBaseline([v("src/domain/a.ts", "src/adapters/tmux.js", "type")], [
      e("src/domain/a.ts", "src/adapters/tmux.js", "type", "upstream", 5),
      e("src/domain/a.ts", "src/adapters/tmux.js", "value", "upstream", 6),
    ]);
    expect(c.tightened).toEqual([]);
    expect(c.added).toEqual([]);
    expect(c.stale.map((x) => x.lineNo)).toEqual([6]);
  });

  it("the baseline format round-trips, and a malformed, duplicate or unsorted line is refused with its line number", () => {
    const entries = [e("src/domain/b.ts", "node:os", "value", "fork", 0), e("src/domain/a.ts", "node:fs", "type", "upstream", 0)];
    const parsed = parseBaseline(formatBaseline(entries));
    expect(parsed.map((p) => `${violationKey(p)} ${p.origin}`)).toEqual(["src/domain/a.ts node:fs type upstream", "src/domain/b.ts node:os value fork"]);
    expect(() => parseBaseline("src/domain/a.ts node:fs maybe fork\n")).toThrow(/:1: malformed line/);
    expect(() => parseBaseline("src/domain/b.ts node:os value fork\nsrc/domain/a.ts node:os value fork\n")).toThrow(/:2: out of order or duplicate/);
    expect(() => parseBaseline("src/domain/a.ts node:os value fork\nsrc/domain/a.ts node:os value upstream\n")).toThrow(/:2: out of order or duplicate/);
  });
});

describe("attribution of a new violation to upstream or the fork (sync, when porting upstream code)", () => {
  const added = [
    { file: "src/domain/up.ts", target: "src/adapters/tmux.js", kind: "value" as const, rule: "domain-imports-adapter" as const, lines: [1], forms: ["import" as const] },
    { file: "src/domain/forkonly.ts", target: "node:os", kind: "value" as const, rule: "domain-imports-infrastructure" as const, lines: [1], forms: ["import" as const] },
    { file: "src/domain/stronger.ts", target: "src/adapters/tmux.js", kind: "value" as const, rule: "domain-imports-adapter" as const, lines: [1], forms: ["import" as const] },
    { file: "src/domain/gone-upstream.ts", target: "node:child_process", kind: "value" as const, rule: "domain-imports-infrastructure" as const, lines: [1], forms: ["import" as const] },
  ];
  const upstreamRef: Record<string, string> = {
    "src/domain/up.ts": `import { x } from "../adapters/tmux.js";`,
    "src/domain/stronger.ts": `import type { X } from "../adapters/tmux.js";`,
    "src/domain/gone-upstream.ts": `export const clean = 1;`,
  };
  const mergeBase: Record<string, string> = { "src/domain/gone-upstream.ts": `import { execFileSync } from "node:child_process";` };
  const copiesFrom = (tree: Record<string, string>) => (f: string) => (tree[f] === undefined ? [] : [{ path: f, text: tree[f] }]);

  it("upstream owns it when an upstream copy of the file has the same target at the same or a stronger kind; otherwise the fork does", () => {
    const { upstream, fork } = attributeToUpstream(added, copiesFrom(upstreamRef), copiesFrom(mergeBase));
    expect(upstream.map((x) => x.file)).toEqual(["src/domain/up.ts", "src/domain/gone-upstream.ts"]);
    // fork-only path; and a value import where upstream has only a type import (the fork strengthened it).
    expect(fork.map((x) => x.file)).toEqual(["src/domain/forkonly.ts", "src/domain/stronger.ts"]);
  });

  it("an upstream copy at another path (a rename) resolves its relative imports from its own path", () => {
    const renamed = { file: "src/domain/moved/session.ts", target: "src/adapters/shell-quote.js", kind: "value" as const, rule: "domain-imports-adapter" as const, lines: [1], forms: ["import" as const] };
    const atOldPath = () => [{ path: "src/domain/claims.ts", text: `import { shellQuote } from "../adapters/shell-quote.js";` }];
    expect(attributeToUpstream([renamed], atOldPath).upstream).toHaveLength(1);
    // Read as if it were at the fork's path, "../adapters" would be src/domain/adapters, and the line would be the fork's.
    const atForkPath = () => [{ path: renamed.file, text: `import { shellQuote } from "../adapters/shell-quote.js";` }];
    expect(attributeToUpstream([renamed], atForkPath).fork).toHaveLength(1);
  });

  it("without the merge base, a violation upstream has since removed would be charged to the fork", () => {
    const { fork } = attributeToUpstream(added, copiesFrom(upstreamRef));
    expect(fork.map((x) => x.file)).toContain("src/domain/gone-upstream.ts");
  });
});

describe("sync's plan, with fake upstream copies (review F5)", () => {
  const v = (file: string, target: string, kind: "value" | "type"): Violation => ({ file, target, kind, rule: target.startsWith("src/adapters/") ? "domain-imports-adapter" : "domain-imports-infrastructure", lines: [1], forms: ["import"] });
  const e = (file: string, target: string, kind: "value" | "type", origin: "upstream" | "fork", lineNo: number): BaselineEntry => ({ file, target, kind, origin, lineNo });
  const upstreamTree: Record<string, string> = { "src/domain/ported.ts": `import { x } from "../adapters/tmux.js";` };
  const copies = (f: string) => (upstreamTree[f] === undefined ? [] : [{ path: f, text: upstreamTree[f] }]);
  const line = (x: { file: string; target: string; kind: string; origin: string }) => `${x.file} ${x.target} ${x.kind} ${x.origin}`;

  it("prunes a stale line, tightens a value line now type-only, adds a ported upstream violation, and refuses the fork's own", () => {
    const plan = planSync(
      [v("src/domain/b.ts", "node:os", "type"), v("src/domain/ported.ts", "src/adapters/tmux.js", "value"), v("src/domain/mine.ts", "node:fs", "value")],
      [e("src/domain/a.ts", "node:fs", "value", "fork", 5), e("src/domain/b.ts", "node:os", "value", "upstream", 6)],
      copies,
    );
    expect(plan.pruned.map(line)).toEqual(["src/domain/a.ts node:fs value fork"]);
    expect(plan.tightened.map(line)).toEqual(["src/domain/b.ts node:os value upstream"]);
    expect(plan.added.map(violationKey)).toEqual(["src/domain/ported.ts src/adapters/tmux.js value"]);
    expect(plan.refused.map(violationKey)).toEqual(["src/domain/mine.ts node:fs value"]);
    expect(plan.entries.map(line).sort()).toEqual(["src/domain/b.ts node:os type upstream", "src/domain/ported.ts src/adapters/tmux.js value upstream"]);
  });

  it("is a no-op when the baseline matches the tree", () => {
    const plan = planSync([v("src/domain/a.ts", "node:os", "value")], [e("src/domain/a.ts", "node:os", "value", "fork", 5)], copies);
    expect([plan.pruned, plan.tightened, plan.added, plan.refused].map((x) => x.length)).toEqual([0, 0, 0, 0]);
    expect(plan.entries.map(line)).toEqual(["src/domain/a.ts node:os value fork"]);
  });

  it("re-adds a deleted upstream line byte-identical, and never a fork one (the review rule for an added baseline line)", () => {
    const kept = e("src/domain/z.ts", "node:os", "value", "fork", 9);
    const tree = [v("src/domain/ported.ts", "src/adapters/tmux.js", "value"), v("src/domain/z.ts", "node:os", "value")];
    const withLine = formatBaseline([e("src/domain/ported.ts", "src/adapters/tmux.js", "value", "upstream", 0), kept]);
    expect(formatBaseline(planSync(tree, [kept], copies).entries)).toBe(withLine);
    const forkLineDeleted = planSync(tree, [e("src/domain/ported.ts", "src/adapters/tmux.js", "value", "upstream", 0)], copies);
    expect(forkLineDeleted.refused.map(violationKey)).toEqual(["src/domain/z.ts node:os value"]);
  });
});

/** The baseline records adapter and db targets as paths under packages/daemon; classifyEdge reads a specifier. */
function relativeFrom(file: string, target: string): string {
  const up = file.split("/").length - 2;
  return `${"../".repeat(up)}${target.slice("src/".length)}`;
}

// workspaces-o9o.183: HTTP from the domain has no import to show it, so the import scan let a global fetch call pass. The scan now
// records each domain file that reaches the global fetch as a value under the pseudo-target global:fetch, in the same baseline.
describe("the global fetch: HTTP from the domain is a violation like an infrastructure import", () => {
  const fetchLines = (source: string) => scanGlobalFetch("src/domain/x.ts", source);

  it("the domain holds no global fetch (o9o.161 and o9o.183 moved the last ones), and the scan finds one added to a real domain file", () => {
    expect(scan.violations.filter((x) => x.target === GLOBAL_FETCH).map(violationKey)).toEqual([]);
    expect(baseline.filter((e) => e.target === GLOBAL_FETCH).map(violationKey)).toEqual([]);
    // Positive control on the real rows: the Slack client, as it is in the tree, plus one global call.
    const file = "src/domain/gateway/slack/slack-api.ts";
    const source = readFileSync(path.join(DAEMON_ROOT, file), "utf8");
    expect(violationsInSource(file, source).violations.filter((x) => x.target === GLOBAL_FETCH)).toEqual([]);
    const planted = violationsInSource(file, `${source}\nexport const planted = () => fetch("https://slack.com/api/auth.test");\n`).violations;
    expect(planted.filter((x) => x.target === GLOBAL_FETCH).map((x) => `${violationKey(x)} ${x.rule}`)).toEqual([`${file} global:fetch value domain-uses-global-fetch`]);
  });

  it("counts a call, passing or storing the global, a shorthand property, and globalThis/global/self/window access", () => {
    expect(fetchLines(`export async function f(u: string) { return fetch(u); }`)).toEqual([1]);
    expect(fetchLines(`const opts: { fetchImpl?: typeof fetch } = {};\nconst f = opts.fetchImpl ?? fetch;`)).toEqual([2]);
    expect(fetchLines(`export const deps = { fetch };`)).toEqual([1]);
    expect(fetchLines(`const a = globalThis.fetch;\nconst b = global.fetch;\nconst c = self.fetch;\nconst d = window.fetch;\nconst e = globalThis["fetch"];`)).toEqual([1, 2, 3, 4, 5]);
    expect(fetchLines(`export class C { private readonly http = fetch; }`)).toEqual([1]);
    expect(fetchLines(`export const f = (u: string) => fetch(u, { method: "GET" }).then((r) => r.ok);`)).toEqual([1]);
  });

  it("does not count a type position, a property named fetch, a string, a comment, or a fetch bound in scope", () => {
    expect(fetchLines([
      `export type Http = typeof fetch;`,
      `export interface Deps { fetch: (u: string) => Promise<Response>; fetchImpl?: typeof fetch }`,
      `export async function g(deps: Deps) { return deps.fetch("u"); }`,
      `export const o = { fetch: (u: string) => u };`,
      `export class K { fetch(u: string) { return u; } }`,
      `// fetch("http://example.invalid") in a comment`,
      `export const s = "fetch(url)";`,
      `export const t = \`\${"fetch"}\`;`,
    ].join("\n"))).toEqual([]);
    expect(fetchLines(`export function h(fetch: (u: string) => Promise<unknown>) { return fetch("u"); }`)).toEqual([]);
    expect(fetchLines(`export function h2({ fetch }: { fetch: (u: string) => Promise<unknown> }) { return fetch("u"); }`)).toEqual([]);
    expect(fetchLines(`const fetch = (u: string) => u;\nexport const r = fetch("u");`)).toEqual([]);
    expect(fetchLines(`import { fetch } from "./http.js";\nexport const r = fetch("u");`)).toEqual([]);
    expect(fetchLines(`function fetch(u: string) { return u; }\nexport const r = fetch("u");`)).toEqual([]);
    expect(fetchLines(`export function m() { const globalThis = { fetch: (u: string) => u }; return globalThis.fetch("u"); }`)).toEqual([]);
  });

  it("a binding in one scope does not hide the global in a sibling scope", () => {
    expect(fetchLines([
      `export function a(fetch: (u: string) => unknown) { return fetch("u"); }`,
      `export function b() { return fetch("u"); }`,
    ].join("\n"))).toEqual([2]);
  });

  it("is one value violation per file, with every line, and a new one fails naming the fetch and how to fix it", () => {
    const { violations } = violationsInSource("src/domain/a.ts", `export const x = fetch;\nexport const y = () => fetch("u");`);
    expect(violations.map((v) => `${violationKey(v)} @${v.lines.join(",")}`)).toEqual(["src/domain/a.ts global:fetch value @1,2"]);
    const message = describeComparison(compareToBaseline(violations, []));
    expect(message).toContain("packages/daemon/src/domain/a.ts:1,2 uses the global fetch - the domain does HTTP through the global fetch");
    expect(message).toContain("declare what the domain needs as a port");
    // Recorded, it passes; gone, its line is stale (the baseline only shrinks).
    const recorded = [{ file: "src/domain/a.ts", target: GLOBAL_FETCH, kind: "value" as const, origin: "fork" as const, lineNo: 9 }];
    expect(describeComparison(compareToBaseline(violations, recorded))).toBe("");
    expect(compareToBaseline([], recorded).stale.map(violationKey)).toEqual(["src/domain/a.ts global:fetch value"]);
  });

  it("the read-through's domain half imports no HTTP framework (o9o.183: the hono middleware moved to src/middleware)", () => {
    const source = readFileSync(path.join(DAEMON_ROOT, "src/domain/hosts/read-through.ts"), "utf8");
    const specifiers = scanImports("src/domain/hosts/read-through.ts", source).edges.map((e) => e.specifier);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((s) => s === "hono" || s.startsWith("hono/"))).toEqual([]);
  });

  it("workspaces-ktio: forbids hono (X5) and Response/Request construction including globalThis (X1), alias (X2), and element access (X3)", () => {
    expect(violationsInSource("src/domain/x5.ts", 'import { Hono } from "hono";').violations.map(violationKey)).toEqual(["src/domain/x5.ts hono value"]);
    expect(violationsInSource("src/domain/x1.ts", "export const r = globalThis.Response.json({});").violations.map(violationKey)).toEqual(["src/domain/x1.ts global:Response value"]);
    expect(violationsInSource("src/domain/x2.ts", "const R = Response; export const r = R.json({});").violations.map(violationKey)).toEqual(["src/domain/x2.ts global:Response value"]);
    expect(violationsInSource("src/domain/x3.ts", 'export const r = globalThis["Response"]["json"]({});').violations.map(violationKey)).toEqual(["src/domain/x3.ts global:Response value"]);
    expect(violationsInSource("src/domain/x3q.ts", 'export const q = new (globalThis["Request"])("https://example.test");').violations.map(violationKey)).toEqual(["src/domain/x3q.ts global:Request value"]);
  });
});

// workspaces-3bz: in the fork's clones `origin` is the fork, so the old default (`--upstream origin/main`) compared the fork with
// itself. The ref is decided by chooseUpstreamRef before anything is scanned or written; the CLI runs are in
// fork-hexagonal-upstream-ref.test.ts.
describe("workspaces-3bz: which ref sync and init take as upstream", () => {
  const FORK_HTTPS = "https://github.com/jimallen/openrig.git";
  const OTHER = "https://github.com/example-org/openrig.git";

  it("the fork base is the commit the bead names", () => {
    expect(FORK_BASE).toBe("f8f3aff68");
  });

  it.each([
    [FORK_HTTPS, true], ["https://github.com/jimallen/openrig", true], ["https://github.com/jimallen/openrig/", true],
    ["git@github.com:jimallen/openrig.git", true], ["ssh://git@github.com/jimallen/openrig.git", true], ["https://github.com/JimAllen/OpenRig.git", true],
    [OTHER, false], ["https://github.com/jimallen/openrig-extra.git", false], ["https://github.com/notjimallen/openrig.git", false],
    ["https://github.com/jimallen/openrig.git.bak", false],
  ] as const)("isForkUrl(%s) is %s", (url, fork) => {
    expect(isForkUrl(url)).toBe(fork);
  });

  it("no --upstream and origin is the fork: refused, naming the fork base and that nothing is fetched", () => {
    const out = chooseUpstreamRef(undefined, { origin: FORK_HTTPS });
    expect(out.ok).toBe(false);
    const message = (out as { message: string }).message;
    expect(message).toContain("origin is the fork");
    expect(message).toContain(`--upstream ${FORK_BASE}`);
    expect(message).toContain("fetches nothing");
  });

  it("no --upstream and no origin: refused", () => {
    const none = chooseUpstreamRef(undefined, {});
    expect(none.ok).toBe(false);
    expect(none.ok ? "" : none.message).toContain("no origin");
    expect(chooseUpstreamRef(undefined, { mirror: OTHER })).toMatchObject({ ok: false });
  });

  it.each(["origin/main", "refs/remotes/origin/main", "origin/release-7"])("an explicit %s on the fork's remote is refused", (ref) => {
    const chosen = chooseUpstreamRef(ref, { origin: FORK_HTTPS });
    expect(chosen.ok).toBe(false);
    expect(chosen.ok ? "" : chosen.message).toContain(`refusing --upstream ${ref}`);
  });

  it("the fork's remote under another name is refused too", () => {
    expect(chooseUpstreamRef("mine/main", { origin: OTHER, mine: "git@github.com:jimallen/openrig.git" })).toMatchObject({ ok: false });
  });

  it.each([FORK_BASE, "upstream-base", "v1.2.3"])("an explicit local ref %s is taken as given in a fork clone", (ref) => {
    expect(chooseUpstreamRef(ref, { origin: FORK_HTTPS })).toEqual({ ok: true, ref });
  });

  it("a ref on a remote that is not the fork is taken as given", () => {
    expect(chooseUpstreamRef("other/main", { origin: FORK_HTTPS, other: OTHER })).toEqual({ ok: true, ref: "other/main" });
  });

  it("control: a clone whose origin is not the fork keeps origin/main as the default", () => {
    expect(chooseUpstreamRef(undefined, { origin: OTHER })).toEqual({ ok: true, ref: "origin/main" });
    expect(chooseUpstreamRef("origin/main", { origin: OTHER })).toEqual({ ok: true, ref: "origin/main" });
  });
});

// workspaces-pocg.32.6 (U6): one hop past the domain. A domain value-import of a top-level src module or of src/lib reaches
// whatever that module imports; when it imports an infrastructure module, the domain does too. Threat line: one hop, value
// imports only; deeper paths, createRequire and new Function are out of scope (local/architecture/hexagonal-boundary.md).
describe("one hop: the domain may not reach an infrastructure module through a top-level module or src/lib", () => {
  const plant = (files: Record<string, string>): string => {
    const root = mkdtempSync(path.join(tmpdir(), "one-hop-boundary-"));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    }
    return root;
  };
  const reached = (files: Record<string, string>): string[] => {
    const root = plant(files);
    try {
      return scanDomain(root).violations.filter((v) => v.rule === "domain-reaches-infrastructure").map(violationKey);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("a domain file reaching node:fs through a top-level module is a violation", () => {
    expect(reached({
      "src/compat.ts": 'import { readFileSync } from "node:fs";\nexport const read = (p: string) => readFileSync(p, "utf8");\n',
      "src/domain/probe.ts": 'import { read } from "../compat.js";\nexport const x = read;\n',
    })).toEqual(["src/domain/probe.ts src/compat.js value"]);
  });

  it("the same through src/lib, from a nested domain folder, and through a re-export or a dynamic import in the module", () => {
    expect(reached({
      "src/lib/spawn.ts": 'export { spawn } from "node:child_process";\n',
      "src/lib/later.ts": 'export const os = () => import("os");\n',
      "src/domain/deep/probe.ts": 'import { spawn } from "../../lib/spawn.js";\nimport { os } from "../../lib/later.js";\nexport const x = [spawn, os];\n',
    })).toEqual(["src/domain/deep/probe.ts src/lib/later.js value", "src/domain/deep/probe.ts src/lib/spawn.js value"]);
  });

  it("the message names the module reached and how to fix it", () => {
    const root = plant({
      "src/compat.ts": 'import * as fs from "node:fs";\nimport os from "node:os";\nexport const a = [fs, os];\n',
      "src/domain/probe.ts": '\nimport { a } from "../compat.js";\nexport const x = a;\n',
    });
    try {
      const text = describeComparison(compareToBaseline(scanDomain(root).violations, []));
      expect(text).toContain("packages/daemon/src/domain/probe.ts:2 imports src/compat.js, which imports node:fs, node:os");
      expect(text).toContain("the domain reaches an infrastructure module through a top-level module or src/lib");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("not a violation: a type-only import of the module, a module free of infrastructure, a module whose infrastructure import is type-only, and a folder outside the threat line", () => {
    expect(reached({
      "src/compat.ts": 'import { readFileSync } from "node:fs";\nexport type Reader = typeof readFileSync;\n',
      "src/pure.ts": 'import path from "node:path";\nexport const j = path.join;\n',
      "src/typed.ts": 'import type { Stats } from "node:fs";\nexport const isStats = (s: Stats) => s.isFile();\n',
      "src/terminal/io.ts": 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n',
      "src/domain/probe.ts": [
        'import type { Reader } from "../compat.js";',
        'import { j } from "../pure.js";',
        'import { isStats } from "../typed.js";',
        'import { r } from "../terminal/io.js";',
        "export const x: [Reader | null, unknown, unknown, unknown] = [null, j, isStats, r];",
      ].join("\n"),
    })).toEqual([]);
  });

  it("fails closed: a top-level or src/lib import that resolves to no compiled file is a violation (it cannot be shown free of I/O)", () => {
    expect(reached({ "src/domain/probe.ts": 'import { gone } from "../missing.js";\nexport const x = gone;\n' }))
      .toEqual(["src/domain/probe.ts src/missing.js value"]);
  });

  it("positive control: the real tree reaches the top-level modules it is known to import, and none reaches infrastructure", () => {
    expect(scan.violations.filter((v) => v.rule === "domain-reaches-infrastructure").map(violationKey)).toEqual([]);
    for (const known of ["src/build-info.ts", "src/lib/pane-envelope.ts", "src/shared-docs-root.ts", "src/transport-budget.ts"]) expect(scan.perimeter, known).toContain(known);
  });
});
