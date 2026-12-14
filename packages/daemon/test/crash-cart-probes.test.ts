import { describe, it, expect } from "vitest";
import { probeHealthz as probeHealthzDomain, probeResultOf } from "../src/domain/crash/crash-cart-probes.js";
import { healthzFetchFailureOf, healthzRequestFromFetch } from "../src/adapters/node-crash-cart-probes.js";
import { claimTestPort } from "./helpers/test-ports.js";

function probeWithFetch(url: string, deps: { fetch: (url: string, init?: { signal?: AbortSignal }) => Promise<Response>; fetchFailureOf: typeof healthzFetchFailureOf; timeoutMs?: number }) {
  return probeHealthzDomain(url, { requestHealth: healthzRequestFromFetch(deps.fetch), fetchFailureOf: deps.fetchFailureOf, ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) });
}

// A GUARANTEED-refused local port: bind an ephemeral port, capture it, close → connecting now refuses
// (real RST). This is a REAL socket refusal — not a hand-built error — so the test buys the actual Node
// rejection shape (guard round-6 / r1: a stubbed error shape is a claim about Node; buy it with a socket).
async function refusedPort(): Promise<number> {
  // Never bound by anyone: claimed for this test process, so no other test process's daemon takes it meanwhile (workspaces-o9o.81).
  return claimTestPort();
}

// Crash-cart C3 — the REAL /healthz probe classification (feeds resolveDaemonState). A connection
// REFUSED is the only strong down signal; a timeout/abort is UNVERIFIED; a 2xx is answered; a non-2xx
// (or a foreign occupant) is not-openrig. fetch is injected so classification is deterministic.

// workspaces-ca02.6: the adapter reads the rejection (healthzFetchFailureOf) and the domain decides (probeResultOf); every row
// below runs the two together, as probeHealthz does.
const classifyProbeError = (err: unknown) => probeResultOf(healthzFetchFailureOf(err));

describe("classifyProbeError — fetch rejection → probe result", () => {
  it("ECONNREFUSED → refused (the only strong down signal)", () => {
    expect(classifyProbeError({ code: "ECONNREFUSED" })).toBe("refused");
  });
  it("AbortError (timeout) → timeout", () => {
    expect(classifyProbeError({ name: "AbortError" })).toBe("timeout");
    expect(classifyProbeError({ code: "UND_ERR_CONNECT_TIMEOUT" })).toBe("timeout");
    expect(classifyProbeError({ code: "ETIMEDOUT" })).toBe("timeout");
  });
  it("any other error → timeout (conservative: unverified, never a fabricated down)", () => {
    expect(classifyProbeError({ code: "EHOSTUNREACH" })).toBe("timeout");
    expect(classifyProbeError({})).toBe("timeout");
  });

  // GUARD round-6 blocker: real Node/Undici fetch nests the refusal in `cause`; the outer error is a bare
  // TypeError "fetch failed" with code undefined. Checking only the outer error mislabels a dead daemon.
  it("NESTED cause.code ECONNREFUSED (the real undici fetch shape) → refused", () => {
    const wrapped = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:65534"), { code: "ECONNREFUSED" }),
    });
    expect(classifyProbeError(wrapped)).toBe("refused");
  });
  it("AggregateError cause (multi-address host) carrying ECONNREFUSED in .errors → refused", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [Object.assign(new Error("v6"), { code: "ECONNREFUSED" }), Object.assign(new Error("v4"), { code: "ECONNREFUSED" })],
    });
    const wrapped = Object.assign(new TypeError("fetch failed"), { cause: agg });
    expect(classifyProbeError(wrapped)).toBe("refused");
  });
  it("a nested connect-timeout is still timeout (conservatism preserved, not weakened to down)", () => {
    const wrapped = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
    });
    expect(classifyProbeError(wrapped)).toBe("timeout");
  });

  // GUARD round-7 blocker: a MIXED multi-address AggregateError (one address refused, another timed out)
  // is AMBIGUOUS. Refusal must NOT win by precedence — a timeout never promotes to a confirmed down, so
  // the cart never offers RESTORE EVERYTHING on partial evidence.
  it("MIXED aggregate (ECONNREFUSED + ETIMEDOUT) → timeout, never a promoted down", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [
        Object.assign(new Error("v6 refused"), { code: "ECONNREFUSED" }),
        Object.assign(new Error("v4 timed out"), { code: "ETIMEDOUT" }),
      ],
    });
    expect(classifyProbeError(Object.assign(new TypeError("fetch failed"), { cause: agg }))).toBe("timeout");
  });
  it("refused requires ALL terminal attempts to be refusal — a refused + unknown sibling stays timeout", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [{ code: "ECONNREFUSED" }, { code: "EHOSTUNREACH" }],
    });
    expect(classifyProbeError(Object.assign(new TypeError("fetch failed"), { cause: agg }))).toBe("timeout");
  });
  it("a refused + abort sibling stays timeout (abort never co-promotes a down)", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), Object.assign(new Error("aborted"), { name: "AbortError" })],
    });
    expect(classifyProbeError(Object.assign(new TypeError("fetch failed"), { cause: agg }))).toBe("timeout");
  });
  it("an all-refused multi-address aggregate is still refused (the fix does not over-narrow)", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [{ code: "ECONNREFUSED" }, { code: "ECONNREFUSED" }],
    });
    expect(classifyProbeError(Object.assign(new TypeError("fetch failed"), { cause: agg }))).toBe("refused");
  });

  // GUARD round-8 blocker: "no known-bad sibling" (a negated code-Set) ERASES a CODE-LESS terminal
  // failure — it is in no set, so refused+codeless spuriously promoted to down. The POSITIVE form (every
  // terminal attempt IS ECONNREFUSED) cannot be fooled: a code-less attempt is not a refusal → ambiguous.
  it("refused + a CODE-LESS terminal sibling → timeout (positive form: not ALL refused)", () => {
    const agg = Object.assign(new Error("all attempts failed"), {
      name: "AggregateError",
      errors: [Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), new Error("terminal failure without a code")],
    });
    expect(classifyProbeError(Object.assign(new TypeError("fetch failed"), { cause: agg }))).toBe("timeout");
  });
  it("outer wrappers never count as terminal attempts — a bare 'fetch failed' with no cause → timeout, not refused", () => {
    expect(classifyProbeError(new TypeError("fetch failed"))).toBe("timeout");
  });

  // GUARD round-9 blocker: exhaustion must not become evidence. A chain deeper than the walk cap, where
  // the capped node is an ECONNREFUSED WRAPPER whose real terminal (code-less) is below the cap, must NOT
  // count the wrapper's own code — cap-exhaustion-with-children is UNRESOLVED → fails unanimity → timeout.
  it("deep capped wrapper (ECONNREFUSED wrapper past the cap over a code-less terminal) → timeout, never a promoted down", () => {
    let node: unknown = new Error("code-less terminal deep below the walk cap"); // no code
    for (let i = 0; i < 30; i++) node = Object.assign(new Error(`wrapper ${String(i)}`), { code: "ECONNREFUSED", cause: node });
    expect(classifyProbeError(node)).toBe("timeout");
  });
  // A self-referential cause cycle cannot be fully resolved → unknown → timeout (and it must TERMINATE).
  it("a self-cycle cause (a.cause = a) → timeout (cycle is unknown, not a promoted down; and no infinite loop)", () => {
    const a = Object.assign(new Error("self"), { code: "ECONNREFUSED" }) as Error & { cause?: unknown };
    a.cause = a;
    expect(classifyProbeError(a)).toBe("timeout");
  });
  // A two-node cycle across an AggregateError branch also resolves to unknown → timeout.
  it("a mutual cycle (a.cause=b, b.cause=a) → timeout", () => {
    const a = Object.assign(new Error("a"), { code: "ECONNREFUSED" }) as Error & { cause?: unknown };
    const b = Object.assign(new Error("b"), { code: "ECONNREFUSED" }) as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    expect(classifyProbeError(a)).toBe("timeout");
  });
});

describe("probeHealthz — PRODUCTION PATH: a REAL refused socket, not a fabricated error", () => {
  it("real global fetch against a closed local port → refused (the shape the crash-cart probe actually sees)", async () => {
    const port = await refusedPort();
    const r = await probeWithFetch(`http://127.0.0.1:${String(port)}/healthz`, {
      fetch: (u, init) => fetch(u, init),
      fetchFailureOf: healthzFetchFailureOf,
      timeoutMs: 1500,
    });
    // Before the cause-walking fix this returned "timeout" → "unverified" → no cockpit. The daemon-down
    // signal must survive Node's cause-nesting for the crash-cart to reach the cockpit + RESTORE.
    expect(r.result).toBe("refused");
  });
});

describe("probeHealthz — injected fetch", () => {
  it("accepts a bounded health answer from its port", async () => {
    const r = await probeHealthzDomain("http://x/healthz", {
      requestHealth: () => Promise.resolve({ status: 403, bodyText: JSON.stringify({ what_to_do: "  Retry safely.  " }) }),
      fetchFailureOf: healthzFetchFailureOf,
      timeoutMs: 500,
    });
    expect(r).toEqual({ result: "guided", status: 403, guidance: { status: 403, error: "HTTP 403", whatToDo: "Retry safely." } });
  });
  it("2xx → answered", async () => {
    const r = await probeWithFetch("http://x/healthz", { fetch: () => Promise.resolve({ ok: true, status: 200 } as Response), fetchFailureOf: healthzFetchFailureOf, timeoutMs: 500 });
    expect(r.result).toBe("answered");
  });
  it("non-2xx (foreign occupant) → not-openrig", async () => {
    const r = await probeWithFetch("http://x/healthz", { fetch: () => Promise.resolve({ ok: false, status: 404 } as Response), fetchFailureOf: healthzFetchFailureOf, timeoutMs: 500 });
    expect(r.result).toBe("not-openrig");
  });
  it("connection refused → refused", async () => {
    const r = await probeWithFetch("http://x/healthz", {
      fetch: () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
      fetchFailureOf: healthzFetchFailureOf,
      timeoutMs: 500,
    });
    expect(r.result).toBe("refused");
  });
  it("abort/timeout → timeout", async () => {
    const r = await probeWithFetch("http://x/healthz", {
      fetch: () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      fetchFailureOf: healthzFetchFailureOf,
      timeoutMs: 500,
    });
    expect(r.result).toBe("timeout");
  });
});
