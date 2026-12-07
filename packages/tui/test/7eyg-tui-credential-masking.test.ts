// workspaces-7eyg Boundary 5b: TUI render masks intact orseat1_ and OPENRIG_SEAT_CREDENTIAL= assignments.
// Fake marker values only (assembled by concatenation); never a real credential.
import { describe, expect, it } from "vitest";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";

const fill = (n: number, alphabet: string): string => alphabet.repeat(Math.ceil(n / alphabet.length)).slice(0, n);
const FAKE_PREFIX = "orseat1_";
const FAKE_INTACT_BODY = fill(43, "Fake7eygTui09_-");
const FAKE_INTACT = `${FAKE_PREFIX}${FAKE_INTACT_BODY}`;
const FAKE_TRUNCATED = `${FAKE_PREFIX}truncTui7eyg12`;

describe("workspaces-7eyg Boundary 5b: TUI startup and unavailable renders mask seat credentials", () => {
  const snap = emptySnapshot();
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });

  it("masks intact orseat1_ and truncated OPENRIG_SEAT_CREDENTIAL= in unavailable detail render", () => {
    const screen = renderScreen(view.get(), snap, {
      cols: 160,
      rows: 32,
      unavailable: `probe failed OPENRIG_SEAT_CREDENTIAL=${FAKE_TRUNCATED} token ${FAKE_INTACT} ok`,
      unavailableExpanded: true,
    });
    const body = screen.lines.join("\n");
    expect(body).toContain("probe failed");
    expect(body).not.toContain(FAKE_INTACT);
    expect(body).not.toContain(FAKE_INTACT_BODY);
    expect(body).not.toContain(FAKE_TRUNCATED);
    expect(body).toContain("[redacted]");
  });

  it("masks intact orseat1_ and truncated OPENRIG_SEAT_CREDENTIAL= in startup notice render", () => {
    const screen = renderScreen(view.get(), snap, {
      cols: 160,
      rows: 32,
      startup: {
        connection: "down",
        open: true,
        busy: false,
        page: "down",
        target: "http://127.0.0.1:7433",
        home: "/tmp/fake-home",
        notice: `startup notice OPENRIG_SEAT_CREDENTIAL=${FAKE_TRUNCATED} and ${FAKE_INTACT}`,
        detail: "",
        expanded: false,
        selected: 0,
        scroll: 0,
        rigs: [],
      },
    });
    const body = screen.lines.join("\n");
    expect(body).toContain("startup notice");
    expect(body).not.toContain(FAKE_INTACT);
    expect(body).not.toContain(FAKE_INTACT_BODY);
    expect(body).not.toContain(FAKE_TRUNCATED);
    expect(body).toContain("[redacted]");
  });
});
