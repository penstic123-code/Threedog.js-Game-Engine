// Draws the placeholder atlases of public/fixtures/tiled (gray tiles made in code, no third-party art): node tests/tilemap/makeFixtures.mjs
// Every tile carries an asymmetric mark (dark square top-left, light bar down the left edge) so a flipped or rotated tile is visible on a screenshot.
import { pngFromPixels } from '@threedog/tools/png-fixture';
import { writeFileSync } from 'node:fs';

/** Paint one tile of size s at (ox, oy): shade k, optional round cut-out */
function tile(img, W, ox, oy, s, k, round) {
  const set = (x, y, r, g, b, a = 255) => { const i = ((oy + y) * W + ox + x) * 4; img[i] = r; img[i + 1] = g; img[i + 2] = b; img[i + 3] = a; };
  const m = s / 8;
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    let v = 80 + k * 20;
    if (x < 1 || y < 1 || x >= s - 1 || y >= s - 1) v -= 40;                     // border
    if (x < m * 3 && y < m * 3) v = 20;                                          // dark square, top left
    else if (x < m && y >= m * 3) v = 235;                                       // light bar, left edge
    if (round && (x - s / 2 + 0.5) ** 2 + (y - s / 2 + 0.5) ** 2 > (s / 2) ** 2) set(x, y, 0, 0, 0, 0);
    else set(x, y, v, v, v);
  }
}
const dir = new URL('../../public/fixtures/tiled/', import.meta.url);
{ // terrain: 4 x 2 tiles of 32 px, the last one round (transparent corners)
  const W = 128, H = 64, img = Buffer.alloc(W * H * 4);
  for (let k = 0; k < 8; k++) tile(img, W, (k % 4) * 32, Math.floor(k / 4) * 32, 32, k, k === 7);
  writeFileSync(new URL('terrain.png', dir), pngFromPixels(W, H, img));
}
{ // props: 2 tiles of 16 px with 1 px margin and 2 px spacing
  const W = 36, H = 18, img = Buffer.alloc(W * H * 4);
  for (let k = 0; k < 2; k++) tile(img, W, 1 + k * 18, 1, 16, 3 + k * 3, false);
  writeFileSync(new URL('props.png', dir), pngFromPixels(W, H, img));
}
