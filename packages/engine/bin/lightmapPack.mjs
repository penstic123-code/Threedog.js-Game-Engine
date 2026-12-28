import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readManifest } from '../render/lightmapFormat.js';

// Restrict filtering to engine-generated names under a validated lightmap.
export function lightmapFiles(dir) {
  let manifest;
  try { manifest = readManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))); }
  catch { return null; } // other games and tools also use manifest.json
  const live = new Set();
  for (const page of manifest.pages) for (const layer of manifest.layers) live.add(page.file + '.' + layer + '.ktx2');
  for (const mesh of manifest.meshes) if (mesh.uv1 !== 'asset') live.add('uv1/' + mesh.uv1 + '.bin');
  const page = /^p-?\d+_-?\d+_\d+(?:_b)?\.(?:sig|(?:sun\.k\d+|sky\.k\d+|local\..+)\.ktx2)(?:\.tmp)?$/;
  const layout = /^uv1\/[a-f0-9]{8}(?:_[a-f0-9]{8}){1,2}_[a-f0-9]{64}\.bin(?:\.tmp)?$/;
  return name => live.has(name) || (!page.test(name) && !layout.test(name));
}
