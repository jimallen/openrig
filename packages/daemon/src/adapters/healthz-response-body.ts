import { MAX_HEALTH_BODY_BYTES } from "../domain/crash/crash-cart-probes.js";

/** Read at most the configured byte cap while the probe's original deadline is active. */
export async function boundedHealthBody(response: Pick<Response, "body">, signal: AbortSignal): Promise<string | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    if (!response.body) return null;
    reader = response.body.getReader();
  } catch { return null; }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let onAbort: (() => void) | undefined;
  const aborted: Promise<never> = new Promise((_resolve, reject) => {
    onAbort = () => { reject(new Error("health body deadline exceeded")); };
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    for (;;) {
      const part = await Promise.race([reader.read(), aborted]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_HEALTH_BODY_BYTES) return null;
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  } catch { return null; }
  finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    const ignoreReaderCancelError = (): void => undefined;
    void reader.cancel().catch(ignoreReaderCancelError);
  }
}
