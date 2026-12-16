import { readFileSync } from "node:fs";
import path from "node:path";

// Prints the packages with pending changes, in release order, as one JSON line.
const { pending } = JSON.parse(readFileSync(path.join(process.cwd(), "release", "pending.json"), "utf8"));
console.log(JSON.stringify({ changed: pending }));
