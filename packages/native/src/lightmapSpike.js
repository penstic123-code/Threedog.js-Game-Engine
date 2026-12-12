// The Cycles comparison's input (tools/lmspike/lmspike.mjs --compare, design 8 item 2): one baked page written in the spike's file format, so a machine that has Blender
// can bake the same atlas with Cycles (room_cycles.py bake room-uv.json) and `--compare` reads both. Only the page's numbers and geometry; nothing else uses these files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * @param {string} dir output directory (created)
 * @param {{ size: number, g: Float32Array, back: Float32Array, sum: Float32Array, instances: { name: string, rect: number, x: number, y: number, geometry: any, matrix: any }[] }} page
 *   g / back / sum: the page's G-buffer (8 floats a texel), back-face share, and the layers' sum E; geometry: the unwrapped geometry (position, uv1, index) of an instance, matrix: its world matrix
 */
export function writeSpikeRoom(dir, { size, g, back, sum, instances }) {
  mkdirSync(dir, { recursive: true });
  const meshes = instances.map(i => {
    const p = i.geometry.attributes.position, uv = i.geometry.attributes.uv1, m = i.matrix.elements, P = [], U = [];
    for (let k = 0; k < p.count; k++) {
      const x = p.getX(k), y = p.getY(k), z = p.getZ(k), w = m[3] * x + m[7] * y + m[11] * z + m[15];
      P.push(+((m[0] * x + m[4] * y + m[8] * z + m[12]) / w).toFixed(6), +((m[1] * x + m[5] * y + m[9] * z + m[13]) / w).toFixed(6), +((m[2] * x + m[6] * y + m[10] * z + m[14]) / w).toFixed(6));
      U.push((i.x + uv.getX(k) * i.rect) / size, (i.y + uv.getY(k) * i.rect) / size);   // the instance's square on the page: the atlas uv Cycles bakes into
    }
    return { name: i.name, position: P, uv1: U, index: i.geometry.index ? Array.from(i.geometry.index.array) : null };
  });
  const bin = (name, a) => writeFileSync(join(dir, name), Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  writeFileSync(join(dir, 'room.json'), JSON.stringify({ scene: 'room', timing: { res: size } }));
  bin('room-E.bin', sum); bin('room-gbuf.bin', g); bin('room-back.bin', back);
  writeFileSync(join(dir, 'room-uv.json'), JSON.stringify({ res: size, meshes }));
}
