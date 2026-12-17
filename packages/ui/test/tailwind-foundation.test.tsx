import { describe, it, expect, vi, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const require = createRequire(import.meta.url);

function resolveViteBin(): string {
  const vitePkgPath = require.resolve("vite/package.json");
  const vitePkg: unknown = JSON.parse(readFileSync(vitePkgPath, "utf-8"));
  let binRel: string | undefined;
  if (typeof vitePkg === "object" && vitePkg !== null && "bin" in vitePkg) {
    const binField = vitePkg.bin;
    if (typeof binField === "string") {
      binRel = binField;
    } else if (typeof binField === "object" && binField !== null && "vite" in binField && typeof binField.vite === "string") {
      binRel = binField.vite;
    }
  }
  if (!binRel) {
    throw new Error(`Could not resolve vite CLI entry from ${vitePkgPath}`);
  }
  return resolve(dirname(vitePkgPath), binRel);
}

function runUiBuildToOutDir(uiRoot: string, outDir: string, viteBin: string = resolveViteBin()): void {
  execFileSync(process.execPath, [viteBin, "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: uiRoot,
    stdio: "pipe",
    timeout: 60_000,
  });
}

function readBuiltCss(outDir: string): string {
  const distAssets = resolve(outDir, "assets");
  const cssFiles = readdirSync(distAssets).filter((f) => f.endsWith(".css"));
  if (cssFiles.length === 0) {
    throw new Error(`Expected at least one .css asset in ${distAssets}`);
  }
  let cssContent = "";
  for (const f of cssFiles) {
    cssContent += readFileSync(resolve(distAssets, f), "utf-8");
  }
  return cssContent;
}

function snapshotFile(path: string): { ino: number; mtimeMs: number } | null {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  return { ino: st.ino, mtimeMs: st.mtimeMs };
}

// Import globals.css — same import as main.tsx
import "../src/globals.css";

const mockFetch = vi.fn<typeof fetch>(() =>
  // Minimal Response stand-in: the components under test read only ok and json().
  Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as Response)
);
globalThis.fetch = mockFetch;

afterEach(() => {
  cleanup();
  mockFetch.mockClear();
});

describe("Tailwind Foundation", () => {
  // Test 1: Design tokens present on :root
  it("design tokens are present on :root via globals.css", () => {
    render(<div>probe</div>);

    const root = document.documentElement;
    const styles = getComputedStyle(root);

    expect(styles.getPropertyValue("--background").trim()).toContain("47 20% 97%");
    expect(styles.getPropertyValue("--on-surface").trim()).toContain("120 8% 19%");
    expect(styles.getPropertyValue("--primary").trim()).toContain("0 1% 37%");
    expect(styles.getPropertyValue("--tertiary").trim()).toContain("1 63% 42%");
  });

  // Test 2: ALL borderRadius tokens zeroed in config
  it("ALL borderRadius tokens are 0px", () => {
    const config = readFileSync(resolve(__dirname, "../tailwind.config.ts"), "utf-8");

    const radiusMatch = /borderRadius:\s*\{([^}]+)\}/.exec(config);
    if (!radiusMatch || radiusMatch[1] === undefined) {
      throw new Error("Expected borderRadius block in tailwind.config.ts");
    }

    const pairs = [...radiusMatch[1].matchAll(/(\w+):\s*"([^"]+)"/g)];
    expect(pairs.length).toBeGreaterThanOrEqual(6);
    for (const [, key, value] of pairs) {
      if (key === "full") {
        expect(value).toBe("9999px");
      } else {
        expect(value).toBe("0px");
      }
    }
  });

  // Test 3: cn() utility
  it("cn() merges classes with Tailwind dedup", async () => {
    const { cn } = await import("../src/lib/utils.js");
    expect(cn("p-4", "p-8")).toBe("p-8");
  });

  // Test 4: Production build emits current scanned background utility contract
  // into a private temp outDir without rewriting packages/ui/dist, and fails loudly
  // if the build or CSS read fails (never silently returns).
  it("production build emits .bg-background utility rule into a private outDir", { timeout: 90_000 }, () => {
    const uiRoot = resolve(__dirname, "..");
    const sharedDistIndex = resolve(uiRoot, "dist/index.html");
    const sharedDistBefore = snapshotFile(sharedDistIndex);
    const outDir = mkdtempSync(join(tmpdir(), "ui-tailwind-foundation-"));

    try {
      runUiBuildToOutDir(uiRoot, outDir);
      const cssContent = readBuiltCss(outDir);

      // bg-background should generate: background-color: hsl(var(--background))
      expect(cssContent).toMatch(/\.bg-background\b/);
      expect(cssContent).toContain("hsl(var(--background))");

      // The card token still ships in globals.css even though bg-card is not used
      // by any current source file and is therefore correctly purged from utilities.
      expect(cssContent).toMatch(/--card:\s*var\(--surface-container-lowest\)/);

      // Shared packages/ui/dist that daemon web-ui tests read must be untouched.
      expect(snapshotFile(sharedDistIndex)).toEqual(sharedDistBefore);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  // Negative controls: build failure and missing/empty assets must throw, never silently pass.
  it("production build fails loudly when the build command exits non-zero", () => {
    const uiRoot = resolve(__dirname, "..");
    const outDir = mkdtempSync(join(tmpdir(), "ui-tailwind-foundation-fail-"));
    try {
      const failingScript = join(outDir, "fail-vite.mjs");
      writeFileSync(failingScript, "process.exit(1);\n", "utf-8");
      expect(() => { runUiBuildToOutDir(uiRoot, outDir, failingScript); }).toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it("CSS asset reader fails loudly when assets directory is missing or has no CSS files", () => {
    const outDir = mkdtempSync(join(tmpdir(), "ui-tailwind-foundation-css-"));
    try {
      expect(() => readBuiltCss(outDir)).toThrow();
      mkdirSync(join(outDir, "assets"), { recursive: true });
      expect(() => readBuiltCss(outDir)).toThrow(/Expected at least one \.css asset/);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  // Test 5: main.tsx imports globals.css (source code verification)
  it("main.tsx imports globals.css in its source", () => {
    const mainSrc = readFileSync(resolve(__dirname, "../src/main.tsx"), "utf-8");
    expect(mainSrc).toContain('./globals.css"');
  });

  // Test 6: globals.css is injected into document
  it("globals.css stylesheet is present in document", () => {
    const styleSheets = document.querySelectorAll("style");
    const cssText = Array.from(styleSheets).map((s) => s.textContent).join("");

    expect(cssText).toContain("--background");
    expect(cssText).toContain("--surface-container-low");
    expect(cssText).toContain("--outline-variant");
  });
});
