// The production Slack transport translates domain requests to Fetch and bounded, typed answers.
import type { SlackTransport, WebApiResult } from "../domain/gateway/slack/slack-api.js";

export type SlackFetch = (url: string, init?: RequestInit) => Promise<Response>;

function paramValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
}

/** Slack's read methods require query GET, external-upload setup requires form POST;
 * all other calls retain JSON POST. This HTTP choice stays at the Fetch edge. */
function webApiShape(method: string): "get-query" | "form-post" | "json-post" {
  if (method === "conversations.info" || method === "conversations.history" || method === "conversations.replies") return "get-query";
  if (method === "files.getUploadURLExternal" || method === "files.completeUploadExternal") return "form-post";
  return "json-post";
}

async function boundedBytes(response: Response, maxBytes: number): Promise<{ kind: "bytes"; bytes: Uint8Array } | { kind: "too_large"; length: number }> {
  if (!response.body) return { kind: "bytes", bytes: new Uint8Array() };
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        const ignoreReaderCancelError = (): void => undefined;
        await reader.cancel().catch(ignoreReaderCancelError);
        return { kind: "too_large", length };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "bytes", bytes };
}

export function slackTransportFromFetch(fetchImpl: SlackFetch): SlackTransport {
  return {
    webhook: async (url, payload, signal) => {
      const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal });
      return { ok: response.ok, status: response.status, errorBody: response.ok ? "" : await response.text().catch(() => "") };
    },
    webApi: async (method, token, body, signal): Promise<WebApiResult> => {
      let url = `https://slack.com/api/${method}`;
      let init: RequestInit;
      const shape = webApiShape(method);
      if (shape === "get-query") {
        const query = new URL(url);
        for (const [key, value] of Object.entries(body)) {
          if (value !== undefined && value !== null) query.searchParams.set(key, paramValue(value));
        }
        url = query.toString();
        init = { method: "GET", headers: { authorization: `Bearer ${token}` }, signal };
      } else if (shape === "form-post") {
        const form = new URLSearchParams();
        for (const [key, value] of Object.entries(body)) {
          if (value !== undefined && value !== null) form.set(key, paramValue(value));
        }
        init = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body: form.toString(), signal };
      } else {
        init = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body), signal };
      }
      const response = await fetchImpl(url, init);
      const grantedScopes = (response.headers.get("x-oauth-scopes") ?? "").split(",").map((scope) => scope.trim()).filter(Boolean);
      let json: Record<string, unknown> = {};
      try { json = (await response.json()) as Record<string, unknown>; } catch { /* non-JSON */ }
      const ok = response.ok && json["ok"] === true;
      const retryAfter = Number(response.headers.get("retry-after"));
      const errorText = ok ? undefined : typeof json["error"] === "string" ? json["error"] : json["error"] !== undefined && json["error"] !== null ? paramValue(json["error"]) : `http ${String(response.status)}`;
      return { ok, status: response.status, grantedScopes, json, ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}), error: errorText };
    },
    privateFile: async (url, token, maxBytes, signal) => {
      const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal });
      if (!response.ok) return { kind: "http", status: response.status };
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) return { kind: "html", status: response.status };
      const body = await boundedBytes(response, maxBytes);
      return body.kind === "too_large" ? { kind: "too_large", length: body.length } : { kind: "bytes", bytes: body.bytes };
    },
    upload: async (url, bytes, signal) => {
      const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes), signal });
      return { ok: response.ok, status: response.status };
    },
  };
}

export const slackHttpTransport: SlackTransport = slackTransportFromFetch((url, init) => fetch(url, init));
