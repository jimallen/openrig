import { DIAGNOSTIC_ATTEMPT_HEADER, type ArrivingRequest, type RequestPhaseObserver } from "../domain/request-phase-observer.js";

// The Node HTTP edge of RequestPhaseObserver (workspaces-egy6.2): the one place Node's request and response, their fields and their
// events are read. The observer is driven through its own ArrivingRequest, in the domain's words; this file translates.

interface NodeRequestLike {
  method?: string; url?: string; rawHeaders?: readonly string[];
  once(event: "aborted", listener: () => void): unknown;
  removeListener(event: "aborted", listener: () => void): unknown;
}
interface NodeResponseLike {
  statusCode: number; headersSent: boolean; writableFinished: boolean;
  once(event: "finish" | "close", listener: () => void): unknown;
  removeListener(event: "finish" | "close", listener: () => void): unknown;
}

const requestHandles: WeakMap<object, object> = new WeakMap();

/** The framework edge can correlate a request, without giving the observer the request itself. */
export function requestPhaseHandleFor(request: object): object | undefined {
  return requestHandles.get(request);
}

function diagnosticHeaders(rawHeaders: readonly string[]): (readonly [string, string])[] {
  const pairs: (readonly [string, string])[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    if (typeof name === "string" && name.toLowerCase() === DIAGNOSTIC_ATTEMPT_HEADER) pairs.push([name, rawHeaders[i + 1] ?? ""]);
  }
  return pairs;
}

/** What Node's request and response look like to the observer, or undefined when they are not what the Node server hands a listener. */
export function arrivalOfNodeRequest(input: unknown, output: unknown): ArrivingRequest | undefined {
  const request = input as NodeRequestLike, response = output as NodeResponseLike;
  if (!Array.isArray(request.rawHeaders)) return undefined;
  const handle = Object.freeze({});
  requestHandles.set(request, handle);
  return {
    method: request.method, url: request.url, headers: diagnosticHeaders(request.rawHeaders), handle,
    responseState: () => ({ status: response.statusCode, headSent: response.headersSent, fullyWritten: response.writableFinished }),
    watch: (lifecycle) => {
      const finish = () => { lifecycle.responseCompleted(); };
      const close = () => { lifecycle.responseEnded(); };
      const aborted = () => { lifecycle.abandoned(); };
      response.once("finish", finish); response.once("close", close); request.once("aborted", aborted);
      return () => { request.removeListener("aborted", aborted); response.removeListener("finish", finish); response.removeListener("close", close); };
    },
  };
}

/** The listener the daemon's HTTP servers register ahead of the framework; observation never changes the request. */
export function nodeRequestListener(observer: RequestPhaseObserver): (request: unknown, response: unknown) => void {
  return (request, response) => {
    const arrival = arrivalOfNodeRequest(request, response);
    if (arrival) observer.observeArrival(arrival);
  };
}
