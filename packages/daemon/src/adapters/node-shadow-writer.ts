import fs from "node:fs/promises";
import path from "node:path";
import type { ShadowWriter } from "../domain/shadow-capture.js";

/** Exclusive creation and a private, canonical parent: never append to/overwrite retained evidence. */
export async function openPrivateShadowWriter(destination: string): Promise<ShadowWriter> {
  const parent = path.dirname(destination);
  const actual = await fs.realpath(parent);
  const stat = await fs.stat(parent);
  if (actual !== parent || !stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw Error("shadow parent must be canonical, owner-only and owned by this process");
  }
  const file = await fs.open(destination, "wx", 0o600);
  return {
    append: async (text: string) => {
      await file.writeFile(text);
    },
    close: () => file.close(),
  };
}
