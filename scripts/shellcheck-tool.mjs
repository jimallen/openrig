import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

// Release archives and binary SHA-256 values measured from the official v0.11.0 release:
// https://github.com/koalaman/shellcheck/releases/tag/v0.11.0
/** @typedef {[archiveTarget: string, archiveSha256: string, binarySha256: string]} ShellcheckAsset */
/** @type {Record<string, ShellcheckAsset>} */
const assets = {
  "linux-arm64": ["linux.aarch64", "68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc", "127f13925eadd52c341bca0ebaf9ab0dbd78c6468f30a8f262a528bf8de47546"],
  "linux-x64": ["linux.x86_64", "b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6", "4da528ddb3a4d1b7b24a59d4e16eb2f5fd960f4bd9a3708a15baddbdf1d5a55b"],
  "darwin-arm64": ["darwin.aarch64", "339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f", "61c17246d69f012cd458ae82f244c46023dac75d1b69733ca1cc7d28fb270fd7"],
  "darwin-x64": ["darwin.x86_64", "c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51", "2589be755bb115f4421b8271eb7c08df1e03729f00350c1e4cf53b4a0bf9c2df"],
};
/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const maxArchive = 32 * 1024 * 1024;
const maxUnpacked = 128 * 1024 * 1024;

/**
 * @param {Buffer} archive
 * @returns {Uint8Array}
 */
function shellcheckFromArchive(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: maxUnpacked });
  /** @type {Uint8Array | undefined} */
  let found;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawSize = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    if (!/^[0-7]+$/.test(rawSize)) throw new Error("invalid ShellCheck archive size");
    const size = Number.parseInt(rawSize, 8);
    const start = offset + 512;
    if (size > maxUnpacked || start + size > tar.length) throw new Error("truncated ShellCheck archive");
    if (name === "shellcheck-v0.11.0/shellcheck") {
      if (found || (header[156] !== 0 && header[156] !== 48)) throw new Error("invalid ShellCheck archive member");
      found = tar.subarray(start, start + size);
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  if (!found) throw new Error("ShellCheck binary missing from release archive");
  return found;
}

/** Resolve a verified, pinned ShellCheck stored in this checkout's dependency cache. */
export async function ensureShellcheck() {
  const platform = `${process.platform}-${process.arch}`;
  const asset = assets[platform];
  if (!asset) throw new Error(`ShellCheck 0.11.0 has no pinned asset for ${platform}`);
  const [target, archiveHash, binaryHash] = asset;
  const cache = join(root, "node_modules", ".cache", "openrig-tools");
  const binary = join(cache, `shellcheck-0.11.0-${platform}`);
  if (existsSync(binary)) {
    if (sha256(readFileSync(binary)) !== binaryHash) throw new Error(`ShellCheck cache integrity mismatch: ${binary}`);
    return binary;
  }
  const name = `shellcheck-v0.11.0.${target}.tar.gz`;
  const url = `https://github.com/koalaman/shellcheck/releases/download/v0.11.0/${name}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  if (!response.ok || !response.body) throw new Error(`ShellCheck download failed: HTTP ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxArchive) throw new Error("ShellCheck archive exceeds size limit");
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  if (sha256(archive) !== archiveHash) throw new Error("ShellCheck archive integrity mismatch");
  const bytes = shellcheckFromArchive(archive);
  if (sha256(bytes) !== binaryHash) throw new Error("ShellCheck binary integrity mismatch");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const temporary = join(cache, `.shellcheck-${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o700 });
    chmodSync(temporary, 0o700);
    renameSync(temporary, binary);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
  return binary;
}
