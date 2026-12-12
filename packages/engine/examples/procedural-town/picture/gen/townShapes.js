// Helpers of the example town's generators (a helper beside the kinds: no default export, so it is not a kind; its code hash counts in the kinds that import it).
// Plain numbers and typed arrays only, so it runs in the gen worker.

/** Floats per lot in district's output: x, z, width, depth, ground level, use, floors, colour seed */
export const LOT = 8;

/** The four wall faces as outward normals [nx, nz]. A part model faces +Z, so its yaw matrix is built straight from the normal (cos = nz, sin = nx): exact, with no Math.sin */
export const FACES = [[0, 1], [0, -1], [1, 0], [-1, 0]];

/** Write the 4x4 column-major matrix of "yaw so the model faces (nx, nz), then move to (x, y, z)" into m at part number k */
export function put(m, k, x, y, z, nx, nz) {
  const o = k * 16;
  m[o] = nz; m[o + 2] = -nx; m[o + 5] = 1; m[o + 8] = nx; m[o + 10] = nz; m[o + 12] = x; m[o + 13] = y; m[o + 14] = z; m[o + 15] = 1;
}

/** Wall colours and roof colours (linear rgb): a lot's colour seed picks one of each */
export const WALLS = [[0.78, 0.72, 0.62], [0.82, 0.66, 0.5], [0.66, 0.7, 0.72], [0.8, 0.78, 0.7], [0.7, 0.58, 0.5]];
export const ROOFS = [[0.5, 0.22, 0.16], [0.34, 0.3, 0.3], [0.42, 0.26, 0.2]];

/** Growable mesh buffers: add polygons, then take typed arrays */
export class Soup {
  constructor() { this.p = []; this.n = []; this.c = []; this.i = []; }
  /** A flat-shaded quad (a, b, c, d counter-clockwise seen from outside) with its normal and colour */
  quad(a, b, c, d, col) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l;
    const base = this.p.length / 3;
    for (const v of [a, b, c, d]) { this.p.push(v[0], v[1], v[2]); this.n.push(nx, ny, nz); this.c.push(col[0], col[1], col[2]); }
    this.i.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  /** One triangle (a, b, c counter-clockwise seen from outside) */
  tri(a, b, c, col) { this.quad(a, b, c, c, col); this.i.length -= 3; }
  /** { position, normal, color, index } as typed arrays */
  take() { return { position: Float32Array.from(this.p), normal: Float32Array.from(this.n), color: Float32Array.from(this.c), index: Uint32Array.from(this.i) }; }
}
