import { httpGetForHost } from "../host-registry-transport.js";
import { guidedRedirectPolicy, safeCredentialFetch } from "@openrig/daemon/credential-transport";
import { publicHostEntry, redactHostUrlInText } from "@openrig/daemon/host-url-display";
// OPR.0.4.4.13 — the host-registry verbs (add / list / doctor — arch
// R13-2a: no edit/remove/tunnel/bootstrap verbs; hand-editing hosts.yaml
// remains the path for exotica; the bootstrap ships as script + runbook).
// OPR.0.4.6.MH1 FR-1 extends the family with `select` — the persisted
// host-selection pointer (kubectl current-context shape). The pointer
// lives in the config twins as `host.selected`; this verb is a THIN
// CLIENT of the daemon config write (one write path for CLI+UI
// convergence, arch ruling); reads resolve from the local ConfigStore
// (env > file > default — zero new daemon lookups on read paths).
//
// Since workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet") a host is
// added by its URL alone: no bearer pointer, no pairing, no token file.

import { Command } from "commander";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { addHostEntry, defaultHostRegistryPath, displayHostUrl, loadHostRegistry, hostDisplayTarget, resolveHost, type HostEntry } from "../host-registry.js";
import { runCrossHostCommand, type CrossHostResult } from "../cross-host-executor.js";
import { recordHostObservation, loadHostBindings, describeBindingConflict, defaultHostBindingsPath, type HostObservationOutcome } from "../host-bindings.js";
import { DaemonClient, DaemonConnectionError } from "../client.js";
import { asPlainRecord, printJsonRefusal, printRefusalHint, refusalHintLine, reportGuidedRedirect, stripRefusalHintPrefix } from "../daemon-refusal.js";
import { readOwnHostName, readSelectedHost } from "../host-selection.js";
import { setOff, shellWord } from "@openrig/daemon/command-text";
import { renderDaemonTransportError } from "../cli-error.js";
import { bindHealthOf, loopbackOnlyWarning, type DaemonBindHealth } from "../daemon-listening.js";
import { getDaemonStatus, getDaemonUrl } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";

// ---------------------------------------------------------------------------
// rig host doctor — stepwise, honest, three-valued (FR-1 + FR-2).
// ---------------------------------------------------------------------------

export type CheckStatus = "pass" | "fail" | "unknown";

export interface CheckRow {
  step: string;
  status: CheckStatus;
  detail: string;
  /** Actionable next step; REQUIRED for fail, encouraged for unknown. */
  fix?: string;
}

export interface DoctorDeps {
  run: (host: HostEntry, argv: readonly string[]) => Promise<CrossHostResult>;
  httpGet: (url: string, headers?: Record<string, string>) => Promise<{ status: number; body: string }>;
  /** TCP connect probe: "open" (connected) | "closed" (refused/filtered/timeout) | "unknown" (probe itself failed). */
  tcpProbe: (target: string, port: number, timeoutMs: number) => Promise<"open" | "closed" | "unknown">;
  /** Slice 14 Source-1: record an observed `/healthz` selfHostId for a registry alias in the learned
   *  sidecar (TOFU + loud-conflict). Optional so existing fixtures keep compiling AND unit runs never
   *  write the real sidecar — absent means learning is skipped, which is the fail-open contract. */
  learnHostBinding?: (alias: string, observedHostId: string) => HostObservationOutcome;
  /** workspaces-annq: this host's own daemon's /healthz `bind` block, or null when no daemon runs or it does not answer. Optional so
   *  existing fixtures keep compiling; absent means the loopback-only warning is skipped. */
  ownDaemonBind?: () => Promise<DaemonBindHealth | null>;
}

function nestedBoolean(obj: unknown, path: readonly string[]): boolean | undefined {
  let cur: unknown = obj;
  for (const part of path) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === "boolean" ? cur : undefined;
}

function tailscaleRunSshFromPrefs(text: string): boolean | undefined {
  if (!text.trim().startsWith("{")) return undefined;
  const parsed = JSON.parse(text) as unknown;
  return nestedBoolean(parsed, ["RunSSH"])
    ?? nestedBoolean(parsed, ["Prefs", "RunSSH"])
    ?? nestedBoolean(parsed, ["CurrentProfile", "RunSSH"]);
}

function defaultDoctorDeps(): DoctorDeps {
  return {
    run: (host, argv) => runCrossHostCommand(host, argv),
    httpGet: async (url, headers) => {
      const res = await safeCredentialFetch(fetch, undefined, {
        trustLoopback: true,
        redirectPolicy: guidedRedirectPolicy,
      })(url, { ...(headers !== undefined ? { headers } : {}), signal: AbortSignal.timeout(10_000) });
      return { status: res.status, body: await res.text() };
    },
    tcpProbe: (target, port, timeoutMs) =>
      new Promise((resolve) => {
        const sock = connect({ host: target, port, timeout: timeoutMs });
        sock.on("connect", () => { sock.destroy(); resolve("open"); });
        sock.on("timeout", () => { sock.destroy(); resolve("closed"); });
        sock.on("error", () => { sock.destroy(); resolve("closed"); });
      }),
    learnHostBinding: (alias, observedHostId) => recordHostObservation({ alias, observedHostId }),
    ownDaemonBind: async () => {
      try {
        const status = await getDaemonStatus(realDeps());
        if (status.state !== "running") return null;
        const base = getDaemonUrl(status);
        const res = await new DaemonClient(base).homeFetch()(`${base}/healthz`, { signal: AbortSignal.timeout(2_000) }); // workspaces-8m9u + workspaces-ob79.12: one chokepoint; default guidedRedirectPolicy refuses guided redirects
        return res.ok ? bindHealthOf(await res.json()) : null;
      } catch {
        return null;
      }
    },
  };
}

/** FR-1 doctor legs — each failing step maps to a DISTINCT actionable error:
 *  "SSH works but daemon is down" ≠ "daemon works but registry is wrong" ≠
 *  "remote rig binary missing/old". */
/** OPR.0.4.6.MH1 FR-3 — the coarse ls status word: a BOUNDED tcp dial
 *  against the host's transport endpoint (ssh: target:22; http: the
 *  URL's host:port). Coarse by design (the kubectl STATUS / docker
 *  context ls precedent): reachable | unreachable | unknown — never a
 *  hang (hard timeout), never a guess (dial failure = unreachable,
 *  probe error/unparseable endpoint = unknown). */
export async function probeHostStatus(
  host: HostEntry,
  tcpProbe: DoctorDeps["tcpProbe"],
  timeoutMs = 1500,
): Promise<"reachable" | "unreachable" | "unknown"> {
  try {
    let target: string;
    let port: number;
    if (host.transport === "ssh") {
      target = host.target;
      port = 22;
    } else {
      const u = new URL(host.url);
      target = u.hostname.replace(/^\[|\]$/g, "");
      port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    }
    const r = await tcpProbe(target, port, timeoutMs);
    return r === "open" ? "reachable" : r === "closed" ? "unreachable" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function doctorLegs(
  host: HostEntry,
  deps: DoctorDeps,
  onHealthRefusal?: (body: Record<string, unknown>) => void,
): Promise<CheckRow[]> {
  const rows: CheckRow[] = [];

  if (host.transport === "ssh") {
    const reach = await deps.run(host, ["true"]);
    if (!reach.ok && (reach.failedStep === "ssh-unreachable" || reach.failedStep === "permission-gate")) {
      rows.push({
        step: "transport-reachability",
        status: "fail",
        detail: `ssh to ${host.target} failed (${reach.failedStep}): ${reach.sshStderr.trim()}`,
        fix: reach.failedStep === "permission-gate"
          ? "SSH auth/permission gate — check the key, agent, and remote authorized_keys"
          : "verify the ssh target/alias, tailnet connectivity, and that sshd is running",
      });
      return rows; // later legs are meaningless without the shell
    }
    rows.push({ step: "transport-reachability", status: "pass", detail: `ssh to ${host.target} ok` });

    const version = await deps.run(host, ["rig", "--version"]);
    if (!version.ok) {
      rows.push({
        step: "remote-rig-binary",
        status: "fail",
        detail: "reached the remote shell, but `rig --version` failed — remote rig binary missing or broken",
        fix: "install the published artifact on the host: (umask 022 && npm install -g @openrig/cli), or the OpenRig repository's scripts/install.sh (see the product-factory runbook)",
      });
      return rows;
    }
    rows.push({ step: "remote-rig-binary", status: "pass", detail: `remote rig ${version.stdout.trim() || "(version unreadable)"}` });

    const daemon = await deps.run(host, ["rig", "daemon", "status"]);
    const daemonUp = daemon.ok && /^Daemon running\b/im.test(daemon.stdout)
      && !/\bUNHEALTHY\b/i.test(daemon.stdout);
    if (daemonUp) {
      rows.push({ step: "remote-daemon-health", status: "pass", detail: "remote daemon reports running" });
    } else if (!daemon.ok || /\bUNVERIFIED\b/i.test(daemon.stdout)) {
      rows.push({
        step: "remote-daemon-health",
        status: "unknown",
        detail: "remote daemon status could not confirm health; SSH reachability alone cannot determine daemon health",
        fix: "on the host: verify with `rig daemon status` and an actual daemon-backed operation such as `rig ps --json`",
      });
      return rows;
    } else if (/\bUNHEALTHY\b/i.test(daemon.stdout)) {
      rows.push({
        step: "remote-daemon-health",
        status: "fail",
        detail: "remote daemon reports a present process but unhealthy control plane",
        fix: "on the host: inspect `rig daemon status` and /healthz; follow the reported recovery guidance",
      });
      return rows;
    } else {
      rows.push({
          step: "remote-daemon-health",
          status: "fail",
          detail: "SSH works and rig is installed, but the remote daemon is not running",
          fix: "on the host: rig daemon start (then re-run doctor)",
      });
    }
    if (!daemonUp) return rows;

    const whoami = await deps.run(host, ["rig", "ps", "--json", "--limit", "5"]);
    let identityOk = false;
    if (whoami.ok) {
      try { identityOk = typeof JSON.parse(whoami.stdout) === "object"; } catch { identityOk = false; }
    }
    rows.push(identityOk
      ? { step: "remote-identity", status: "pass", detail: "remote daemon identity/list resolves (rig ps --json parses)" }
      : {
          step: "remote-identity",
          status: "fail",
          detail: "daemon is up but remote identity/list did not resolve",
          fix: "on the host: check `rig ps --json` directly; the daemon API may be unhealthy even though status says running",
        });
    return rows;
  }

  // http transport
  try {
    const health = await httpGetForHost(deps.httpGet, host, "/healthz");
    if (onHealthRefusal) {
      let parsedHealth: unknown = null;
      try { parsedHealth = JSON.parse(health.body); } catch { /* Older daemons may not return JSON. */ }
      const guidedHint = refusalHintLine(parsedHealth);
      const refusalRecord = guidedHint !== null ? asPlainRecord(parsedHealth) : null;
      if (guidedHint !== null && refusalRecord !== null) {
        onHealthRefusal(refusalRecord);
        rows.push({
          step: "transport-reachability",
          status: "fail",
          detail: `daemon reachable but refused this host (HTTP ${String(health.status)})`,
          fix: stripRefusalHintPrefix(guidedHint),
        });
        return rows;
      }
    }
    if (health.status === 401 || health.status === 403) {
      // workspaces-06u5: the daemon takes a call from a tailnet peer with no token; a refusal here means this host is not one.
      let hint: string | null = null;
      try { hint = refusalHintLine(JSON.parse(health.body)); } catch { /* Older daemons may not return JSON. */ }
      rows.push({ step: "transport-reachability", status: "fail", detail: `daemon reachable but refused this host (HTTP ${String(health.status)})`, fix: hint ? stripRefusalHintPrefix(hint) : "the remote daemon takes calls only from its own host and tailnet peers — reach it over the tailnet (its 100.x address or MagicDNS name)" });
      return rows;
    }
    if (health.status < 200 || health.status >= 300) {
      rows.push({ step: "transport-reachability", status: "fail", detail: `healthz returned HTTP ${String(health.status)}`, fix: "the daemon answered abnormally — check remote daemon logs" });
      return rows;
    }
    rows.push({ step: "transport-reachability", status: "pass", detail: `healthz ok at ${displayHostUrl(host.url)}` });
    rows.push({ step: "remote-daemon-health", status: "pass", detail: "healthz IS the daemon health check on http transport" });
    // Slice 14 Source-1: the healthz body we ALREADY hold carries the peer's selfHostId — record it
    // in the learned sidecar (TOFU first contact; a contradiction surfaces loudly and never
    // overwrites). Exact correlation: we asked THIS entry's URL, so the id is this entry's.
    // Absence (no learner wired, body unparseable, no selfHostId in an older daemon) is fail-open: no row.
    if (deps.learnHostBinding) {
      try {
        const parsed = JSON.parse(health.body) as { selfHostId?: unknown };
        if (typeof parsed.selfHostId === "string" && parsed.selfHostId.length > 0) {
          const obs = deps.learnHostBinding(host.id, parsed.selfHostId);
          rows.push(obs.outcome === "refused"
            ? {
                step: "host-identity-binding",
                status: "fail",
                detail: `host identity '${parsed.selfHostId}' was not recorded: ${obs.message}`,
                fix: `fix ${defaultHostBindingsPath()} as the message says (or delete it to re-learn), then re-run doctor`,
              }
            : obs.outcome === "conflict"
            ? {
                step: "host-identity-binding",
                status: "fail",
                detail: describeBindingConflict(host.id, obs.binding),
                fix: `if the re-key is legitimate, delete the '${host.id}' entry in ${defaultHostBindingsPath()} and re-run doctor to re-learn`,
              }
            : {
                step: "host-identity-binding",
                status: "pass",
                detail: obs.outcome === "bound"
                  ? `learned host identity '${obs.binding.hostId}' (first contact) — reply hints ending @${obs.binding.hostId} now resolve to '${host.id}'`
                  : `host identity '${obs.binding.hostId}' confirmed`,
              });
        }
      } catch {
        // body not JSON — an older or non-daemon endpoint; learning is skipped, nothing breaks.
      }
    }
  } catch (err) {
    rows.push({ step: "transport-reachability", status: "fail", detail: `daemon unreachable at ${displayHostUrl(host.url)}: ${redactHostUrlInText((err as Error).message, host)}`, fix: `check tailnet connectivity and that the remote daemon is running (${setOff("rig daemon start")} on the host)` });
    return rows;
  }
  rows.push({
    step: "remote-rig-binary",
    status: "unknown",
    detail: "not determinable over http transport (no shell)",
    fix: "verify via an ssh-transport entry for this host, or on the host directly: rig --version",
  });
  try {
    const ps = await httpGetForHost(deps.httpGet, host, "/api/ps");
    if (onHealthRefusal) {
      let parsedPs: unknown = null;
      try { parsedPs = JSON.parse(ps.body); } catch { /* non-JSON body */ }
      const guidedPsHint = refusalHintLine(parsedPs);
      const refusalPsRecord = guidedPsHint !== null ? asPlainRecord(parsedPs) : null;
      if (guidedPsHint !== null && refusalPsRecord !== null) {
        onHealthRefusal(refusalPsRecord);
        rows.push({
          step: "remote-identity",
          status: "fail",
          detail: `/api/ps refused this host (HTTP ${String(ps.status)})`,
          fix: stripRefusalHintPrefix(guidedPsHint),
        });
        return rows;
      }
    }
    rows.push(ps.status >= 200 && ps.status < 300
      ? { step: "remote-identity", status: "pass", detail: "daemon API answers (/api/ps)" }
      : { step: "remote-identity", status: "fail", detail: `/api/ps returned HTTP ${String(ps.status)}`, fix: "daemon healthz is up but the API is unhealthy — check remote daemon logs" });
  } catch (err) {
    rows.push({ step: "remote-identity", status: "fail", detail: `/api/ps unreachable: ${redactHostUrlInText((err as Error).message, host)}`, fix: "check remote daemon logs" });
  }
  return rows;
}

/** FR-2 — THE one built-in posture profile (arch R13-2b: a named constant
 *  table, no framework). Every item is three-valued; UNKNOWN is never
 *  smoothed to pass, and every non-pass carries its fix. */
export const POSTURE_PROFILE_ID = "product-factory-vps";

export async function postureCheck(
  host: HostEntry,
  deps: DoctorDeps,
  opts: { publicAddr?: string | undefined } = {},
): Promise<CheckRow[]> {
  if (host.transport !== "ssh") {
    // Posture needs a shell. Report every item unknown — honestly.
    return POSTURE_ITEM_IDS.map((id) => ({
      step: id,
      status: "unknown" as const,
      detail: "posture checks need shell access; this host is registered with http transport",
      fix: "register an ssh-transport entry for this host (or run the checks on the host per the runbook)",
    }));
  }

  const rows: CheckRow[] = [];
  const sh = async (cmd: string) => deps.run(host, ["sh", "-c", cmd]);

  // 1. non-root openrig user
  const idOut = await sh("id -u openrig 2>/dev/null");
  if (idOut.ok && idOut.stdout.trim() !== "") {
    rows.push(idOut.stdout.trim() === "0"
      ? { step: "nonroot-openrig-user", status: "fail", detail: "user 'openrig' resolves to uid 0", fix: "create a non-root openrig user per the runbook" }
      : { step: "nonroot-openrig-user", status: "pass", detail: `user 'openrig' uid ${idOut.stdout.trim()}` });
  } else {
    rows.push({ step: "nonroot-openrig-user", status: "fail", detail: "user 'openrig' does not exist", fix: "adduser openrig + key-only SSH per the runbook" });
  }

  // 2+3. sshd effective config (root SSH off, password auth off)
  const sshd = await sh("sudo -n sshd -T 2>/dev/null || sshd -T 2>/dev/null || true");
  const sshdOut = sshd.ok ? sshd.stdout.toLowerCase() : "";
  const sshdItem = (step: string, key: string, want: string): CheckRow => {
    if (!sshdOut.includes(key)) {
      return { step, status: "unknown", detail: "effective sshd config not readable from this vantage (sshd -T needs root)", fix: "on the host: sudo sshd -T | grep " + key };
    }
    return sshdOut.includes(`${key} ${want}`)
      ? { step, status: "pass", detail: `${key} ${want}` }
      : { step, status: "fail", detail: `sshd -T reports ${key} != ${want}`, fix: `set ${key} ${want} in /etc/ssh/sshd_config.d/99-openrig-hardening.conf and reload sshd` };
  };
  rows.push(sshdItem("root-ssh-disabled", "permitrootlogin", "no"));
  rows.push(sshdItem("key-only-ssh", "passwordauthentication", "no"));

  // 4+5. UFW default-deny + tailnet ingress
  const ufw = await sh("sudo -n ufw status verbose 2>/dev/null || true");
  const ufwOut = ufw.ok ? ufw.stdout.toLowerCase() : "";
  if (ufwOut.trim() === "") {
    const unknownUfw = (step: string): CheckRow => ({ step, status: "unknown", detail: "ufw status not readable from this vantage (needs sudo)", fix: "on the host: sudo ufw status verbose" });
    rows.push(unknownUfw("ufw-default-deny-incoming"));
    rows.push(unknownUfw("tailnet-ingress-allowed"));
  } else {
    rows.push(/default:\s*deny\s*\(incoming/.test(ufwOut)
      ? { step: "ufw-default-deny-incoming", status: "pass", detail: "ufw default deny (incoming)" }
      : { step: "ufw-default-deny-incoming", status: "fail", detail: "ufw incoming default is not deny", fix: "sudo ufw default deny incoming" });
    // R2-B1: mentioning tailscale0 is NOT enough — a DENY on tailscale0
    // must never pass. Pass requires an ALLOW IN rule on the interface.
    const tailnetAllowIn = ufwOut.split("\n").some((line) => line.includes("tailscale0") && /allow\s+in/.test(line));
    if (tailnetAllowIn) {
      rows.push({ step: "tailnet-ingress-allowed", status: "pass", detail: "ufw has an ALLOW IN rule on tailscale0" });
    } else if (ufwOut.includes("tailscale0")) {
      rows.push({ step: "tailnet-ingress-allowed", status: "fail", detail: "tailscale0 appears in ufw rules but with no ALLOW IN rule (deny/other only)", fix: "sudo ufw allow in on tailscale0" });
    } else {
      rows.push({ step: "tailnet-ingress-allowed", status: "fail", detail: "no tailscale0 allow rule found", fix: "sudo ufw allow in on tailscale0" });
    }
  }

  // 6. tailscale flags (no subnet routes / exit node / ts-SSH)
  const ts = await sh("tailscale status --json 2>/dev/null || true");
  const prefs = await sh("tailscale debug prefs --json 2>/dev/null || true");
  let routes: number | undefined;
  let exitNode: boolean | undefined;
  let runSsh: boolean | undefined;
  const unknownReasons: string[] = [];
  try {
    if (ts.ok && ts.stdout.trim().startsWith("{")) {
      const parsed = JSON.parse(ts.stdout) as { Self?: { PrimaryRoutes?: unknown[]; ExitNodeOption?: boolean }; ExitNodeStatus?: unknown };
      routes = parsed.Self?.PrimaryRoutes?.length ?? 0;
      exitNode = (parsed.ExitNodeStatus !== undefined && parsed.ExitNodeStatus !== null) || parsed.Self?.ExitNodeOption === true;
    } else {
      unknownReasons.push("tailscale status unreadable");
    }
  } catch {
    unknownReasons.push("tailscale status did not parse");
  }
  try {
    runSsh = prefs.ok ? tailscaleRunSshFromPrefs(prefs.stdout) : undefined;
    if (runSsh === undefined) unknownReasons.push("tailscale debug prefs unreadable");
  } catch {
    unknownReasons.push("tailscale debug prefs did not parse");
  }
  if ((routes ?? 0) > 0 || exitNode === true || runSsh === true) {
    rows.push({
      step: "tailscale-minimal-trust",
      status: "fail",
      detail: `subnet routes: ${String(routes ?? "unknown")}; exit node in use: ${String(exitNode ?? "unknown")}; Tailscale SSH enabled: ${String(runSsh ?? "unknown")}`,
      fix: "remove advertised routes / exit-node use (tailscale set) and disable Tailscale SSH: tailscale set --ssh=false",
    });
  } else if (routes === 0 && exitNode === false && runSsh === false) {
    rows.push({ step: "tailscale-minimal-trust", status: "pass", detail: "no advertised subnet routes; no exit-node use; Tailscale SSH disabled" });
  } else {
    rows.push({
      step: "tailscale-minimal-trust",
      status: "unknown",
      detail: `tailscale posture not fully determined (${unknownReasons.join("; ")})`,
      fix: "on the host: tailscale status --json && tailscale debug prefs --json; disable Tailscale SSH with tailscale set --ssh=false",
    });
  }

  // 7. daemon bound loopback/tailnet — never public. R2-B1: a SPECIFIC
  // public IP bind must fail exactly like a wildcard — pass is an
  // ALLOWLIST (loopback or the tailnet CGNAT range 100.64.0.0/10), never
  // "not wildcard".
  const ss = await sh("ss -tln 2>/dev/null | grep ':7433' || true");
  const ssOut = ss.ok ? ss.stdout : "";
  const listenAddrs = ssOut
    .split("\n")
    .map((line) => (/(\S+):7433\b/.exec(line))?.[1])
    .filter((a): a is string => a !== undefined);
  if (listenAddrs.length === 0) {
    rows.push({ step: "daemon-bind-not-public", status: "unknown", detail: "no listener on :7433 observed (daemon may be down)", fix: "start the daemon, then re-check: ss -tln | grep 7433" });
  } else {
    const isLoopbackOrTailnet = (addr: string): boolean => {
      const a = addr.replace(/^\[|\]$/g, "");
      if (a.startsWith("127.") || a === "::1") return true;
      const m = /^100\.(\d+)\./.exec(a);
      return m !== null && Number(m[1]) >= 64 && Number(m[1]) <= 127;
    };
    const offending = listenAddrs.filter((a) => !isLoopbackOrTailnet(a));
    rows.push(offending.length === 0
      ? { step: "daemon-bind-not-public", status: "pass", detail: `listener(s) bound loopback/tailnet only: ${listenAddrs.join(", ")}` }
      : { step: "daemon-bind-not-public", status: "fail", detail: `daemon listens on a non-loopback/non-tailnet address: ${offending.join(", ")}`, fix: "bind the daemon to loopback/tailnet only (OPENRIG daemon host config); never expose :7433 publicly" });
  }

  // 8+9. public reachability probes — only meaningful with a known PUBLIC address.
  if (opts.publicAddr) {
    for (const [step, port] of [["public-daemon-port-unreachable", 7433], ["public-ssh-unreachable-or-accepted", 22]] as const) {
      const probe = await deps.tcpProbe(opts.publicAddr, port, 5000);
      rows.push(probe === "open"
        ? { step, status: "fail", detail: `${opts.publicAddr}:${String(port)} is publicly reachable`, fix: "remove the public allow rule / firewall the port (the smoke-test hardening bar: public :22/:7433 time out)" }
        : { step, status: "pass", detail: `${opts.publicAddr}:${String(port)} not reachable (${probe})` });
    }
  } else {
    const unknownProbe = (step: string, port: number): CheckRow => ({
      step, status: "unknown",
      detail: `public reachability of :${String(port)} not probed (no public address known — the registry target may be a tailnet alias)`,
      fix: `re-run with --public-addr <ip> to probe from this vantage`,
    });
    rows.push(unknownProbe("public-daemon-port-unreachable", 7433));
    rows.push(unknownProbe("public-ssh-unreachable-or-accepted", 22));
  }

  return rows;
}

export const POSTURE_ITEM_IDS = [
  "nonroot-openrig-user",
  "root-ssh-disabled",
  "key-only-ssh",
  "ufw-default-deny-incoming",
  "tailnet-ingress-allowed",
  "tailscale-minimal-trust",
  "daemon-bind-not-public",
  "public-daemon-port-unreachable",
  "public-ssh-unreachable-or-accepted",
] as const;

function renderRows(rows: CheckRow[], json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(rows));
    return;
  }
  const glyph = { pass: "✓", fail: "✗", unknown: "?" } as const;
  for (const r of rows) {
    console.log(`${glyph[r.status]} ${r.step}: ${r.detail}${r.fix ? `\n    fix: ${r.fix}` : ""}`);
  }
}

function authPointer(h: HostEntry): string {
  if (h.transport === "ssh") return "ssh-key";
  // workspaces-06u5: an http host is trusted by its tailnet address; there is no token to point at.
  return "tailnet";
}

export function hostCommand(doctorDepsOverride?: DoctorDeps): Command {
  const cmd = new Command("host").description("Manage the multi-host registry (~/.openrig/hosts.yaml)");

  cmd
    .command("add")
    .description("Add a host entry (validated with the registry loader's own rules)")
    .requiredOption("--id <id>", "Unique host id")
    .requiredOption("--transport <transport>", "ssh or http")
    .option("--target <target>", "SSH target (DNS name, ssh-config alias, or IP) — ssh transport")
    .option("--user <user>", "SSH user — ssh transport")
    .option("--url <url>", "Remote daemon base URL — http transport")
    .option("--notes <text>", "Free-form operator note")
    .option("--json", "JSON output")
    .action((opts: { id: string; transport: string; target?: string; user?: string; url?: string; notes?: string; json?: boolean }) => {
      const rawEntry: Record<string, unknown> = { id: opts.id, transport: opts.transport };
      if (opts.target !== undefined) rawEntry["target"] = opts.target;
      if (opts.user !== undefined) rawEntry["user"] = opts.user;
      if (opts.url !== undefined) rawEntry["url"] = opts.url;
      if (opts.notes !== undefined) rawEntry["notes"] = opts.notes;

      const res = addHostEntry(rawEntry);
      if (!res.ok) {
        console.error(res.error);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, path: res.path, entry: publicHostEntry(res.entry) }));
        return;
      }
      console.log(`Added host '${res.entry.id}' (${res.entry.transport}) to ${res.path}`);
      console.log(`Verify it: rig host doctor ${res.entry.id}`);
    });

  cmd
    .command("select")
    .description("Select which host you are viewing/acting on (persisted; 'local' returns to this host)")
    .argument("<id>", "A registered host id, or 'local'")
    .option("--json", "JSON output")
    .action(async (id: string, opts: { json?: boolean }) => {
      // Validate BEFORE persisting: 'local' is always legal; anything
      // else must be a registered host id.
      if (id !== "local") {
        const registryPath = defaultHostRegistryPath();
        const loaded = existsSync(registryPath) ? loadHostRegistry(registryPath) : null;
        if (!loaded || !loaded.ok) {
          console.error(
            loaded
              ? loaded.error
              : `cannot select '${id}': no hosts registered (no registry at ${registryPath}). Add one first: rig host add --id <id> --transport <ssh|http> ...`,
          );
          process.exitCode = 1;
          return;
        }
        const ids = loaded.registry.hosts.map((h) => h.id);
        if (!ids.includes(id)) {
          console.error(
            `cannot select '${id}': not a registered host id. Registered: ${ids.length > 0 ? ids.join(", ") : "(none)"}. Add it first: ${setOff(`rig host add --id ${shellWord(id)} --transport <ssh|http> ...`)} (or select 'local').`,
          );
          process.exitCode = 1;
          return;
        }
      }
      // ONE write path: the daemon config write (the CLI is a thin
      // client — arch FR-1 ruling). Daemon-down surfaces the existing
      // structured connection error (trade named in the PRD).
      const client = new DaemonClient();
      let res: { status: number; data: { ok?: boolean; error?: string } | null | undefined };
      try {
        res = await client.post<{ ok?: boolean; error?: string } | null | undefined>(
          `/api/config/${encodeURIComponent("host.selected")}`,
          { value: id },
        );
      } catch (err) {
        // Daemon down: the existing structured connection error, named
        // trade in the PRD (selection writes need the local daemon up).
        // workspaces-o9o.169: the shared transport-error renderer tells a refused connection (not delivered) from a lost
        // reply (UNKNOWN), and names this exact re-read.
        if (err instanceof DaemonConnectionError) {
          err.recheck = "rig config get host.selected --show-source";
          renderDaemonTransportError(err, { out: (l) => { console.log(l); }, err: (l) => { console.error(l); }, json: Boolean(opts.json) });
          process.exitCode = 1;
          return;
        }
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (res.status !== 200 || res.data?.error || refusalHintLine(res.data) !== null) {
        console.error(res.data?.error ?? `daemon config write failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, selected: id }));
        return;
      }
      console.log(id === "local" ? "Selected host: local (this host)" : `Selected host: ${id}`);
      console.log(id === "local" ? "Commands run against this host." : `Flagless commands that support --host now run against '${id}'. Return with: rig host select local`);
    });

  cmd
    .command("rename")
    .description("Rename THIS host's display name (renders in dashboard, explorer, ls, whoami)")
    .argument("<name>", 'The new display name, e.g. "Mac mini 2"')
    .option("--json", "JSON output")
    .action(async (name: string, opts: { json?: boolean }) => {
      // OPR.0.4.6.MH1 FR-4 — one stored name (the settings twins, arch
      // Ruling 1), one write path (the daemon config write, same as
      // select). The name is free text; only emptiness is rejected.
      const trimmed = name.trim();
      if (!trimmed) {
        console.error("host name must not be empty");
        process.exitCode = 1;
        return;
      }
      const client = new DaemonClient();
      let res: { status: number; data: { ok?: boolean; error?: string } | null | undefined };
      try {
        res = await client.post<{ ok?: boolean; error?: string } | null | undefined>(
          `/api/config/${encodeURIComponent("host.name")}`,
          { value: trimmed },
        );
      } catch (err) {
        // workspaces-o9o.169: as select, with this key's re-read.
        if (err instanceof DaemonConnectionError) {
          err.recheck = "rig config get host.name --show-source";
          renderDaemonTransportError(err, { out: (l) => { console.log(l); }, err: (l) => { console.error(l); }, json: Boolean(opts.json) });
          process.exitCode = 1;
          return;
        }
        console.error((err as Error).message);
        process.exitCode = 1;
        return;
      }
      if (reportGuidedRedirect(res, Boolean(opts.json))) return;
      if (opts.json && printJsonRefusal(res.data)) return;
      if (res.status !== 200 || res.data?.error || refusalHintLine(res.data) !== null) {
        console.error(res.data?.error ?? `daemon config write failed (HTTP ${String(res.status)})`);
        printRefusalHint(res.data);
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, name: trimmed }));
        return;
      }
      console.log(`This host is now named: ${trimmed}`);
    });

  cmd
    .command("list")
    // OPR.0.4.6.MH1 QA fixback: the PRD/proof contract spells the verb
    // `rig host ls` (FR-3); `list` stays the canonical name, `ls` is the
    // contract-required alias (same action, same --json).
    .alias("ls")
    .description("List registered hosts w/ status + selected marker (config pointers only — never secret values)")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      const registryPath = defaultHostRegistryPath();
      if (!existsSync(registryPath)) {
        if (opts.json) {
          console.log(JSON.stringify([]));
          return;
        }
        console.log(`No hosts registered in ${registryPath}. Add one by its address: rig host add --id <id> --transport http --url <url> (or --transport ssh --target <target>)`);
        return;
      }
      const loaded = loadHostRegistry(registryPath);
      if (!loaded.ok) {
        console.error(loaded.error);
        process.exitCode = 1;
        return;
      }
      // OPR.0.4.6.MH1 FR-1/FR-3: selected marker (local ConfigStore read —
      // env > file > default; zero daemon dependency) + a bounded status
      // probe per host (parallel; hard per-host timeout — never a hang).
      const selected = readSelectedHost();
      const probeDeps: DoctorDeps = doctorDepsOverride ?? defaultDoctorDeps();
      const statuses = await Promise.all(
        loaded.registry.hosts.map((h) => probeHostStatus(h, probeDeps.tcpProbe)),
      );
      if (opts.json) {
        // Entries as validated (since workspaces-06u5 they carry no bearer pointer).
        // ADDITIVE ONLY (the shipped bare-array shape is a contract —
        // pre-MH1 consumers keep working): each row gains `selected` +
        // `status`; the scriptable selection pointer is the true row (or
        // `rig config get host.selected`).
        // Slice 14: `hostId` rides through the spread when present, but ABSENT-as-missing-key makes
        // "never learned this peer's identity" indistinguishable from a consumer that forgot to
        // look. Emit it explicitly as null so unbound is a value, not an absence. `learnedHostId`
        // (the Source-1 sidecar binding) and `idChanged` (a recorded contradiction) are additive keys.
        const jsonBindings = loadHostBindings().bindings;
        console.log(JSON.stringify(loaded.registry.hosts.map((h, i) => ({
          ...publicHostEntry(h),
          hostId: h.hostId ?? null,
          learnedHostId: jsonBindings[h.id]?.hostId ?? null,
          idChanged: Boolean(jsonBindings[h.id]?.conflict),
          selected: h.id === selected,
          status: statuses[i],
        }))));
        return;
      }
      if (loaded.registry.hosts.length === 0) {
        console.log(`No hosts registered in ${registryPath}. Add one by its address: rig host add --id <id> --transport http --url <url> (or --transport ssh --target <target>)`);
        return;
      }
      // OPR.0.4.6.MH1 FR-4: the own-host name renders here when RENAMED;
      // unnamed (default "localhost") keeps today's output byte-identical
      // (the FR-4 zero-regression AC). Scriptable read: rig config get
      // host.name — the --json array stays registry rows only (shipped
      // bare-array contract).
      const ownName = readOwnHostName();
      if (ownName !== "localhost") {
        console.log(`This host: ${ownName}\n`);
      }
      // workspaces-annq: a loopback-only daemon here is unreachable from every host listed below; say so before the table.
      const ownWarning = loopbackOnlyWarning(await (probeDeps.ownDaemonBind?.() ?? Promise.resolve(null)));
      if (ownWarning) console.log(`${ownWarning}\n`);
      const pad = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s.padEnd(n));
      const bindings = loadHostBindings().bindings;
      console.log(`${pad("", 2)}${pad("ID", 20)} ${pad("HOST-ID", 18)} ${pad("TRANSPORT", 10)} ${pad("TARGET", 30)} ${pad("STATUS", 12)} ${pad("AUTH", 24)} NOTES`);
      for (const [i, h] of loaded.registry.hosts.entries()) {
        const marker = h.id === selected ? "* " : "  ";
        // "unbound" is the whole point of the column: an operator can SEE which entries have never
        // learned their peer's self-id, instead of finding out when a cross-machine message fails.
        // Registry-declared hostId outranks the sidecar-learned binding; a recorded contradiction
        // flags the cell and prints its full story under the table (loud, never silent).
        const binding = bindings[h.id];
        const effectiveId = h.hostId ?? binding?.hostId ?? "unbound";
        const cell = binding?.conflict ? `${effectiveId} id-changed!` : effectiveId;
        const hostStatus = statuses[i];
        if (hostStatus === undefined) {
          throw new Error(`Missing probed status for host '${h.id}' at index ${String(i)}.`);
        }
        console.log(`${marker}${pad(h.id, 20)} ${pad(cell, 18)} ${pad(h.transport, 10)} ${pad(hostDisplayTarget(h), 30)} ${pad(hostStatus, 12)} ${pad(authPointer(h), 24)} ${h.notes ?? "—"}`);
      }
      for (const h of loaded.registry.hosts) {
        const binding = bindings[h.id];
        if (binding?.conflict) console.log(`\n! ${describeBindingConflict(h.id, binding)}`);
      }
      if (selected !== "local") {
        console.log(`\nSelected host: ${selected} (return with: rig host select local)`);
      }
    });

  cmd
    .command("doctor")
    .description("Stepwise host verification (+ --posture for the product-factory-vps baseline)")
    .argument("<id>", "Registered host id")
    .option("--posture <profile>", `Run the posture baseline (only built-in profile: ${POSTURE_PROFILE_ID})`)
    .option("--public-addr <ip>", "Public address for the outside-vantage reachability probes (posture items 8-9)")
    .option("--json", "JSON output")
    .action(async (id: string, opts: { posture?: string; publicAddr?: string; json?: boolean }) => {
      const deps: DoctorDeps = doctorDepsOverride ?? defaultDoctorDeps();
      const loaded = loadHostRegistry();
      if (!loaded.ok) {
        console.error(loaded.error);
        process.exitCode = 1;
        return;
      }
      const resolved = resolveHost(loaded.registry, id);
      if (!resolved.ok) {
        // The DISTINCT "registry is wrong" error class.
        console.error(`registry: ${resolved.error}`);
        process.exitCode = 1;
        return;
      }
      if (opts.posture !== undefined && opts.posture !== POSTURE_PROFILE_ID) {
        console.error(`unknown posture profile '${opts.posture}'. The only built-in profile is: ${POSTURE_PROFILE_ID}`);
        process.exitCode = 1;
        return;
      }

      const refusalState: { body: Record<string, unknown> | null } = { body: null };
      const rows = await doctorLegs(resolved.host, deps, (body) => { refusalState.body = body; });
      if (opts.json && refusalState.body !== null && printJsonRefusal(refusalState.body, { rows })) return;
      if (opts.posture) {
        rows.push(...await postureCheck(resolved.host, deps, { publicAddr: opts.publicAddr }));
      }
      renderRows(rows, opts.json);
      if (!opts.json && refusalState.body !== null) {
        printRefusalHint(refusalState.body);
        process.exitCode = 1;
        return;
      }
      if (rows.some((r) => r.status === "fail")) process.exitCode = 1;
      const unknowns = rows.filter((r) => r.status === "unknown").length;
      if (!opts.json && unknowns > 0) {
        console.log(`${String(unknowns)} item${unknowns === 1 ? "" : "s"} UNKNOWN — unknown is not pass; see the fix lines to verify.`);
      }
    });

  return cmd;
}
