#!/usr/bin/env node
// Launch a 3.x game entry (e.g. a threedog init folder's main.js) on the native D3D12/WebView2 runtime without modifying main.js.
// The startup itself is src/launch.js, which a packed exe runs too.
import { gameEntry } from './gameEntry.mjs';
import { parseArgs, launch, USAGE } from '../src/launch.js';

const rawArgs = process.argv.slice(2);
const { positional, flags, values } = parseArgs(rawArgs);
if (!positional.length) {
  console.error(`Usage: node bin/run.mjs <entry.js|game-dir> ${USAGE}`);
  process.exit(1);
}

let entryAbs;
try { entryAbs = gameEntry(positional[0]); }
catch (err) { console.error(err.message); process.exit(1); }

if (flags.has('--dev') || process.env.THREEDOG_DEV === '1') {
  const { trackSources } = await import('../src/control/devSources.js');
  trackSources(entryAbs, values.get('--dev-root'));
}
await launch(entryAbs, rawArgs);
process.exit(0);
