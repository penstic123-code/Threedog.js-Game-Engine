#!/usr/bin/env node
// Launch a 3.x game entry (e.g. a threedog init folder's main.js) on the native D3D12/WebView2 runtime without modifying main.js.
// The startup itself is src/launch.js, which a packed exe runs too.
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, launch, USAGE } from '../src/launch.js';

const rawArgs = process.argv.slice(2);
const { positional } = parseArgs(rawArgs);
if (!positional.length) {
  console.error(`Usage: node bin/run.mjs <entry.js|game-dir> ${USAGE}`);
  process.exit(1);
}

let entryAbs = resolve(positional[0]);
if (existsSync(entryAbs) && statSync(entryAbs).isDirectory()) entryAbs = resolve(entryAbs, 'main.js');
if (!existsSync(entryAbs)) {
  console.error(`Entry file not found: ${entryAbs}`);
  process.exit(1);
}

await launch(entryAbs, rawArgs);
process.exit(0);
