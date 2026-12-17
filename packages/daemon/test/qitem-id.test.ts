import { queueClock } from "./helpers/queue-clock.js";
// workspaces-pocg.7: the QitemId brand and where it is minted. The brand is born at newQitemId() (the one generator), at qitemId() (a
// caller's, a deterministic constructor's or a stored row's id) and nowhere else; like MessageId it checks no shape, which is the
// caller's rule (a Slack inbound id and a caller-supplied id are not newQitemId's shape).
import { describe, expect, it } from "vitest";
import { qitemId } from "../src/domain/qitem-id.js";
import { newQitemId } from "../src/domain/queue-repository.js";

describe("QitemId", () => {
  it("newQitemId mints the generator's shape, and two calls differ", () => {
    const a = newQitemId(queueClock(() => new Date()).now());
    expect(a).toMatch(/^qitem-\d{14}-[0-9a-f]{8}$/);
    expect(newQitemId(queueClock(() => new Date()).now())).not.toBe(a);
  });

  it("qitemId keeps the text of the id it brands, whatever its shape", () => {
    expect(qitemId("qitem-slack-inbound-0123456789abcdef0123")).toBe("qitem-slack-inbound-0123456789abcdef0123");
    expect(qitemId("a caller's own id")).toBe("a caller's own id");
  });

  it("qitemId keeps its input exactly: no trimming, no case change (an id with surrounding space stays as it is)", () => {
    expect(qitemId("  qitem-A1  ")).toBe("  qitem-A1  ");
    expect(qitemId("")).toBe("");
  });
});
