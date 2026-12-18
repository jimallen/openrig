import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("fork image decision boundary", () => {
  it("delegates the fork workflow from routes/agent-images.ts to SeatForkService and routes decisions through fork-image-decision", () => {
    const routeSource = readFileSync(new URL("../src/routes/agent-images.ts", import.meta.url), "utf8");
    expect(routeSource).toContain("new SeatForkService(");
    expect(routeSource).not.toContain('outcome.code === "member_conflict"');
    expect(routeSource).not.toContain("decideForkImageTarget(");
    expect(routeSource).not.toContain("decideForkImageRetention(");
    expect(routeSource).not.toContain("chooseForkImageNames(");
    expect(routeSource).not.toContain("taskRef(");
    expect(routeSource).not.toContain("admitSeat(");
    expect(routeSource).not.toContain("pinPending(");
    expect(routeSource).not.toContain("commitPending(");
    expect(routeSource).not.toContain("discardPending(");

    const serviceSource = readFileSync(new URL("../src/domain/agent-images/seat-fork-service.ts", import.meta.url), "utf8");
    expect(serviceSource).toContain("decideForkImageTarget(");
    expect(serviceSource).toContain("decideForkImageRetention(");
    expect(serviceSource).toContain("chooseForkImageNames(");
    expect(serviceSource).not.toContain('outcome.code === "member_conflict"');
  });
});
