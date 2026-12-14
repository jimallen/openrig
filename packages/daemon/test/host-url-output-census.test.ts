import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const allowedRawUrlUses: Map<string, number> = new Map([
  ["packages/daemon/src/domain/hosts/host-url-display.ts", 1],
  ["packages/daemon/src/host-url-transport-surface.ts", 1],
  ["packages/daemon/src/domain/hosts/hosts-registry-writer.ts", 3],
  ["packages/daemon/src/adapters/remote-daemon-http.ts", 3],
  ["packages/cli/src/host-registry.ts", 3],
  ["packages/cli/src/host-registry-transport.ts", 3],
]);
const rawBoundaryFiles = new Set([
  "packages/cli/src/host-registry-transport.ts",
  "packages/cli/src/host-registry.ts",
  "packages/daemon/src/domain/hosts/hosts-registry-writer.ts",
]);
const allowedHostsYaml = new Map([
  ["packages/cli/src/host-registry.ts", 1],
  ["packages/cli/src/lib/file-transfer.ts", 1],
]);

function boundaryViolations(path: string, source: string): string[] {
  const lines = source.split(/\r?\n/);
  const failures: string[] = [];
  const rawCount = lines.filter((line) => /\btransportHostUrl\b|host-url-transport/.test(line)).length;
  if (rawCount !== (allowedRawUrlUses.get(path) ?? 0)) failures.push(`${path}: raw URL accessor site changed (${String(rawCount)})`);
  if (rawBoundaryFiles.has(path)) {
    // These small modules may send raw URLs only to the client/get call or YAML writer.
    // No output side effect is allowed even if an accessor call is merely moved to a local.
    if (/\b(?:console\.|logger\.|log\(|print\(|process\.stdout|process\.stderr|emit\()/.test(source)) {
      failures.push(`${path}: raw boundary contains an output call`);
    }
    const rawLines = lines.filter((line) => /\btransportHostUrl\b/.test(line) && !line.startsWith("import "));
    const permitted = path.endsWith("host-registry-transport.ts")
      ? rawLines.every((line) => /^\s*return (?:remoteDaemonClient\(factory, transportHostUrl\(host\), originSelfHostId\)|get\(`\$\{transportHostUrl\(host\)\}\$\{path\}`\));$/.test(line))
      : rawLines.every((line) => line.includes(".map((host) => host.transport === \"http\" ? { ...host, url: transportHostUrl(host) } : host)"));
    if (!permitted) failures.push(`${path}: raw URL escaped transport or YAML serialization`);
  }
  if (path.startsWith("packages/cli/src/") || path.startsWith("packages/tui/src/") || path.startsWith("packages/ui/src/")) {
    const count = lines.filter((line) => /\bgetDefaultOpenRigPath\(["']hosts\.yaml["']\)|\b(?:readFileSync|readFile|createReadStream)\([^\n;]*["']hosts\.yaml["']/.test(line)).length;
    if (count !== (allowedHostsYaml.get(path) ?? 0)) failures.push(`${path}: hosts.yaml access changed (${String(count)})`);
    if (path.endsWith("file-transfer.ts") && count > 0 && !source.includes('path.resolve(getDefaultOpenRigPath("hosts.yaml"))')) {
      failures.push(`${path}: hosts.yaml denial changed`);
    }
  }
  return failures;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("host URL output boundary census", () => {
  it("keeps the raw URL accessor in the registry writer and transport adapters", () => {
    const files = ["packages/daemon/src", "packages/cli/src", "packages/tui/src", "packages/ui/src"]
      .flatMap((dir) => sourceFiles(join(repo, dir)));
    const rawUses = new Map(files.map((file): [string, number] => [
      relative(repo, file).replaceAll("\\", "/"),
      readFileSync(file, "utf8").split(/\r?\n/).filter((line) => /\btransportHostUrl\b|host-url-transport/.test(line)).length,
    ]).filter(([, count]) => count > 0));
    const byPath = (a: [string, number], b: [string, number]) => a[0].localeCompare(b[0]);
    console.info(`host URL census: ${String(files.length)} source files; raw URL sites: ${JSON.stringify([...rawUses].sort(byPath))}; hosts.yaml readers/denials: ${JSON.stringify([...allowedHostsYaml].sort(byPath))}`);
    expect([...rawUses].sort(byPath)).toEqual([...allowedRawUrlUses].sort(byPath));
    const violations = files.flatMap((file) => boundaryViolations(relative(repo, file).replaceAll("\\", "/"), readFileSync(file, "utf8")));
    expect(violations).toEqual([]);
    // A new import or an additional use inside an allowed file fails the census.
    expect(readFileSync(join(repo, "packages/daemon/src/host-url-display-surface.ts"), "utf8"))
      .not.toContain("transportHostUrl");

    // In the HTTP adapter the local raw URL may reach fetch only, never a result, log, or event.
    const adapter = readFileSync(join(repo, "packages/daemon/src/adapters/remote-daemon-http.ts"), "utf8");
    const rawVariableUses = adapter.split(/\r?\n/).map((line) => line.trim())
      .filter((line) => /\burl\b/.test(line) && !line.includes("host.url") && !line.startsWith("import "))
      .map((line) => line.includes("transportHostUrl(host)") ? "request URL construction" : line.includes("fetchImpl(url,") ? "fetch request" : line);
    expect(rawVariableUses).toEqual([
      "request URL construction", "fetch request", "request URL construction", "fetch request",
    ]);
  });

  it("rejects output inside raw boundary modules and new direct registry reads", () => {
    expect(boundaryViolations("packages/cli/src/commands/ps.ts", 'import { transportHostUrl } from "@openrig/daemon/host-url-transport";'))
      .toContain("packages/cli/src/commands/ps.ts: raw URL accessor site changed (1)");
    const cliTransportPath = "packages/cli/src/host-registry-transport.ts";
    const cliTransport = readFileSync(join(repo, cliTransportPath), "utf8");
    expect(boundaryViolations(cliTransportPath, `${cliTransport}\nconsole.log(raw);`))
      .toContain(`${cliTransportPath}: raw boundary contains an output call`);
    const writerPath = "packages/daemon/src/domain/hosts/hosts-registry-writer.ts";
    const writer = readFileSync(join(repo, writerPath), "utf8");
    expect(boundaryViolations(writerPath, `${writer}\nconsole.log(raw);`))
      .toContain(`${writerPath}: raw boundary contains an output call`);
    expect(boundaryViolations("packages/cli/src/commands/ps.ts", 'readFileSync("hosts.yaml")'))
      .toContain("packages/cli/src/commands/ps.ts: hosts.yaml access changed (1)");
  });
});
