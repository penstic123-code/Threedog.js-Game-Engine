// Typed arrays in a save. JSON would write a Float32Array as {"0":1.2,"1":3.4,...}: several times the size, and read back as a plain object (no .length, no .set()).
// A part may return typed arrays anywhere in its data; the text holds them as { "$typed": "Float32Array", "b64": "..." } (little-endian bytes, as every host runs)
// and parseSave's reviver turns them back into the same class. Only a part that holds one pays for the slower stringify with a replacer: hasTyped finds it first.

// The class a marker names is looked up on globalThis and must be a built-in typed array: a host that has Float16Array reads it, a name that is not one is never constructed.
import { codedError } from '../base/errorHints.js';
import { bytesToBase64 } from '../base/util.js';

const TypedArray = Object.getPrototypeOf(Int8Array);
const typedClasses = new Map();
for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array', 'Float16Array', 'Float32Array', 'Float64Array']) {
  const C = /** @type {any} */ (globalThis)[name];
  if (typeof C === 'function' && Object.getPrototypeOf(C) === TypedArray) typedClasses.set(name, C);
}
const isTyped = v => ArrayBuffer.isView(v) && !(v instanceof DataView);
/** The built-in class of a typed array: its toStringTag, which a subclass (and Node's Buffer, a Uint8Array) inherits, where constructor.name would be the subclass's own */
const baseName = v => Object.prototype.toString.call(v).slice(8, -1);

/** Is a typed array anywhere in this data? (a cycle is JSON.stringify's to refuse, so the walk keeps a seen set) @param {any} v @param {Set<any>} [seen] */
export function hasTyped(v, seen = new Set()) {
  if (v === null || typeof v !== 'object') return false;
  if (ArrayBuffer.isView(v)) return true;   // a DataView too: the replacer refuses it by name instead of writing {}
  if (seen.has(v)) return false;
  seen.add(v);
  for (const k of Object.keys(v)) if (hasTyped(v[k], seen)) return true;
  return false;
}

/**
 * JSON.stringify replacer: a typed array becomes its marker object. It reads the holder's own value (this[k]), not v: stringify has already called toJSON by then,
 * and Node's Buffer has one that turns it into { type: 'Buffer', data: [...] }, a plain object that would come back as one.
 * @this {any}
 */
function typedReplacer(k, v) {
  const raw = this[k];
  if (raw instanceof DataView) throw codedError('save-part-threw', `a DataView at '${k}' (save the typed array it views instead)`);
  if (!isTyped(raw)) return v;
  v = raw;
  const name = baseName(v);
  if (!typedClasses.has(name)) throw codedError('save-part-threw', `a ${name} at '${k}', which this host cannot read back as a typed array`);
  return { $typed: name, b64: bytesToBase64(v) };
}

/** JSON.parse reviver step: a marker object becomes the typed array again; anything else is returned as it is */
export function typedReviver(v) {
  if (v === null || typeof v !== 'object' || typeof v.$typed !== 'string' || typeof v.b64 !== 'string') return v;
  const C = typedClasses.get(v.$typed);
  if (!C) return v;
  const s = atob(v.b64), bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new C(bytes.buffer);   // a partial element is corrupt, so let the constructor reject the whole marker
}

/** JSON text of a save object, typed arrays included (for a copy: parseSave) @param {any} d */
export const stringifySave = d => JSON.stringify(d, typedReplacer);
