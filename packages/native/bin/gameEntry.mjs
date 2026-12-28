// Both the launcher and lightmap baker accept a file or a game directory.
import { statSync } from 'node:fs';
import { resolve } from 'node:path';

export function gameEntry(arg) {
  const path = resolve(arg), stat = statSync(path, { throwIfNoEntry: false });
  if (stat?.isFile()) return path;
  if (stat?.isDirectory()) {
    for (const name of ['main.js', 'main.mjs']) {
      const entry = resolve(path, name);
      if (statSync(entry, { throwIfNoEntry: false })?.isFile()) return entry;
    }
    throw new Error(`Entry file not found in ${path} (expected main.js or main.mjs)`);
  }
  throw new Error(`Entry file not found: ${path}`);
}
