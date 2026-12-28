// The same metadata is read by the asset library, bake worker and Native watcher.
// Keep this independent of the optional glTF compiler and renderer.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// TextDecoder handles a UTF-8 BOM just as GLTFLoader does.
export const parseGltfText = bytes => JSON.parse(new TextDecoder().decode(bytes));

export function gltfJson(file, bytes) {
  try {
    const b = bytes ?? readFileSync(file);
    if (b.length < 4 || b.readUInt32LE(0) !== 0x46546C67) return parseGltfText(b);
    if (b.length < 20 || b.readUInt32LE(16) !== 0x4E4F534A) return null;
    return JSON.parse(b.toString('utf8', 20, 20 + b.readUInt32LE(12)));
  } catch { return null; }
}

// A local reference may occur more than once. Copying must update every URI,
// while dependency watchers only need the unique files.
export function* gltfLocalRefs(json) {
  for (const ref of [...(json?.buffers ?? []), ...(json?.images ?? [])]) {
    const { uri } = ref;
    if (typeof uri !== 'string' || !uri || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(uri)) continue;
    const path = uri.split(/[?#]/, 1)[0];
    yield { ref, path: decodeURIComponent(path), suffix: uri.slice(path.length) };
  }
}

export function gltfFiles(file, json) {
  const paths = new Set();
  for (const { path } of gltfLocalRefs(json)) paths.add(resolve(dirname(file), path));
  return paths;
}
