// workspaces-egy6.1 S3: the node shelf the context-pack tests hand to ContextPackLibraryService (the composition root does the same in startup.ts).
import { createNodeContextPackShelf } from "../../src/adapters/node-context-pack-shelf.js";
import type { ContextPackShelf } from "../../src/domain/context-packs/context-pack-ports.js";

export const nodeContextPackShelf: ContextPackShelf = createNodeContextPackShelf();
export const nodeReadFile = (path: string): string => nodeContextPackShelf.readFileText(path);
