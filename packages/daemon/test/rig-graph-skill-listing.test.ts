// workspaces-q0ygw.1.9: agents decide from a skill's listing (its frontmatter description) alone. The rig-graph listing
// excluded "debugging unknown failures" while the body offers run, halt, fix, then resume for a known chain that may
// fail, so a task that might fail read as excluded (U7e halt-resume: 0/3 uptake). The listing and the body's
// "When to use" section must say the same thing about a failing step: halt, fix outside the graph, resume.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SKILL = fileURLToPath(new URL("../specs/agents/shared/skills/core/rig-graph/SKILL.md", import.meta.url));

function parts(): { description: string; whenToUse: string; body: string } {
  const text = readFileSync(SKILL, "utf8");
  const front = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!front) throw new Error(`${SKILL} has no frontmatter`);
  const header = front[1] ?? "";
  const body = front[2] ?? "";
  const description = /^description: "(.*)"$/m.exec(header)?.[1];
  if (description === undefined) throw new Error(`${SKILL} has no one-line quoted description`);
  const when = /^## When to use[^\n]*\n([\s\S]*?)(?=^## )/m.exec(body)?.[1];
  if (when === undefined) throw new Error(`${SKILL} has no "When to use" section`);
  return { description, whenToUse: when, body };
}

describe("rig-graph skill: the listing agrees with the body about a failing step", () => {
  it("the body documents halt, fix and resume (the premise of the listing's wording)", () => {
    expect(parts().body).toMatch(/fix the code and run the exact `rig graph resume <id> --from test` command printed in the halted packet/);
  });

  it("the listing offers a chain whose steps may fail, with resume from the failed step", () => {
    const { description } = parts();
    expect(description).toMatch(/steps may fail/);
    expect(description).toMatch(/rig graph resume/);
  });

  it("the listing and the When-to-use section exclude investigating a failure, not a chain that may fail", () => {
    const { description, whenToUse } = parts();
    for (const text of [description, whenToUse]) {
      expect(text).not.toMatch(/debugging unknown failures|chasing an unknown test failure/);
      expect(text).toMatch(/investigating a failure/);
    }
    expect(whenToUse).toMatch(/A known chain that may fail is still a graph\./);
    expect(whenToUse).toMatch(/rig graph resume <id> --from <step>/);
  });
});
