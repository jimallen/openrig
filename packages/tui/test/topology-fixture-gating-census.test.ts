// workspaces-xyps6: moved out of topology-view.test.ts so the census set runs this tree scan (every packages/tui/src file) at
// hand-back; the census set covers packages/{daemon,cli,tui}/test by name, and the 35-test view suite should not ride along.
import { describe, expect, it } from "vitest";

describe("fixture gating (the --demo rule)", () => {
  it("no live module imports the fixture — only tests and spike tooling reach it", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const path = await import("node:path");
    const src = path.join(__dirname, "..", "src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (p.endsWith(".ts") && !p.endsWith("fixture.ts") && (/from "\.[./]*\/?(topology\/)?fixture\.js"/.exec(readFileSync(p, "utf-8"))))
          offenders.push(p);
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
