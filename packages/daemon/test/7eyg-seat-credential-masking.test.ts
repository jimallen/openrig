import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
// workspaces-7eyg: seat-credential masking across Boundaries (1)-(5a).
// Fake marker values only (assembled by concatenation); never a real credential.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { TRANSCRIPT_SECRET_PATTERNS, redactTranscriptContent } from "../src/domain/transcript-redaction.js";
import { SECRET_PATTERNS, hasSecretPattern, redact } from "../../cli/src/restore-packet/redaction.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatHistoryFacts } from "../src/adapters/sqlite-seat-history-facts.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import {
  TranscriptRotator,
  type TranscriptHost,
} from "../src/domain/transcript-rotation.js";
import { nodeTimerPort } from "../src/adapters/node-timer.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { buildOutboundMessage, containsSecret, redactSecrets } from "../src/domain/gateway/slack/message.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { guardPaneStream, installPaneGuard, paneGuard } from "../src/adapters/runner-pane-guard.js";
import { SEAT_CREDENTIAL_ENV } from "../src/domain/seat-identity/seat-credential.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";

const fill = (n: number, alphabet: string): string => alphabet.repeat(Math.ceil(n / alphabet.length)).slice(0, n);
const FAKE_PREFIX = "orseat1_";
const FAKE_INTACT_BODY = fill(43, "Fake7eygMarker09_-");
const FAKE_INTACT = `${FAKE_PREFIX}${FAKE_INTACT_BODY}`;
const FAKE_TRUNCATED = `${FAKE_PREFIX}truncMarker7eyg12`;
const FAKE_EXACT_ENV_MARKER = "exact-marker-7eyg-do-not-leak-99";
const ENV_NAME = SEAT_CREDENTIAL_ENV;

describe("workspaces-7eyg Boundary 1: shared redaction list masks OPENRIG_SEAT_CREDENTIAL assignments (including truncated)", () => {
  it("masks unquoted, quoted, and JSON OPENRIG_SEAT_CREDENTIAL assignments in both daemon and CLI twins while keeping references intact", () => {
    const cases: { label: string; input: string; secret: string; kept: string[] }[] = [
      {
        label: "truncated unquoted env output",
        input: `${ENV_NAME}=${FAKE_TRUNCATED} rest`,
        secret: FAKE_TRUNCATED,
        kept: [`${ENV_NAME}=`, " rest"],
      },
      {
        label: "truncated double-quoted assignment",
        input: `export ${ENV_NAME}="${FAKE_TRUNCATED} tail"`,
        secret: FAKE_TRUNCATED,
        kept: [`export ${ENV_NAME}="`, '"'],
      },
      {
        label: "truncated single-quoted assignment",
        input: `${ENV_NAME}='${FAKE_TRUNCATED}'`,
        secret: FAKE_TRUNCATED,
        kept: [`${ENV_NAME}='`, "'"],
      },
      {
        label: "JSON field with truncated value",
        input: `{"${ENV_NAME}": "${FAKE_TRUNCATED}", "seat": "verify-ops"}`,
        secret: FAKE_TRUNCATED,
        kept: [`"${ENV_NAME}": "`, '"seat": "verify-ops"'],
      },
      {
        label: "intact 43-char credential without env name",
        input: `leaked ${FAKE_INTACT} ok`,
        secret: FAKE_INTACT,
        kept: ["leaked ", " ok"],
      },
    ];

    for (const c of cases) {
      const dOut = redactTranscriptContent(c.input);
      const cOut = redact(c.input);
      expect(dOut, `daemon ${c.label}`).not.toContain(c.secret);
      expect(cOut, `cli ${c.label}`).not.toContain(c.secret);
      expect(dOut, `daemon ${c.label}`).toContain("[REDACTED]");
      expect(dOut, `twin parity ${c.label}`).toBe(cOut);
      expect(hasSecretPattern(c.input), `hasSecretPattern ${c.label}`).toBe(true);
      for (const k of c.kept) {
        expect(dOut, `kept "${k}" in ${c.label}`).toContain(k);
      }
      // Idempotency
      expect(redactTranscriptContent(dOut)).toBe(dOut);
    }

    // Variable references and placeholders stay intact (no over-redaction)
    const refs = [
      `${ENV_NAME}=$${ENV_NAME}`,
      `${ENV_NAME}=\${${ENV_NAME}-}`,
      `${ENV_NAME}=<seat-credential>`,
    ];
    for (const ref of refs) {
      expect(redactTranscriptContent(ref)).toBe(ref);
      expect(redact(ref)).toBe(ref);
      expect(hasSecretPattern(ref)).toBe(false);
    }

    // Twin parity check
    expect(TRANSCRIPT_SECRET_PATTERNS.map((p) => `${p.source}/${p.flags}`)).toEqual(
      SECRET_PATTERNS.map((p) => `${p.source}/${p.flags}`),
    );
  });
});

describe("workspaces-7eyg Boundary 2: SessionTransport.capture() (POST /api/transport/capture chokepoint)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });

  afterEach(() => {
    db.close();
  });

  it("joins soft-wrapped lines and masks intact + truncated seat credentials before returning capture output", async () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("verify.ops"), { role: "ops", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("verify-ops@my-rig"));

    const seenOpts: ({ escapeSequences?: boolean; joinWrappedLines?: boolean } | undefined)[] = [];
    const tmux = tmuxStub({
      hasSession: () => Promise.resolve(true),
      capturePaneContent: (
        _target: string,
        _lines?: number,
        opts?: { escapeSequences?: boolean; joinWrappedLines?: boolean },
      ) => {
        seenOpts.push(opts);
        // Simulate an 80-column soft wrap splitting an intact credential unless joinWrappedLines: true is requested.
        const intactLine = opts?.joinWrappedLines
          ? `raw token ${FAKE_INTACT} end`
          : `raw token ${FAKE_INTACT.slice(0, 20)}\n${FAKE_INTACT.slice(20)} end`;
        return Promise.resolve([
          "benign status line",
          `${ENV_NAME}=${FAKE_TRUNCATED}`,
          intactLine,
        ].join("\n"));
      },
    });

    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: tmux,
      seatHistory: new SqliteSeatHistoryFacts(db),
    });

    const result = await transport.capture("verify-ops@my-rig", { lines: 30 });
    expect(result.ok).toBe(true);
    expect(seenOpts).toEqual([{ joinWrappedLines: true }]);
    expect(result.content).toContain("benign status line");
    expect(result.content).toContain("[REDACTED]");
    expect(result.content).not.toContain(FAKE_INTACT);
    expect(result.content).not.toContain(FAKE_INTACT_BODY);
    expect(result.content).not.toContain(FAKE_TRUNCATED);
  });

  it("leaves ordinary file paths, sha512 integrity strings, and non-credential text raw in capture output (F2 / A10 pin)", async () => {
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("verify.qa"), { role: "qa", runtime: "claude-code" });
    sessionRegistry.registerSession(node.id, mintSessionName("verify-qa@my-rig"));

    const ordinaryPath1 = "  /home/jima/Work/openrig/packages/daemon/src/domain/transcript-redaction.ts:88";
    const ordinaryPath2 = "ERROR in packages/daemon/src/domain/gateway/slack/message.ts";
    const sha512Integrity = `integrity sha512-${"QnH3kL9mP2vR5tW8xY1zA4bC7dE0fG".repeat(2)}oQ==`;
    const fixtureLine = "password: hunter2xx (a test fixture echo)";
    const rawPane = [
      ordinaryPath1,
      ordinaryPath2,
      sha512Integrity,
      fixtureLine,
      `leaked=${FAKE_INTACT}`,
    ].join("\n");

    const tmux = tmuxStub({
      hasSession: () => Promise.resolve(true),
      capturePaneContent: () => Promise.resolve(rawPane),
    });

    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: tmux,
      seatHistory: new SqliteSeatHistoryFacts(db),
    });

    const result = await transport.capture("verify-qa@my-rig", { lines: 30 });
    expect(result.ok).toBe(true);
    expect(result.content).toContain(ordinaryPath1);
    expect(result.content).toContain(ordinaryPath2);
    expect(result.content).toContain(sha512Integrity);
    expect(result.content).toContain(fixtureLine);
    expect(result.content).not.toContain(FAKE_INTACT);
    expect(result.content).toContain("leaked=[REDACTED]");
  });
});

describe("workspaces-7eyg Boundary 3: transcript-rotation writes redacted bytes to disk", () => {
  let tmpDir: string;
  let rotator: TranscriptRotator;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-7eyg-rot-"));
    rotator = new TranscriptRotator({ timers: nodeTimerPort });
  });

  afterEach(() => {
    rotator.stopAll();
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("never writes raw intact or truncated seat credentials to the on-disk transcript file while preserving SESSION BOUNDARY", async () => {
    const outputPath = path.join(tmpDir, "eztrack", "verify-ops@eztrack.log");
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, "--- SESSION BOUNDARY: 2026-12-07 restore\n");

    const adapter = {
      capturePaneContent: vi.fn<TranscriptHost["capturePaneContent"]>(() =>
        Promise.resolve(`ok line\n${ENV_NAME}=${FAKE_TRUNCATED}\nvalue ${FAKE_INTACT}\n`)),
    } satisfies TranscriptHost;

    rotator.startTranscriptRotation(
      nodeTranscriptFiles(),
      adapter,
      "verify-ops@eztrack",
      outputPath,
      { lines: 100, pollIntervalMs: 60_000 },
      nodeLoopYield, transcriptTestClock, undefined, { pid: process.pid, now: () => Date.now() },
     c5MonotonicClock);
    await new Promise((r) => setImmediate(r));
    rotator.stop("verify-ops@eztrack");

    const rawOnDisk = fs.readFileSync(outputPath, "utf8");
    expect(rawOnDisk).toContain("--- SESSION BOUNDARY: 2026-12-07 restore");
    expect(rawOnDisk).toContain("ok line");
    expect(rawOnDisk).toContain("[REDACTED]");
    expect(rawOnDisk).not.toContain(FAKE_INTACT);
    expect(rawOnDisk).not.toContain(FAKE_INTACT_BODY);
    expect(rawOnDisk).not.toContain(FAKE_TRUNCATED);
  });
});

describe("workspaces-7eyg Boundary 4: Slack outbound gateway masks seat credentials via shared list", () => {
  it("detects and masks intact orseat1_ and truncated OPENRIG_SEAT_CREDENTIAL= in redactSecrets, containsSecret, and buildOutboundMessage", () => {
    const intactInput = `leaked ${FAKE_INTACT} here`;
    const truncatedInput = `env ${ENV_NAME}=${FAKE_TRUNCATED} here`;

    expect(containsSecret(intactInput)).toBe(true);
    expect(containsSecret(truncatedInput)).toBe(true);

    const redIntact = redactSecrets(intactInput);
    const redTruncated = redactSecrets(truncatedInput);
    expect(redIntact).not.toContain(FAKE_INTACT);
    expect(redIntact).toContain("[redacted-secret]");
    expect(containsSecret(redIntact)).toBe(false);
    expect(redTruncated).not.toContain(FAKE_TRUNCATED);
    expect(redTruncated).toContain("[redacted-secret]");
    expect(containsSecret(redTruncated)).toBe(false);

    const msg = buildOutboundMessage(
      {
        qitemId: mintQitemId("qitem-7eyg"),
        summary: `check ${ENV_NAME}=${FAKE_TRUNCATED}`,
        body: `details ${FAKE_INTACT} and safe text ${"y".repeat(200)}`,
        destinationSession: "human@kernel",
      },
      { sourceLabel: "stu" },
    );
    const allText = `${msg.text}\n${JSON.stringify(msg.blocks)}`;
    expect(allText).not.toContain(FAKE_INTACT);
    expect(allText).not.toContain(FAKE_INTACT_BODY);
    expect(allText).not.toContain(FAKE_TRUNCATED);
    expect(allText).toContain("[redacted-secret]");
    expect(allText).toContain("y".repeat(200));
  });
});

describe("workspaces-7eyg Boundary 5a: pi-runner / runner-pane-guard masks seat credentials on stdout and stderr", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("masks intact orseat1_, truncated OPENRIG_SEAT_CREDENTIAL=, and exact env value on guarded stdout and stderr streams", async () => {
    vi.stubEnv(SEAT_CREDENTIAL_ENV, FAKE_EXACT_ENV_MARKER);
    const out = new PassThrough();
    const err = new PassThrough();
    const seenOut: string[] = [];
    const seenErr: string[] = [];
    out.on("data", (d: Buffer) => seenOut.push(d.toString("utf8")));
    err.on("data", (d: Buffer) => seenErr.push(d.toString("utf8")));

    const originalStatusWrite = paneGuard.statusWrite;
    try {
      installPaneGuard(out, err);
      out.write(`stdout intact=${FAKE_INTACT}\n`);
      out.write(`stdout assign ${ENV_NAME}=${FAKE_TRUNCATED}\n`);
      out.write(`stdout exact=${FAKE_EXACT_ENV_MARKER} safe\n`);
      err.write(`stderr intact=${FAKE_INTACT} exact=${FAKE_EXACT_ENV_MARKER}\n`);
      paneGuard.statusWrite("\x1b]7501;state=idle:app=pi-runner\x1b\\");
      await new Promise((r) => setTimeout(r, 15));

      const outText = seenOut.join("");
      const errText = seenErr.join("");
      expect(outText).not.toContain(FAKE_INTACT);
      expect(outText).not.toContain(FAKE_INTACT_BODY);
      expect(outText).not.toContain(FAKE_TRUNCATED);
      expect(outText).not.toContain(FAKE_EXACT_ENV_MARKER);
      expect(outText).toContain("[REDACTED]");
      expect(outText).toContain("safe");
      expect(outText).toContain("\x1b]7501;state=idle:app=pi-runner\x1b\\");

      expect(errText).not.toContain(FAKE_INTACT);
      expect(errText).not.toContain(FAKE_EXACT_ENV_MARKER);
      expect(errText).toContain("[REDACTED]");
    } finally {
      paneGuard.statusWrite = originalStatusWrite;
    }
  });

  it("guardPaneStream accepts explicit exactCredential option without needing process.env", async () => {
    const out = new PassThrough();
    const seen: string[] = [];
    out.on("data", (d: Buffer) => seen.push(d.toString("utf8")));
    guardPaneStream(out, { exactCredential: FAKE_EXACT_ENV_MARKER });
    out.write(`echo ${FAKE_EXACT_ENV_MARKER} and ${FAKE_INTACT}\n`);
    await new Promise((r) => setTimeout(r, 10));
    const text = seen.join("");
    expect(text).not.toContain(FAKE_EXACT_ENV_MARKER);
    expect(text).not.toContain(FAKE_INTACT);
    expect(text).toContain("[REDACTED]");
  });
});
