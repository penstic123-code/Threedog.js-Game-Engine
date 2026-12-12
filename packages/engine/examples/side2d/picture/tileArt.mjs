// The gray placeholder art of this game, drawn in code (no third-party art): `node picture/tileArt.mjs` rewrites public/levels/tiles.png (the tile atlas the
// maps use, also what Tiled shows) and public/art/hero.png (the character sheet). Edit the painters below and run it again, or replace the two files by your own art;
// nothing else reads this file. Why code and not committed art: a placeholder you can reshape (a size, a shade, one more tile) in a minute is easier to
// restyle than one that has to be redrawn.
// Tile numbers are the ones in public/levels/tiles.tsj (id = number here, gid = id + 1 in a map): 0 grass top, 1 dirt, 2 brick, 3 wooden platform (one way),
// 4 house wall, 5 door, 6 roof, 7 window, 8 trunk, 9 crown, 10 road, 11 grass, 12 shop front, 13 awning, 14 hill slope up, 15 hill, 16 hill slope down, 17 cloud,
// 18 fence, 19 crate, 20 sign, 21-23 near hills (slope up, fill, slope down), 24 paving; 31 is left empty on purpose (a layer that blocks but draws nothing). Every tile is 32 px; the atlas is 8 columns.
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pngFromPixels } from '@threedog/tools/png-fixture';

export const TILE = 32, COLUMNS = 8, ROWS = 4;
export const HERO = { width: 24, height: 36, columns: 4, rows: 3 };

/** A drawing surface of w x h RGBA pixels with the few brushes the painters need (gray values 0-255, alpha 255 unless given) */
function canvas(w, h) {
  const data = Buffer.alloc(w * h * 4);
  const px = (x, y, v, a = 255) => { if (x >= 0 && y >= 0 && x < w && y < h) { const i = (y * w + x) * 4; data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = a; } };
  const rect = (x, y, rw, rh, v, a) => { for (let j = 0; j < rh; j++) for (let i = 0; i < rw; i++) px(x + i, y + j, v, a); };
  const disc = (cx, cy, r, v) => { for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (i * i + j * j <= r * r) px(Math.round(cx + i), Math.round(cy + j), v); };
  return { w, h, data, px, rect, disc };
}
/** A fixed pseudo-random 0..1 from a cell, so the specks of a tile are the same on every run */
const noise = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };

/** The three hill tiles of one shade: slope up to the right, fill, slope down */
const hill = v => [
  (c, ox, oy) => { for (let i = 0; i < 32; i++) c.rect(ox + i, oy + 31 - i, 1, i + 1, v); },
  (c, ox, oy) => c.rect(ox, oy, 32, 32, v),
  (c, ox, oy) => { for (let i = 0; i < 32; i++) c.rect(ox + i, oy + i, 1, 32 - i, v); },
];

/** Tile painters by tile number: each draws into a 32 x 32 square at (ox, oy) */
const TILES = [
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 120); c.rect(ox, oy, 32, 9, 190); for (let i = 0; i < 32; i += 4) c.rect(ox + i, oy + 9, 2, 3 + (i % 8 ? 0 : 2), 190); c.rect(ox, oy + 9, 32, 1, 90); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 110); for (let k = 0; k < 40; k++) c.rect(ox + Math.floor(noise(k, 1) * 31), oy + Math.floor(noise(k, 2) * 31), 2, 2, noise(k, 3) > 0.5 ? 85 : 135); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 90); for (let r = 0; r < 4; r++) for (let i = -1; i < 3; i++) { const x0 = Math.max(i * 16 + (r % 2) * 8 + 1, 0), x1 = Math.min(i * 16 + (r % 2) * 8 + 15, 32); if (x1 > x0) c.rect(ox + x0, oy + r * 8 + 1, x1 - x0, 6, 140 + ((r + i) & 1) * 12); } },
  (c, ox, oy) => { c.rect(ox, oy, 32, 8, 175); c.rect(ox, oy + 8, 32, 2, 95); for (let i = 8; i < 32; i += 8) c.rect(ox + i, oy, 1, 8, 120); c.rect(ox + 2, oy + 10, 3, 4, 95); c.rect(ox + 27, oy + 10, 3, 4, 95); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 190); for (let r = 0; r < 32; r += 8) c.rect(ox, oy + r + 7, 32, 1, 150); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 190); c.rect(ox + 6, oy + 4, 20, 28, 85); c.rect(ox + 8, oy + 6, 16, 26, 105); c.rect(ox + 20, oy + 19, 3, 3, 215); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 75); for (let r = 0; r < 32; r += 8) for (let i = 0; i < 32; i += 8) c.rect(ox + i + (r % 16 ? 4 : 0), oy + r, 7, 1, 105); c.rect(ox, oy + 31, 32, 1, 50); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 190); c.rect(ox + 6, oy + 6, 20, 20, 100); c.rect(ox + 8, oy + 8, 16, 16, 225); c.rect(ox + 15, oy + 8, 2, 16, 100); c.rect(ox + 8, oy + 15, 16, 2, 100); },
  (c, ox, oy) => { c.rect(ox + 11, oy, 10, 32, 95); c.rect(ox + 13, oy, 2, 32, 120); },
  (c, ox, oy) => { c.disc(ox + 16, oy + 17, 15, 125); c.disc(ox + 12, oy + 12, 6, 145); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 105); for (let i = 0; i < 32; i += 16) c.rect(ox + i + 4, oy + 15, 8, 2, 190); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 140); for (let k = 0; k < 24; k++) c.rect(ox + Math.floor(noise(k, 4) * 30), oy + Math.floor(noise(k, 5) * 30), 1, 3, 165); },
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 175); c.rect(ox + 3, oy + 8, 26, 20, 95); c.rect(ox + 5, oy + 10, 22, 16, 215); c.rect(ox, oy + 30, 32, 2, 120); },
  (c, ox, oy) => { for (let i = 0; i < 32; i += 8) c.rect(ox + i, oy, 8, 12, i % 16 ? 215 : 95); c.rect(ox, oy + 12, 32, 2, 70); },
  ...hill(118),
  (c, ox, oy) => { c.disc(ox + 10, oy + 18, 7, 215); c.disc(ox + 19, oy + 14, 9, 215); c.disc(ox + 26, oy + 19, 6, 215); c.rect(ox + 8, oy + 18, 20, 7, 215); },
  (c, ox, oy) => { for (const x of [3, 15, 27]) c.rect(ox + x, oy + 6, 3, 26, 150); c.rect(ox, oy + 12, 32, 3, 130); c.rect(ox, oy + 22, 32, 3, 130); },
  (c, ox, oy) => { c.rect(ox + 2, oy + 6, 28, 26, 150); c.rect(ox + 2, oy + 6, 28, 2, 190); c.rect(ox + 2, oy + 30, 28, 2, 100); for (let i = 0; i < 24; i++) { c.px(ox + 5 + i, oy + 9 + i, 105); c.px(ox + 28 - i, oy + 9 + i, 105); } },
  (c, ox, oy) => { c.rect(ox + 14, oy + 14, 4, 18, 100); c.rect(ox + 4, oy + 4, 24, 12, 175); c.rect(ox + 4, oy + 4, 24, 1, 100); c.rect(ox + 4, oy + 15, 24, 1, 100); c.rect(ox + 8, oy + 8, 16, 2, 110); },
  ...hill(92),
  (c, ox, oy) => { c.rect(ox, oy, 32, 32, 135); c.rect(ox, oy + 15, 32, 2, 105); c.rect(ox + 15, oy, 2, 15, 105); c.rect(ox + 7, oy + 17, 2, 15, 105); },
];

/** The tile atlas pixels: 8 x 4 tiles of 32 px, unused slots transparent @returns {{ width: number, height: number, data: Buffer }} */
export function atlas() {
  const c = canvas(COLUMNS * TILE, ROWS * TILE);
  TILES.forEach((paint, id) => paint(c, (id % COLUMNS) * TILE, Math.floor(id / COLUMNS) * TILE));
  return { width: c.w, height: c.h, data: c.data };
}

/** The character sheet: 24 x 36 frames, 4 columns (stand, step, step, jump / third step) x 3 rows (side facing right, front, back), gray, feet on the bottom row @returns {{ width: number, height: number, data: Buffer }} */
export function heroSheet() {
  const { width: fw, height: fh, columns, rows } = HERO, c = canvas(fw * columns, fh * rows);
  const S = fw / 16;   // the figure is drawn on a 16 x 24 grid and scaled
  for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
    const ox = col * fw, oy = row * fh;
    const r = (x, y, w, h, v) => c.rect(ox + Math.round(x * S), oy + Math.round(y * S), Math.max(1, Math.round(w * S)), Math.max(1, Math.round(h * S)), v);
    const side = row === 0, swing = col === 1 ? -1 : col === 2 || (col === 3 && !side) ? 1 : 0, lift = side && col === 3 ? 3 : 0;
    // legs (one forward and one back while stepping), body, head; front and back show both shoulders, the back of the head has no face
    r(side ? 5 : 4, 16 - lift + (swing > 0 ? 0 : 1), 3, 8 + lift - (swing > 0 ? 0 : 1), 95);
    r(side ? 8 : 9, 16 - lift + (swing < 0 ? 0 : 1), 3, 8 + lift - (swing < 0 ? 0 : 1), 95);
    r(side ? 4 : 3, 9 - lift, side ? 8 : 10, 8, 150);
    r(side ? 5 : 4, 9 - lift, side ? 6 : 8, 2, 185);
    c.disc(ox + Math.round(8 * S), oy + Math.round(5 * S) - Math.round(lift * S), Math.round(4.5 * S), 215);
    if (side) r(10, 4 - lift, 2, 2, 60);
    else if (row === 1) { r(5, 4 - lift, 2, 2, 60); r(9, 4 - lift, 2, 2, 60); }
    else r(4, 1 - lift, 8, 3, 120);
  }
  return { width: c.w, height: c.h, data: c.data };
}

// run directly: write the two PNGs into this game's public/ folder
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = name => new URL(`../public/${name}`, import.meta.url);
  mkdirSync(out('levels/'), { recursive: true }); mkdirSync(out('art/'), { recursive: true });
  for (const [name, { width, height, data }] of [['levels/tiles.png', atlas()], ['art/hero.png', heroSheet()]]) writeFileSync(out(name), pngFromPixels(width, height, data));
  console.log('wrote public/levels/tiles.png and public/art/hero.png');
}
