/** A host's configured URL is used for transport unchanged. Only text shown to people is redacted. */
export function displayHostUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (!url.host && rawUrl.includes("@")) return "[redacted host URL]";
    if (!url.username && !url.password) return rawUrl;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return rawUrl.includes("@") ? "[redacted host URL]" : rawUrl;
  }
}

/** Scrub the configured URL and any URL with userinfo that an injected transport put in an error. */
export function redactHostUrlInText(text: string, rawUrl: string): string {
  const withConfiguredUrlRedacted = rawUrl ? text.replaceAll(rawUrl, displayHostUrl(rawUrl)) : text;
  return withConfiguredUrlRedacted.replace(/https?:\/\/[^\s/?#]*@/gi, (prefix) => {
    const schemeEnd = prefix.indexOf("://") + 3;
    return `${prefix.slice(0, schemeEnd)}[redacted]@`;
  });
}
