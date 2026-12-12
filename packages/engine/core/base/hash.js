import { codedError } from './errorHints.js';

// Short string hash (multiply by 31, base36 output): only for cache keys and shader cacheKeys, not a cryptographic hash.
// Vegetation seeds (Vegetation.hashName) and far-sim buckets (sim.hashOf) have their own versions: their output decides positions and pacing, so it must not change with this one.
export const hashText = t => { let h = 0; for (let i = 0; i < t.length; i++) h = (Math.imul(h, 31) + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

// 64-bit non-cryptographic hash of a structured value, 16 hex digits. Procedural generation (modules/gen) uses it for instance keys and output hashes (outHash).
// Why feed bytes by structure instead of JSON.stringify: plain objects are fed in key order (the same value whatever the insertion order), typed arrays feed their raw bytes
// (never turned into text, a few ms per MB), numbers feed their float64 bits (-0 and 0, and NaN, stay distinct), and the main thread and a worker get bit-identical values.
// Two 32-bit multiply hashes (FNV-1a and one with another multiplier) are joined into 64 bits.
// Plain data only: a function or class instance (Map, three object, ...) throws, because it cannot reach a worker or be stored on disk.
const F64 = new Float64Array(1), F64B = new Uint8Array(F64.buffer);
export function hashValue(v) {
  const s = { a: 0x811c9dc5 | 0, b: 0x9747b28c | 0 };
  feedValue(s, v);
  return (s.a >>> 0).toString(16).padStart(8, '0') + (s.b >>> 0).toString(16).padStart(8, '0');
}
const byte = (s, x) => { s.a = Math.imul(s.a ^ x, 0x01000193); s.b = Math.imul(s.b ^ x, 0x5bd1e995); s.b ^= s.b >>> 15; };
const u32 = (s, n) => { byte(s, n & 255); byte(s, (n >>> 8) & 255); byte(s, (n >>> 16) & 255); byte(s, n >>> 24); };
const str = (s, t) => { u32(s, t.length); for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); byte(s, c & 255); byte(s, c >>> 8); } };
function feedValue(s, v) {
  if (v === null || v === undefined) return byte(s, 0);
  if (v === false || v === true) return byte(s, v ? 2 : 1);
  if (typeof v === 'number') { byte(s, 3); F64[0] = v; for (let i = 0; i < 8; i++) byte(s, F64B[i]); return; }
  if (typeof v === 'string') { byte(s, 4); return str(s, v); }
  if (Array.isArray(v)) { byte(s, 5); u32(s, v.length); for (const x of v) feedValue(s, x); return; }
  if (ArrayBuffer.isView(v)) {
    byte(s, 7); str(s, v.constructor.name);
    const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    u32(s, b.length); for (let i = 0; i < b.length; i++) byte(s, b[i]);
    return;
  }
  const proto = typeof v === 'object' ? Object.getPrototypeOf(v) : undefined;
  if (proto !== Object.prototype && proto !== null) throw codedError('hash-value', `hashValue: only plain objects, arrays, typed arrays, strings, numbers and booleans can be hashed, got ${typeof v === 'object' ? proto?.constructor?.name ?? 'object' : typeof v}`);
  const keys = Object.keys(v).sort();
  byte(s, 6); u32(s, keys.length);
  for (const k of keys) { str(s, k); feedValue(s, v[k]); }
}
