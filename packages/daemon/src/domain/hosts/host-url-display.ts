/** Display the host URL without userinfo, preserving ordinary URL text. */
export function displayHostUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (!url.host && rawUrl.includes("@")) return "[redacted host URL]";
    if (!url.username && !url.password && !/^[a-z][a-z\d+.-]*:\/\/[^/?#]*@/i.test(rawUrl)) return rawUrl;
    url.username = "";
    url.password = "";
    const shown = url.toString();
    return /^[a-z][a-z\d+.-]*:\/\/[^/?#]+$/i.test(rawUrl) && shown.endsWith("/")
      ? shown.slice(0, -1) : shown;
  } catch {
    return rawUrl.includes("@") ? "[redacted host URL]" : rawUrl;
  }
}

/** Scrub the configured URL and any URL with userinfo that an injected transport put in an error. */
export function redactHostUrlInText(text: string, hostOrUrl: string | { url: string }): string {
  const rawUrl = typeof hostOrUrl === "string" ? hostOrUrl : transportUrls.get(hostOrUrl) ?? hostOrUrl.url;
  const withConfiguredUrlRedacted = rawUrl ? text.replaceAll(rawUrl, displayHostUrl(rawUrl)) : text;
  return withConfiguredUrlRedacted.replace(/\b(?:https?|wss?):\/\/[^\s/?#\\]*@/gi, (prefix) => {
    const schemeEnd = prefix.indexOf("://") + 3;
    return `${prefix.slice(0, schemeEnd)}[redacted]@`;
  });
}

const transportUrls: WeakMap<object, string> = new WeakMap();

/** Registry-to-output boundary. The original URL is kept only for the explicit transport accessor. */
export function publicHostEntry<T extends { transport: string; url?: string }>(host: T): T {
  if (host.transport !== "http" || typeof host.url !== "string") return host;
  const entry = { ...host, url: displayHostUrl(host.url) };
  transportUrls.set(entry, transportUrls.get(host) ?? host.url);
  return entry;
}

/** The exact configured URL for an HTTP request or registry write, never for presentation. */
export function transportHostUrl(host: { url: string }): string {
  return transportUrls.get(host) ?? host.url;
}
