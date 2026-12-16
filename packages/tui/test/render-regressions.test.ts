import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../src/demo-data.js";
import { renderScreen } from "../src/render.js";
import { printForCopyText } from "../src/print-for-copy.js";
import { computeExplorerRows, createViewState } from "../src/state.js";
import type { FleetSnapshot } from "../src/types.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

describe("live visual regressions", () => {
  it("renders the approved POD/SEAT identity columns without repeating the selected rig", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "openrig-build" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const header = screen.lines.find((line) => line.includes("SEAT") && line.includes("STATE"));
    const row = screen.lines.find((line) => line.includes("┃ dev50") && line.includes("driver"));

    expect(header).toMatch(/POD\s+SEAT\s+RT\s+MODEL/);
    expect(row).not.toContain("openrig-build");
  });

  it("keeps the approved operational columns at 140 columns", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "openrig-build" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const header = screen.lines.find((line) => line.includes("SEAT") && line.includes("STATE"));
    expect(header).toContain("CTX");
    expect(header).toContain("Q");
    expect(header).toContain("WORK");
    expect(header).toContain("NOW");
    expect(header).toContain("ACTIONS");
  });

  it("keeps every raw-key content target visibly focused, including multiple actions on one row", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "openrig-build" });
    view.dispatch({ type: "focus", pane: "content" });
    let screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    view.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
    screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });

    const tabIndex = screen.contentTargets.findIndex((target) => target.action.type === "tab");
    const rigTermIndex = screen.contentTargets.findIndex((target) => target.action.type === "act" && target.action.act === "open-terminal" && target.action.view === "rig:openrig-build");
    const termIndex = screen.contentTargets.findIndex((target) => target.action.type === "act" && target.action.act === "open-terminal" && target.action.view !== "rig:openrig-build");
    const rowIndex = screen.contentTargets.findIndex((target) => target.action.type === "drill" && target.action.resource === "agent");
    expect([tabIndex, rigTermIndex, termIndex, rowIndex].every((index) => index >= 0)).toBe(true);

    view.dispatch({ type: "content-select", index: tabIndex });
    screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    // pane delimiter located by its FIXED boundary (EXPL_W=30 → content at 31):
    // the slice-17 navigator's │ rails would shadow a first-│ split (guard-
    // sanctioned truthful floor update; the assertion is unchanged)
    // workspaces-eo3 (CoS ruling): a tab zone's marker sits inside the label, at its letter, never in the margin slot
    expect(must(screen.lines[must(screen.contentTargets[tabIndex], "tab target").y - 1], "tab line").slice(screen.explorerWidth + 1)).toMatch(/^ \[›TABLE \]/);

    // The rig terminal field is one whole-row action; seat rows have inline action zones.
    view.dispatch({ type: "content-select", index: rigTermIndex });
    screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(must(screen.lines[must(screen.contentTargets[rigTermIndex], "rig term target").y - 1], "rig term line").slice(screen.explorerWidth + 1)).toMatch(/^›/);

    view.dispatch({ type: "content-select", index: termIndex });
    screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(screen.lines[must(screen.contentTargets[termIndex], "term target").y - 1]).toContain("›term ▸");

    view.dispatch({ type: "content-select", index: rowIndex });
    screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    // fixed-boundary pane delimiter (see the tab-focus pin above)
    expect(must(screen.lines[must(screen.contentTargets[rowIndex], "row target").y - 1], "row line").slice(screen.explorerWidth + 1)).toMatch(/^›/);
  });

  it("never emits a composed row wider than the terminal", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });

    const screen = renderScreen(view.get(), snap, { cols: 80, rows: 20 });
    expect(screen.lines.every((line) => line.length <= 80)).toBe(true);
  });

  it("anchors ticker, rule, and status to the bottom of an exact short 140x34 view", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = { ...base, needs: [], hostsDown: [] };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(screen.lines).toHaveLength(34);
    // chrome contract (visual-polish directive): ticker · pane rule · keybind
    // hint bar · status line, bottom-anchored
    expect(screen.lines[30]).toContain("≋");
    expect(screen.lines[31]).toMatch(/^━+╋━+$/);
    expect(screen.lines[32]).toContain("q quit");
    expect(screen.lines[33]).toContain("[t] needs");
  });

  it("scrolls the Explorer viewport to keep the keyboard selection visible", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      specs: Array.from({ length: 20 }, (_, i) => ({ name: `spec-${String(i)}`, kind: "agent" as const })),
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "specs" });
    view.dispatch({ type: "toggle-expand", key: "specs-kind:agent" });
    const rows = computeExplorerRows(view.get(), snap);
    const target = rows.findIndex((row) => row.label.includes("spec-15"));
    view.dispatch({ type: "select", index: target, rowCount: rows.length });

    const screen = renderScreen(view.get(), snap, { cols: 100, rows: 12 });
    expect(screen.lines.some((line) => line.includes("▶") && line.includes("spec-15"))).toBe(true);
  });

  it("does not turn legacy agent signals into human Attention requests", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      needs: [{ source: "derived", kind: "overdue", target: "qitem-123", detail: "past closure_required_at" }],
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 20 });
    expect(screen.lines.join("\n")).not.toContain("qitem-123");
    expect(screen.lines.join("\n")).toContain("Unavailable: Feed");
    expect(screen.contentTargets).toHaveLength(0);
  });

  it("never opens a local seat for a remote Needs row with the same canonical session", () => {
    const snap = demoSnapshot();
    snap.needs = [{
      source: "derived",
      kind: "stuck",
      target: "dev50-guard@openrig-build",
      hostId: "remote-a",
      detail: "remote guard needs attention",
    }];
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });
    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(screen.lines.join("\n")).not.toContain("remote guard needs attention");
    expect(screen.lines.join("\n")).toContain("Unavailable: Feed");
    expect(screen.contentTargets).toHaveLength(0);
  });

  it("renders the locked rig-spec structure with clickable agent refs", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      specs: [{
        name: "adversarial-review",
        kind: "rig",
        sourceState: "library_item",
        sourceType: "user_file",
        sourcePath: "/Users/admin/code/openrig-build-source/packages/daemon/specs/rigs/focused/adversarial-review/rig.yaml",
        relativePath: "rigs/focused/adversarial-review/rig.yaml",
        format: "pod_aware",
        pods: [{
          id: "review",
          label: "Review",
          members: [{ id: "r1", agentRef: "independent-reviewer", runtime: "claude-code", profile: "default" }],
          edges: [],
        }],
        edges: [{ from: "orch.lead", to: "review.r1", kind: "delegates_to" }],
        graph: {
          nodes: [{ id: "orch.lead", label: "lead", pod: "orch", runtime: "claude-code", kind: "agent" }],
          edges: [{ source: "orch.lead", target: "review.r1", kind: "delegates_to" }],
        },
        raw: "name: adversarial-review\nversion: '0.2'",
      }, {
        name: "independent-reviewer",
        kind: "agent",
        relativePath: "agents/review/independent-reviewer/agent.yaml",
      }],
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "spec", name: "adversarial-review" });
    view.dispatch({ type: "tab", tab: "configuration" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const output = screen.lines.join("\n");
    expect(output).toMatch(/source:\s+…\//);
    expect(output).toContain("adversarial-review/rig.yaml · user library");
    expect(output).toMatch(/format:\s+pod-aware/);
    expect(output).toMatch(/shape:\s+1 pod · 1 member · 1 edge/);
    expect(output).toMatch(/── pod review/);
    expect(output).toMatch(/▪ r1\s+independent-reviewer\s+claude-code\s+profile default/);
    expect(output).toMatch(/orch\.lead → review\.r1\s+\(delegates_to\)/);
    const memberY = screen.lines.findIndex((line) => line.includes("independent-reviewer")) + 1;
    expect(screen.hitMap).toContainEqual(expect.objectContaining({
      y: memberY,
      action: { type: "drill", resource: "spec", name: "independent-reviewer", specKind: "agent" },
    }));

    const tabsY = screen.lines.findIndex((line) => line.includes("TOPOLOGY") && line.includes("YAML")) + 1;
    expect(screen.hitMap).toContainEqual(expect.objectContaining({
      y: tabsY,
      action: { type: "tab", tab: "topology" },
    }));

    view.dispatch({ type: "tab", tab: "topology" });
    const topology = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
    expect(topology).toMatch(/NODE\s+LABEL\s+POD\s+RUNTIME/);
    expect(topology).toMatch(/orch\.lead\s+lead\s+orch\s+claude-code/);
    expect(topology).toMatch(/orch\.lead\s+→\s+review\.r1\s+\(delegates_to\)/);

    view.dispatch({ type: "tab", tab: "yaml" });
    const yaml = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
    expect(yaml).toContain("name: adversarial-review");
    expect(yaml).not.toContain("format pod-aware");
  });

  it("scrolls long content independently of the Explorer selection", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      specs: [{
        name: "long-rig",
        kind: "rig",
        format: "pod_aware",
        pods: Array.from({ length: 18 }, (_, i) => ({ id: `pod-${String(i)}`, members: [], edges: [] })),
      }],
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "spec", name: "long-rig" });
    view.dispatch({ type: "tab", tab: "configuration" });
    const selected = view.get().selection;

    const initial = renderScreen(view.get(), snap, { cols: 100, rows: 12 });
    view.dispatch({ type: "layout", contentMaxOffset: initial.contentMaxOffset, contentTargetCount: initial.contentTargets.length });
    expect(initial.lines.join("\n")).not.toContain("pod pod-17");
    const scrollY = initial.lines.findIndex((line) => line.includes("scroll ↑/↓")) + 1;
    expect(initial.hitMap).toContainEqual(expect.objectContaining({
      y: scrollY,
      action: { type: "content-scroll", delta: 10 },
    }));
    view.dispatch({ type: "content-scroll", delta: initial.contentMaxOffset }); // reach the last section regardless of the detail header height
    const scrolled = renderScreen(view.get(), snap, { cols: 100, rows: 12 }).lines.join("\n");
    expect(scrolled).toContain("pod pod-17");
    expect(view.get().selection).toBe(selected);
    expect(scrolled).toContain("scroll ↑/↓");
  });

  it("shows the Topology filter affordance and N-of-M / idle frame", () => {
    const snap = demoSnapshot();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "openrig-build" });

    const output = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
    expect(output).toContain("/ filter agents…");
    // workspaces-fr2: an "N unknown" segment follows need attention when any seat's activity is unknown (the demo's qa is).
    expect(output).toMatch(/\d+ seats? · \d+ working · \d+ needs? attention · (?:\d+ unknown · )?\d+ open rows?/);
  });

  // workspaces-egy6.6: the host line adds the daemon's count of every rig whose seats were read, and says unread when one of those has none.
  describe("the host summary's attention count is the sum of the daemon's per-rig counts", () => {
    const hostLine = (counts: (number | undefined)[], notLoaded: number[] = []): string => {
      const base = demoSnapshot();
      const firstHost = must(base.hosts[0], "first host");
      const demoRig = must(firstHost.rigs[0], "demo rig");
      const rigs = [...counts, ...notLoaded.map(() => undefined)].map((attentionCount, n) => {
        const rig = { ...structuredClone(demoRig), name: `rig${String(n)}`, ...(n >= counts.length ? { inventoryNotLoaded: true, pods: [] } : {}) };
        Reflect.deleteProperty(rig, "attentionCount"); // the demo rig carries one; this rig has only what the case gives it
        return attentionCount === undefined ? rig : { ...rig, attentionCount };
      });
      const snap: FleetSnapshot = { ...base, hosts: [{ ...firstHost, rigs }, ...base.hosts.slice(1)] };
      const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
      view.dispatch({ type: "drill", resource: "host", name: firstHost.name });
      const lines = renderScreen(view.get(), snap, { cols: 200, rows: 40 }).lines.map((l) => (l.split("┃").at(-1) ?? "").trim());
      return lines.find((l) => /^\d+ rigs? · /.test(l)) ?? "";
    };

    it("three rigs read 2 + 3 + 4 = 9 need attention", () => {
      expect(hostLine([2, 3, 4])).toContain("9 need attention");
    });

    it("a rig whose seats were not read adds nothing and does not make the count unread", () => {
      expect(hostLine([2, 3], [0])).toContain("5 need attention");
    });

    it("a rig whose seats were read but whose count the daemon did not serve makes the host count unread", () => {
      const line = hostLine([2, undefined, 4]);
      expect(line).toContain("attention unread");
      expect(line).not.toMatch(/\d+ needs? attention/);
    });
  });

  describe("the attention count names its scope wherever the view shows fewer seats than the rig (verify-screen F1)", () => {
    // demo rig openrig-build: pod dev50 (driver, guard, qa) has no attention seat; pod orch (lead) is the daemon's one (attentionCount 1).
    const lineOf = (drills: Parameters<ReturnType<typeof createViewState>["dispatch"]>[0][], filter: string, find: RegExp, unread = false): string => {
      const snap = demoSnapshot();
      if (unread) Reflect.deleteProperty(must(must(snap.hosts[0], "first host").rigs[0], "first rig"), "attentionCount"); // the daemon served no count for the rig
      const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
      for (const action of drills) view.dispatch(action);
      if (filter) view.dispatch({ type: "filter", text: filter });
      const lines = renderScreen(view.get(), snap, { cols: 200, rows: 40 }).lines.map((l) => (l.split("┃").at(-1) ?? "").trim());
      return lines.find((l) => find.test(l)) ?? "";
    };
    const rigLine = /^\d+ seats? · /;
    const hostDrill = { type: "drill", resource: "host", name: "vm-host" } as const;
    const rigDrill = { type: "drill", resource: "rig", name: "openrig-build", target: { host: "vm-host" } } as const;
    const podDrill = { type: "drill", resource: "pod", name: "dev50", target: { host: "vm-host", rig: "openrig-build" } } as const;

    it("control: the whole rig states the count unlabelled", () => {
      const line = lineOf([hostDrill, rigDrill], "", rigLine);
      expect(line).toContain("· 1 needs attention ·");
      expect(line).not.toContain("rig: ");
    });

    it("a pod with no attention seat says the count is the rig's, never beside its own seats unlabelled", () => {
      const line = lineOf([hostDrill, rigDrill, podDrill], "", rigLine);
      expect(line).toMatch(/^3 seats/);
      expect(line).toContain("rig: 1 needs attention");
    });

    it("a filter that hides seats says the count is the rig's", () => {
      const line = lineOf([hostDrill, rigDrill], "dev50", rigLine);
      expect(line).toMatch(/^3 seats/);
      expect(line).toContain("rig: 1 needs attention");
    });

    it("an unread count stays unread, with no scope label, on a pod drill and under a filter (host and rig)", () => {
      const pod = lineOf([hostDrill, rigDrill, podDrill], "", rigLine, true);
      expect(pod).toMatch(/^3 seats/);
      expect(pod).toContain("attention unread");
      expect(pod).not.toContain("rig: ");
      const rigFiltered = lineOf([hostDrill, rigDrill], "dev50", rigLine, true);
      expect(rigFiltered).toContain("attention unread");
      expect(rigFiltered).not.toContain("rig: ");
      const hostFiltered = lineOf([hostDrill], "dev50", /^\d+ rigs? · /, true);
      expect(hostFiltered).toContain("attention unread");
      expect(hostFiltered).not.toContain("all rigs: ");
    });

    it("the host line under a filter says the count is for all rigs; unfiltered it does not", () => {
      expect(lineOf([hostDrill], "dev50", /^\d+ rigs? · /)).toContain("all rigs: 1 needs attention");
      const whole = lineOf([hostDrill], "", /^\d+ rigs? · /);
      expect(whole).toContain("1 needs attention");
      expect(whole).not.toContain("all rigs: ");
    });
  });

  it("renders agent runtime/resources and makes each used-by rig a real reverse link", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      specs: [{ name: "adversarial-review", kind: "rig", agentRefs: ["independent-reviewer"] }, {
        name: "independent-reviewer",
        kind: "agent",
        runtime: "claude-code",
        skills: ["using-superpowers", "openrig-user", "mission-slice-sop", "review-team", "systematic-debugging", "verification-before-completion", "writing-plans", "brainstorming"],
        profiles: ["default"],
        resources: {
          skills: ["review-team"], guidance: ["guidance/role.md"], plugins: ["openrig-core"], subagents: ["reviewer"],
        },
        usedByRigs: ["adversarial-review"],
      }],
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "spec", name: "independent-reviewer" });

    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    const output = screen.lines.join("\n");
    expect(output).toMatch(/runtime:\s+claude-code/);
    expect(output).toContain("brainstorming");
    expect(output).toMatch(/resources:\s+guidance guidance\/role\.md · plugins openrig-core · subagents reviewer/);
    const usedY = screen.lines.findIndex((line) => line.includes("rig adversarial-review")) + 1;
    expect(screen.hitMap).toContainEqual(expect.objectContaining({
      y: usedY,
      action: { type: "drill", resource: "spec", name: "adversarial-review", specKind: "rig" },
    }));
  });

  it("shows the Specs filter affordance and groups agent specs by folder namespace", () => {
    const base = demoSnapshot();
    const snap: FleetSnapshot = {
      ...base,
      specs: [
        { name: "independent-reviewer", kind: "agent", namespace: "review" },
        { name: "orchestrator", kind: "agent", namespace: "orchestration" },
      ],
    };
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "specs" });
    view.dispatch({ type: "toggle-expand", key: "specs-kind:agent" });

    const output = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
    expect(output).toContain("/ filter specs…");
    expect(output).toContain("review/");
    expect(output).toContain("orchestration/");
  });
});


it("keeps a collision-selected socket path visible in status chrome", () => {
  const snap = demoSnapshot();
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  const controlSocketPath = "/tmp/openrig/tui-t-123-abcdef.sock";
  for (const palette of [false, true]) {
    if (palette) view.dispatch({ type: "palette-open" });
    const screen = renderScreen(view.get(), snap, { cols: 120, rows: 32, controlSocketPath });
    expect(screen.lines.at(-1)).toContain(`socket: [copy] ${controlSocketPath}`);
    expect(screen.lines).toHaveLength(32);
    expect(screen.lines.every(line => line.length <= 120)).toBe(true);
  }
});


it("exposes the complete collision-selected socket for copying when 84-column status clips it", () => {
  const snap = demoSnapshot();
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  const suffix = "-123-abcdef12.sock";
  const controlSocketPath = "/tmp/" + "x".repeat(100 - 5 - suffix.length) + suffix;
  expect(Buffer.byteLength(controlSocketPath)).toBe(100);
  for (const palette of [false, true]) {
    if (palette) view.dispatch({ type: "palette-open" });
    const screen = renderScreen(view.get(), snap, { cols: 84, rows: 32, controlSocketPath });
    expect(screen.lines.at(-1)).not.toContain(controlSocketPath);
    expect(screen.lines.at(-1)).toContain("socket: [copy]");
    const target = screen.hitMap.find(hit => hit.y === 32 && hit.x1 <= 10 && hit.x2 >= 10);
    expect(target?.action).toEqual({ type: "print-for-copy", label: "Control socket", value: controlSocketPath });
    if (target?.action.type !== "print-for-copy") throw new Error("missing socket copy action");
    expect(printForCopyText(target.action.label, target.action.value)).toContain(`\r\n${controlSocketPath}\r\n`);
    expect(screen.lines.every(line => line.length <= 84)).toBe(true);
  }
});
