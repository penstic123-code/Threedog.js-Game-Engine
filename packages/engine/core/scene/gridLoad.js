// Load an image file as grid data (assets.gridFromImage). PNG is decoded by decodePng (full 8 or 16 bits); other formats (jpg, webp) go through
// host.decodeImage, which gives 8 bits per channel. Kept apart from grid.js because it needs host.fetch / host.decodeImage, grid.js does not.
import { decodePng, gridFromPixels } from './grid.js';
import { codedError } from '../base/errorHints.js';

/**
 * @param {string} url
 * @param {{ channel?: 'r' | 'g' | 'b' | 'a' | number, range?: [number, number], bits?: 8 | 16 }} [opts]
 * @param {import('../../types/core').EngineHost} host
 */
export async function loadGrid(url, opts = {}, host) {
  const res = await host.fetch(url);
  if (!res.ok) throw codedError('grid-data', `gridFromImage: could not load ${url} (${res.status})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return gridFromPixels(await decodePng(bytes), opts);
  const px = await host.decodeImage(bytes);
  return gridFromPixels({ ...px, channels: 4, bitDepth: 8 }, opts);
}
