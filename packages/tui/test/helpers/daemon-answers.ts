/**
 * workspaces-2avb: a test-only answer server for the real-TUI harness. A real-TUI row could not make the daemon give a chosen answer
 * (a malformed, refused or guided reply, or none at all), so the TUI's handling of daemon answers could not be checked end to end.
 *
 * The server listens on loopback only, on a port of its own, in front of the harness's private daemon. For each route the caller lists,
 * it gives the listed answer and never forwards the request. Every other request goes to the private daemon unchanged: the method, the
 * path with its query, the headers (only Host is rewritten) and the body, and the daemon's answer comes back as it was, streamed. It adds
 * no proxy header: the daemon trusts this connection because it comes from loopback, as the TUI's own does. An upgrade request (a
 * terminal or socket attach) is not forwarded: its connection is closed.
 *
 * The answers are a closed shape, checked before anything starts (checkDaemonAnswers): a route is a method and an exact path, and an
 * answer is a status with a text body, or "no-answer" (the connection is closed with nothing written).
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What the answer server gives for one route instead of the daemon: a status and a text body, or "no-answer" (the connection is closed
 *  with nothing written, as a daemon that never answers would leave it). */
export type DaemonAnswer = { readonly status: number; readonly body: string; readonly contentType?: string } | "no-answer";

/** A route the answer server takes over: a method and the exact path, without its query (`GET /api/rigs/summary`). */
export const ANSWER_ROUTE: RegExp = /^(GET|POST|PUT|PATCH|DELETE) \/[^\s?#]*$/;
/** An answer body is a few lines of fixture text; anything bigger is not one. */
export const ANSWER_BODY_MAX_BYTES = 65_536;
const ANSWER_KEYS = new Set(["status", "body", "contentType"]);

export class DaemonAnswersRefused extends Error {}

/** The answers, refused (DaemonAnswersRefused) unless there is at least one, every route matches ANSWER_ROUTE and every answer is
 *  "no-answer" or exactly { status (an integer from 100 to 599), body (text within ANSWER_BODY_MAX_BYTES), contentType (one line of text, optional) }. */
export function checkDaemonAnswers(answers: unknown): ReadonlyMap<string, DaemonAnswer> {
  const refuse = (why: string): never => { throw new DaemonAnswersRefused(`tui harness: refused: daemonAnswers: ${why}`); };
  if (typeof answers !== "object" || answers === null || Array.isArray(answers)) return refuse("not a map of route to answer");
  const out: Map<string, DaemonAnswer> = new Map();
  for (const [route, answer] of Object.entries(answers as Record<string, unknown>)) {
    if (!ANSWER_ROUTE.test(route)) refuse(`${JSON.stringify(route)} is not a route (a method and an exact path without a query, such as "GET /api/rigs/summary")`);
    if (answer === "no-answer") { out.set(route, answer); continue; }
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return refuse(`${route}: the answer is not "no-answer" or { status, body }`);
    const a = answer as Record<string, unknown>;
    for (const k of Object.keys(a)) if (!ANSWER_KEYS.has(k)) refuse(`${route}: unknown answer key ${k}`);
    const { status, body, contentType } = a;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) refuse(`${route}: status ${JSON.stringify(status)} is not an HTTP status`);
    if (typeof body !== "string") return refuse(`${route}: the body is not text`);
    if (Buffer.byteLength(body) > ANSWER_BODY_MAX_BYTES) refuse(`${route}: the body is over ${String(ANSWER_BODY_MAX_BYTES)} bytes`);
    if (contentType !== undefined && (typeof contentType !== "string" || contentType === "" || /[\r\n]/.test(contentType))) refuse(`${route}: contentType is not one line of text`);
    out.set(route, { status: status as number, body, ...(typeof contentType === "string" ? { contentType } : {}) });
  }
  if (out.size === 0) refuse("no route is listed");
  return out;
}

export interface DaemonAnswerServer {
  /** The server's URL (http://127.0.0.1:<port>): what the TUI is given as its daemon. */
  readonly url: string;
  /** How many requests the server has answered for `route` itself (never forwarded): what a row checks to show its answer was asked for. */
  served(route: string): number;
  /** How many requests for `route` the server has forwarded to the daemon: what a row checks to show a client reached the server. */
  forwarded(route: string): number;
  /** Replace one preconfigured answer, with the same validation as the initial fixture. */
  setAnswer(route: string, answer: DaemonAnswer): void;
  /** All served and forwarded HTTP requests seen by this private server. */
  total(): number;
  /** Closes the server and every connection it holds. Idempotent. */
  close(): Promise<void>;
}

/** Starts the answer server on loopback in front of `upstream` (the private daemon's URL, http on loopback). */
export async function startDaemonAnswerServer(answers: ReadonlyMap<string, DaemonAnswer>, upstream: string): Promise<DaemonAnswerServer> {
  const target = new URL(upstream);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") throw new DaemonAnswersRefused(`tui harness: refused: the answer server forwards only to a loopback http daemon, not ${upstream}`);
  const currentAnswers = new Map(answers);
  const counts: Map<string, number> = new Map();
  const passed: Map<string, number> = new Map();
  const forward = (req: IncomingMessage, res: ServerResponse): void => {
    const headers = { ...req.headers, host: target.host };
    const out = request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers);
      answer.pipe(res);
    });
    // A daemon that fails mid-answer leaves the TUI's connection closed, never a made-up answer.
    out.on("error", () => { res.destroy(); });
    req.pipe(out);
  };
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://answer.invalid").pathname;
    const route = `${req.method ?? ""} ${path}`;
    const answer = currentAnswers.get(route);
    if (answer === undefined) { passed.set(route, (passed.get(route) ?? 0) + 1); forward(req, res); return; }
    counts.set(route, (counts.get(route) ?? 0) + 1);
    if (answer === "no-answer") { req.socket.destroy(); return; }
    res.writeHead(answer.status, { "content-type": answer.contentType ?? "application/json", "cache-control": "no-store" });
    res.end(answer.body);
  });
  server.on("upgrade", (_req: IncomingMessage, socket: { destroy(): void }) => { socket.destroy(); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  let closed: Promise<void> | null = null;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    served: (route) => counts.get(route) ?? 0,
    forwarded: (route) => passed.get(route) ?? 0,
    total: () => [...counts.values(), ...passed.values()].reduce((sum, count) => sum + count, 0),
    setAnswer: (route, answer) => {
      if (!currentAnswers.has(route)) throw new DaemonAnswersRefused(`tui harness: refused: daemonAnswers: ${route} was not preconfigured`);
      const checked = checkDaemonAnswers({ [route]: answer });
      const validated = checked.get(route);
      if (validated === undefined) throw new DaemonAnswersRefused(`tui harness: refused: daemonAnswers: ${route} missing after validation`);
      currentAnswers.set(route, validated);
    },
    close: () => {
      closed ??= new Promise<void>((resolve) => {
        server.close(() => { resolve(); });
        server.closeAllConnections();
      });
      return closed;
    },
  };
}
