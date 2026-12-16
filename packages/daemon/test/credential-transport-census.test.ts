import { readFile } from "node:fs/promises";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("ships the hook transport generated from the same source as the daemon transport", () => {
  const root = resolve(import.meta.dirname, "../../..");
  expect(() => execFileSync(process.execPath, ["scripts/generate-credential-transport.mjs", "--check"], { cwd: root })).not.toThrow();
});

it("ships lexical declarations in the generated hook transport", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const output = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
  const text = await readFile(resolve(root, output), "utf8");
  expect(text).not.toMatch(/^\s*var\s/m);
});

it("runs the generated transport's deferred error and reason paths", () => {
  const root = resolve(import.meta.dirname, "../../..");
  const source = `
    import assert from "node:assert/strict";
    import { checkedLsofOutput, dominantReason, PeerUidUnverifiedError } from "./packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
    assert.throws(() => checkedLsofOutput({ status: 1, stderr: "", stdout: "" }), /inspection-nonzero/);
    assert.equal(dominantReason({ "ambiguous-socket": 2 }, "inspection-timeout"), "ambiguous-socket");
    const error = new PeerUidUnverifiedError("http://localhost", false, "inspection-unavailable");
    assert.equal(error.code, "ERR_CREDENTIAL_OWNER_UNVERIFIED");
  `;
  expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", source], { cwd: root })).not.toThrow();
});

it("declares the hook transport from the canonical daemon surface", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const declaration = resolve(root, "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.d.mts");
  expect(await readFile(declaration, "utf8")).toBe('export * from "../../../../../src/credential-transport-surface.js";\n');
});

function consumerDiagnostics(consumers: string[], canonicalOverride?: string): number[][] {
  const root = resolve(import.meta.dirname, "../../..");
  const hookDirectory = resolve(root, "packages/daemon/assets/plugins/openrig-core/hooks/scripts");
  const consumerPaths = consumers.map((_, index) => resolve(hookDirectory, `credential-consumer-probe-${String(index)}.mts`));
  const canonicalPath = resolve(root, "packages/daemon/src/credential-transport-surface.ts");
  const options: ts.CompilerOptions = {
    allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true,
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022, types: ["node"],
  };
  const host = ts.createCompilerHost(options);
  const readSource = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language, onError, fresh) => {
    const index = consumerPaths.indexOf(name);
    const consumer = consumers[index];
    if (consumer !== undefined) return ts.createSourceFile(name, consumer, language);
    if (name === canonicalPath && canonicalOverride !== undefined) return ts.createSourceFile(name, canonicalOverride, language);
    return readSource(name, language, onError, fresh);
  };
  const program = ts.createProgram(consumerPaths, options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  return consumerPaths.map((path) => diagnostics.filter((d) => d.file?.fileName === path).map((d) => d.code));
}

it("type-checks valid hook consumers and rejects invalid arguments", () => {
  const prefix = 'import { safeCredentialFetch } from "./credential-transport.mjs";\n';
  const diagnostics = consumerDiagnostics([`${prefix}safeCredentialFetch();\n`, `${prefix}safeCredentialFetch(123);\n`]);
  expect(diagnostics[0]).toEqual([]);
  expect(diagnostics[1]).toContain(2345);
}, 60_000);

it("derives hook consumer types from changes to the canonical surface", () => {
  const prefix = 'import { safeCredentialFetch } from "./credential-transport.mjs";\n';
  const changedSource = "export function safeCredentialFetch(value: number): void {}\n";
  const diagnostics = consumerDiagnostics([`${prefix}safeCredentialFetch(123);\n`, `${prefix}safeCredentialFetch();\n`], changedSource);
  expect(diagnostics[0]).toEqual([]);
  expect(diagnostics[1]).toContain(2554);
});

function withTransportFixture(run: (temp: string, asset: string, declaration: string) => void): void {
  const root = resolve(import.meta.dirname, "../../..");
  const temp = mkdtempSync(resolve(tmpdir(), "openrig-credential-census-"));
  const asset = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/credential-transport.mjs";
  const declaration = asset.replace(/\.mjs$/, ".d.mts");
  try {
    const source = resolve(temp, "packages/daemon/src");
    mkdirSync(dirname(source), { recursive: true });
    cpSync(resolve(root, "packages/daemon/src"), source, { recursive: true });
    mkdirSync(dirname(resolve(temp, asset)), { recursive: true });
    copyFileSync(resolve(root, asset), resolve(temp, asset));
    run(temp, asset, declaration);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function checkTransportFixture(temp: string): ReturnType<typeof spawnSync> {
  const root = resolve(import.meta.dirname, "../../..");
  return spawnSync(process.execPath, [resolve(root, "scripts/generate-credential-transport.mjs"), "--check"], { cwd: temp, encoding: "utf8" });
}

it("refuses a stale generated declaration even when the JavaScript bundle is current", () => {
  withTransportFixture((temp, _asset, declaration) => {
    writeFileSync(resolve(temp, declaration), "export {};\n");
    const result = checkTransportFixture(temp);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(declaration);
  });
});

it("refuses a missing generated declaration", () => {
  withTransportFixture((temp, _asset, declaration) => {
    const result = checkTransportFixture(temp);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(declaration);
  });
});

it("refuses a stale generated JavaScript bundle even when the declaration is current", () => {
  withTransportFixture((temp, asset, declaration) => {
    writeFileSync(resolve(temp, asset), "// stale\n");
    const root = resolve(import.meta.dirname, "../../..");
    copyFileSync(resolve(root, declaration), resolve(temp, declaration));
    const result = checkTransportFixture(temp);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(asset);
  });
});
