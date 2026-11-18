// workspaces-o9o.153: the project tree's slice link label holds the link's visible text (the slice name, then its queue
// count) in order, then the rest of its meta (WCAG 2.5.3, axe label-content-name-mismatch).
import { describe, expect, it } from "vitest";
import { projectSliceLinkLabel } from "../src/components/project/project-slice-link-label.js";

describe("o9o.153: projectSliceLinkLabel", () => {
  it("is the name, then the count, then the status and proof, with no duplicated count", () => {
    expect(projectSliceLinkLabel({ displayName: "Review surface", qitemCount: 3 }, "3 qitems · active · proof")).toBe("Review surface 3 qitems · active · proof");
  });
  it("a count of 1 is singular, and a count of 0 is still named (the icon shows 0)", () => {
    expect(projectSliceLinkLabel({ displayName: "A", qitemCount: 1 }, "1 qitem · done")).toBe("A 1 qitem · done");
    expect(projectSliceLinkLabel({ displayName: "A", qitemCount: 0 }, "stale active")).toBe("A 0 qitems · stale active");
  });
  it("a meta that does not start with the count is kept whole", () => {
    expect(projectSliceLinkLabel({ displayName: "A", qitemCount: 2 }, "blocked from review")).toBe("A 2 qitems · blocked from review");
  });
});
