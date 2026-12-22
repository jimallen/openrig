// workspaces-ix8 (verify-sec2, F4): every live route that tells someone to install @openrig/cli says what the docs say. Under a login
// umask that lets the group write (002), a bare `npm install -g @openrig/cli` leaves the package group-writable and a launch then
// refuses the specs it ships, so each route runs the install under umask 022: `(umask 022 && npm install -g @openrig/cli)`, with this
// repository's scripts/install.sh as the fallback. This holds the whole tracked tree, so a route added later is caught too.
// Not routes, by position: release notes and the CHANGELOG (history), test files (fixtures), comment lines (a description of npm's
// behaviour), and scripts/install.sh itself (its install step runs inside its own umask 022, pinned by install.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const INSTALL = /npm\s+(?:install|i)\s+(?:-g|--global)\s+@openrig\/cli\b/g;
const UMASKED = "umask 022 && ";

/** @param {string} f */
const isHistory = (f) => f === "CHANGELOG.md" || f.startsWith("docs/releases/");
/** @param {string} f */
const isTest = (f) => /\.test\.[cm]?[jt]sx?$/.test(f) || /(^|\/)test\//.test(f);
/** @param {string} line */
const isComment = (line) => /^\s*(\/\/|\/\*|\*)/.test(line);
/** @param {string} f */
const isText = (f) => /\.(md|json|ya?ml|txt|sh|[cm]?[jt]sx?)$/.test(f) || /^scripts\/[^/.]+$/.test(f);

/** Every install of @openrig/cli in the tracked tree's live routes, each as file:line plus whether it runs under umask 022. */
function installRoutes() {
  const tracked = execFileSync("git", ["-C", REPO, "ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const scanned = tracked.filter((f) => isText(f) && !isHistory(f) && !isTest(f) && f !== "scripts/install.sh");
  /** @type {Array<{ at: string, umasked: boolean }>} */
  const routes = [];
  for (const f of scanned) {
    let text;
    try { text = readFileSync(join(REPO, f), "utf8"); } catch { continue; } // a tracked symlink to a folder, or a file not checked out
    text.split("\n").forEach((line, i) => {
      if (isComment(line)) return;
      for (const m of line.matchAll(INSTALL)) routes.push({ at: `${f}:${i + 1}`, umasked: line.slice(0, m.index).endsWith(UMASKED) });
    });
  }
  return { tracked: tracked.length, scanned: scanned.length, routes };
}

test("every live install route for @openrig/cli runs under umask 022, as the docs say", () => {
  const { tracked, scanned, routes } = installRoutes();
  assert.ok(scanned > 1000, `the census ran over the real tree (${scanned} of ${tracked} tracked files)`);
  // Positive control: the docs' own routes are found, so a zero below is a true absence, not a filter that matched nothing.
  for (const at of ["README.md", "docs/reference/getting-started.md", "skills/rigs/SKILL.md"]) {
    assert.ok(routes.some((r) => r.at.startsWith(`${at}:`) && r.umasked), `${at} gives the umask 022 install`);
  }
  assert.deepEqual(routes.filter((r) => !r.umasked).map((r) => r.at), []);
});

test("the product-factory bootstrap installs the artifact under umask 022", () => {
  const script = readFileSync(join(REPO, "scripts/bootstrap-product-factory-vps.sh"), "utf8");
  const installs = script.split("\n").filter((l) => !/^\s*#/.test(l) && /npm install -g/.test(l));
  assert.equal(installs.length, 1, "one install line");
  const [installLine] = installs;
  assert.ok(installLine !== undefined, "one install line");
  assert.match(installLine.replace(/\$\{([A-Z_]+)\}/g, '$$$1'), /bash -lc "umask 022 && \{ npm install -g '\$ARTIFACT' \|\| sudo npm install -g '\$ARTIFACT'; \}"/);
});
