/** A host's configured URL is used for transport unchanged. Only text shown to people is redacted. */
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
export function redactHostUrlInText(text: string, rawUrl: string): string {
  const withConfiguredUrlRedacted = rawUrl ? text.replaceAll(rawUrl, displayHostUrl(rawUrl)) : text;
  return withConfiguredUrlRedacted.replace(/\b(?:https?|wss?):\/\/[^\s/?#\\]*@/gi, (prefix) => {
    const schemeEnd = prefix.indexOf("://") + 3;
    return `${prefix.slice(0, schemeEnd)}[redacted]@`;
  });
}

/** Registry-to-output boundary. Transport callers retain the original entry and URL. */
export function publicHostEntry<T extends { transport: string; url?: string }>(host: T): T {
  return host.transport === "http" && typeof host.url === "string"
    ? { ...host, url: displayHostUrl(host.url) }
    : host;
}
