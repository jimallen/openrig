import type { ArrivingRequest, RequestPhaseObserver } from "../domain/request-phase-observer.js";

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

function headerPairs(rawHeaders: readonly string[]): Array<readonly [string, string]> {
  const pairs: Array<readonly [string, string]> = [];
  for (let i = 0; i < rawHeaders.length; i += 2) pairs.push([rawHeaders[i] ?? "", rawHeaders[i + 1] ?? ""]);
  return pairs;
}

/** What Node's request and response look like to the observer, or undefined when they are not what the Node server hands a listener. */
export function arrivalOfNodeRequest(input: unknown, output: unknown): ArrivingRequest | undefined {
  const request = input as NodeRequestLike, response = output as NodeResponseLike;
  if (!Array.isArray(request.rawHeaders)) return undefined;
  return {
    method: request.method, url: request.url, headers: headerPairs(request.rawHeaders), handle: request,
    responseState: () => ({ status: response.statusCode, headSent: response.headersSent, fullyWritten: response.writableFinished }),
    watch: (lifecycle) => {
      const finish = () => lifecycle.responseCompleted();
      const close = () => lifecycle.responseEnded();
      const aborted = () => lifecycle.abandoned();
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
