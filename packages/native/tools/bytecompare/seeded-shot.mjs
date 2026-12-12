// Run <root>/bin/shot.mjs with a seeded Math.random (three's DenoiseNode uses it), args after the root.
// three's generateUUID (every node, uniform and material gets one) also draws from Math.random: those draws go to a second stream, so code that makes more nodes
// does not move the draws that reach the picture (the noise texture of DenoiseNode).
import { pathToFileURL } from 'node:url';
const stream = seed => () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const main = stream(12345), uuid = stream(777);
Math.random = () => (new Error().stack.includes('generateUUID') ? uuid() : main());
const root = process.argv[2];
process.argv = [process.argv[0], root + '/bin/shot.mjs', ...process.argv.slice(3)];
await import(pathToFileURL(root + '/bin/shot.mjs').href);
