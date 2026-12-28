// Drawing of a tile layer (cells { tile: gid }, see tileset.js): the cells are cut into chunks of 32 x 32, each chunk is one mesh of plain quads
// (position / uv / normal, nothing else) with one geometry group per tile set, so any three.js material that has a `map` draws it and an atlas costs one
// draw per tile set and chunk. Why merged quads and not InstancedMesh: instancing needs a per-instance uv attribute that the game's material would have to
// read (a TSL node); with standard uv a MeshBasicMaterial, a lit or a normal-mapped material all work as given (the engine ships no picture).
// Why chunks: a change to one cell rebuilds one chunk, and three.js frustum culling drops the chunks off screen (no culling code here).
// Change: the layer tells its watchers which cell changed (Layer._notifyCells); the cell's chunk is marked dirty and rebuilt on the next frame.
// Animation: a tile with frames is a quad whose uv is rewritten when its frame number changes (engine time 'world', so a pause stops it), and only
// those quads' uv ranges are uploaded. Tiles of one kind change together.
// Up on the picture: the top edge of a tile image is up the screen, the same way import counts rows (tiled.js), so a map reads as authored and never mirrored:
// xy: toward +j (+y); xz: toward -j (-z), because the camera looks from +z toward -z (an oblique view, or straight down as its 90 degree case).
// Opaque or cut out: the material uses alphaTest, never transparent, so what stands in front hides what is behind through the depth buffer, in any camera.
// Seen at a pitch: the grid knows no camera, so everything about the view is read from engine.camera each frame (core/scene/upright.js) and goes on the chunk
// mesh's position and scale, never into the geometry: a camera that changes pitch rebuilds nothing. An upright layer (tiles.upright) stands its cells as vertical
// quads one cell tall, each stack on its foot (cells.js stack()): every cell of the stack at the foot's z; the mesh's y scale is 1 / cos(pitch), the same factor
// pixelSprite uses, so the view's tilt brings each cell back to one cell on screen. 'edge' stands on the foot cell's near edge (so the stack covers on screen exactly
// the cells it was drawn on in Tiled), 'center' on its middle line. A figure in front of that z hides it, one behind is hidden: the depth buffer does it, no sorting.
// Ground rows are cellDepth deep: a game that wants square art square at its camera's pitch gives rectangular cells (grids.add({ cell: [w, w / sin(pitch)] })).
// Layer depth moves a layer toward the camera (against its forward direction), not along the plane normal, so it orders layers without moving
// any of them on screen (a sideways shift would put tile edges between art pixels).
// Parallax (tiles.parallax, Tiled parallaxx / parallaxy, image layers): each chunk is handed to threedog/pixel parallax(), the one entry for it.
// Painted cells (tiles: true / { color, colors, lift }, or the module's grids({ tiles }) table: a buildable zone, tilled soil) go through the same chunks, dirty set
// and frame loop: a cell is a quad with a vertex color and no atlas, one material for the layer (layer.material). Its four corners sit on engine.ground.height + lift
// (any ground provider: terrain, a Blender level, a flat floor), so a ground change redraws every chunk; a cell change redraws one.
import * as THREE from 'three/webgpu';
import { neutralMaterial } from '../../render/neutral.js';
import { warnOnce, DEV } from '../../core/base/validate.js';
import { coded } from '../../core/base/errorHints.js';
import { pixelGrid, parallax } from '../../core/scene/pixel.js';
import { uprightStretch, towardCamera } from '../../core/scene/upright.js';
import { locateGid, splitGid } from './tileset.js';
import { stack, isUpright } from './cells.js';
import { surfaceOr } from '../../core/scene/ground.js';
import { follows } from '../../core/base/follows.js';

const CHUNK = 32;
const GAP = 0.03;   // fraction of a painted cell left between its tiles: keeps painted tiles visibly separate (crisp edges)
const ck = (i, j) => Math.floor(i / CHUNK) + ',' + Math.floor(j / CHUNK);
// corners of a cell as (a, b) = (along i, along j), in the winding that faces the camera side of the plane; an upright quad uses xy's (a along x, b up, facing +z)
const CORNERS = { xy: [[0, 0], [1, 0], [1, 1], [0, 1]], xz: [[0, 0], [0, 1], [1, 1], [1, 0]] };
// the same corners as (a, b) on the tile image with b toward the image's top: on xz the image's top is toward -j
const IMAGE = { xy: CORNERS.xy, xz: CORNERS.xz.map(([a, b]) => [a, 1 - b]) };
/** An upright quad stands like a cell of an xy grid (a along x, b up, facing +z) @internal */
const STAND = 'xy';
const _toward = new THREE.Vector3();

/** Put a drawn mesh of a grid where this frame's camera wants it: `depth` toward the camera, standing ones `base` + 1 / cos(pitch) tall @internal */
function placeForView(e, mesh, depth, stand, base) {
  towardCamera(e.camera, _toward).multiplyScalar(depth);
  mesh.position.set(base[0] + _toward.x, base[1] + _toward.y, base[2] + _toward.z);
  mesh.scale.y = stand ? uprightStretch(e.camera) : 1;
}

/**
 * The pixel grid a grid's parallax rounds on: one at the tile size (one texel = one art pixel), following engine.camera. Its lattice runs through the world origin,
 * like the camera's pixelSnap grid at the same pixelsPerMeter, so both round onto the same pixels without reading the camera module.
 * null while the camera is perspective (parallax() would throw; perspective has real parallax) @internal
 */
function parallaxGrid(e, g) {
  if (!e.camera?.isOrthographicCamera) return null;
  g._pixelGrid ??= pixelGrid({ camera: e.camera, pixelsPerMeter: (g.tilesets[0]?.tileWidth ?? 1) / g.cell });
  g._pixelGrid.camera = e.camera;
  return g._pixelGrid;
}

/** parallax() for one drawn object of a grid, or null when the view cannot have it yet (frame() tries again) @internal */
function hookParallax(e, g, object, factor, where) {
  const grid = parallaxGrid(e, g);
  if (!grid) { if (DEV) warnOnce(coded('pixel-conflict', `[engine] grid '${g.name}' ${where}: parallax needs an orthographic camera; it starts when engine.camera is one`)); return null; }
  return parallax(object, { grid, factor, origin: g._parallaxOrigin ?? undefined });
}

/** The atlas material tiles draw with until the game sets tileset.material: cut out by alpha (a lit material, like every engine-made one; an unlit game sets tileset.material) @internal */
function atlasMaterial(map) {
  return neutralMaterial('tiles', { map, color: 0xffffff, alphaTest: 0.5 });
}

/** Load a tile set's atlas once (shared by every layer of the grid); resolves when set.material exists. A failed load warns once and never resolves: no tiles drawn @internal */
function loadSet(e, g, set) {
  return set._loading ??= new Promise(done => {
    const use = t => {
      if (g._dead) { done(); return; }
      // one mip level only: a smaller level would blend neighbouring tiles of the atlas together
      t.generateMipmaps = false; t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true;
      if (!set.imageWidth) { set.imageWidth = t.image.width; set.imageHeight = t.image.height; }
      set._atlas = t;
      if (set.material) giveAtlas(set); else set.material = atlasMaterial(t);
      done();
    };
    if (set.texture?.isTexture) use(set.texture);
    else e.assets.useTexture(set.texture, use, { where: `tileset '${set.name}'`, instead: 'its tiles are not drawn', opts: { pixelated: true } });
  });
}

/**
 * A material the game put on tileset.material without a map gets the loaded atlas: a game can set
 * new MeshBasicMaterial({ alphaTest: 0.5, toneMapped: false }) at any time (before the atlas loads, or after) without loading the image itself.
 * A material with its own map keeps it @internal
 */
function giveAtlas(set) {
  const m = set.material;
  if (!set._atlas || !m || m.map || !('map' in m)) return;
  m.map = set._atlas; m.needsUpdate = true;
}

/** Free what drawing made for a grid's tile sets (a material the game set is not touched) @internal */
export function freeTilesets(g) {
  for (const s of g.tilesets) if (s.material?.userData.purpose === 'tiles') { s.material.dispose(); s.material = null; s._loading = null; }
}

/** Write the four uv corners of a quad: flags are Tiled's flip bits, applied as Tiled does (diagonal first on the image, so vertical, horizontal, diagonal on a corner) @internal */
function writeUv(arr, at, [u0, v0, u1, v1], { flipX, flipY, flipD }, image) {
  for (let n = 0; n < 4; n++) {
    let [a, b] = image[n];
    if (flipY) b = 1 - b;
    if (flipX) a = 1 - a;
    if (flipD) [a, b] = [b, a];
    arr[at + n * 2] = a ? u1 : u0; arr[at + n * 2 + 1] = b ? v1 : v0;
  }
}

/** Tile shown now for a tile with frames (local id), by time in ms @internal */
function shown(set, local, ms) {
  const fr = set.animation(local);
  let total = 0; for (const f of fr) total += f.duration;
  let t = total > 0 ? ms % total : 0;
  for (const f of fr) { if (t < f.duration) return f.tileid; t -= f.duration; }
  return fr[0].tileid;
}

/**
 * Drawing of one tile layer: { frame(), stats(), dispose() } @internal
 * @param {any} e @param {import('./Layer.js').Layer} layer
 * @param {{ color: (data: Record<string, any>, cell: [number, number]) => any, lift: number } | null} paint  painted cells (a color per cell), or null for atlas tiles (cells { tile: gid })
 */
export function drawTileLayer(e, layer, paint) {
  const g = layer.grid, sets = g.tilesets, opt = typeof layer.opts.tiles === 'object' ? layer.opts.tiles : {}, depth = opt.depth ?? 0, fac = opt.parallax ?? null;
  const up = isUpright(layer), kind = up ? STAND : g.plane, corners = CORNERS[kind], image = IMAGE[kind];
  const facing = kind === 'xy' ? [0, 0, 1] : [0, 1, 0], base = [0, g.plane === 'xz' ? g.y ?? 0 : 0, 0];
  // in the mesh's own space: a ground row is cellDepth deep, an upright cell one cell tall (placeForView stretches it for the camera's pitch)
  const hx = g.cell / 2, hv = g.cellDepth / 2;
  /** @type {Map<string, { mesh: THREE.Mesh, used: any[], anim: any[], seen: boolean, par: any }>} */
  const chunks = new Map();
  const dirty = new Set();
  let all = true, visible = 0;
  const watch = (i, j) => {
    if (i == null) { all = true; return; }
    dirty.add(ck(i, j));
    // an upright cell changes the foot of the cells stacked above it (smaller j), which may sit in another chunk
    if (isUpright(layer)) for (let k = j - 1; layer._cells.has(i + ',' + k); k--) dirty.add(ck(i, k));
  };
  layer._watch.add(watch);
  if (!paint) for (const s of sets) loadSet(e, g, s).then(() => { all = true; });
  // painted cells: the layer's one material (drawn over the ground it lies on: a depth offset instead of a big lift keeps it glued to slopes), and the ground it hugs
  const own = paint ? neutralMaterial('decal', { vertexColors: true, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }) : null;
  let mat = own;
  const offGround = paint ? e.events.on('ground:change', () => { all = true; }) : null;   // dug / raised terrain: the same ground, new heights
  const ground = paint ? follows(() => e.ground, G => G.revision()) : null;   // another ground provider (a level came or left, setGround): the same check the ground chunks use
  const col = new THREE.Color();

  /** One chunk of painted cells: quads on the ground, a vertex color each */
  function paintGeometry(cells) {
    const pos = [], clr = [], idx = [], width = hx * (1 - 2 * GAP), depth = hv * (1 - 2 * GAP);
    let last = 0;   // height of the previous corner: a corner beyond the island borrows it instead of -Infinity
    for (const c of cells) {
      const [cx, cv] = g._map.center([c.i, c.j]), n = pos.length / 3;   // from the grid's mapping, so a replaced mapping draws where its cells are
      col.set(c.color);
      for (const [a, b] of CORNERS[g.plane]) {
        const x = cx + (a ? width : -width), v = cv + (b ? depth : -depth);
        if (g.plane === 'xy') pos.push(x, v, paint.lift);
        else pos.push(x, (last = g.y ?? surfaceOr(e, x, v, undefined, last)) + paint.lift, v);
        clr.push(col.r, col.g, col.b);
      }
      idx.push(n, n + 1, n + 2, n, n + 2, n + 3);
    }
    if (!idx.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(clr, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return { geo, used: [], anim: [] };
  }

  function geometryOf(cells) {
    if (paint) return paintGeometry(cells);
    const by = new Map();   // tile set index -> cells
    for (const c of cells) {
      const at = locateGid(sets, c.gid);
      if (!at || !at.set._atlas || !at.set.material) continue;   // no set owns the gid, or its atlas has not loaded yet (a game material may be there before it)
      const k = sets.indexOf(at.set);
      (by.get(k) ?? by.set(k, []).get(k)).push({ ...c, set: at.set, local: at.local });
    }
    const pos = [], nrm = [], uv = [], idx = [], used = [], anim = [], groups = [];
    for (const k of [...by.keys()].sort((a, b) => a - b)) {
      const start = idx.length;
      for (const c of by.get(k)) {
        const n = pos.length / 3, [cx, cv] = g._map.center([c.i, c.j]), f = splitGid(c.gid);
        if (up) {
          // the whole stack stands at its foot's z; this cell is k cells up it
          const foot = stack(layer, c.i, c.j).foot, [, fz] = g._map.center([c.i, foot]), z = opt.upright === 'edge' ? fz + hv : fz, y0 = (foot - c.j) * g.cell;
          for (const [a, b] of corners) { pos.push(cx + (a ? hx : -hx), y0 + b * g.cell, z); nrm.push(...facing); }
        } else {
          for (const [a, b] of corners) {
            const x = cx + (a ? hx : -hx), v = cv + (b ? hv : -hv);
            if (g.plane === 'xy') pos.push(x, v, 0); else pos.push(x, 0, v);
            nrm.push(...facing);
          }
        }
        const frames = c.set.animation(c.local), first = frames ? frames[0].tileid : c.local;
        if (frames) anim.push({ v: n, set: c.set, local: c.local, flags: f, cur: first });
        writeUv(uv, n * 2, c.set.uv(first), f, image);
        idx.push(n, n + 1, n + 2, n, n + 2, n + 3);
      }
      groups.push({ start, count: idx.length - start, materialIndex: used.length });
      used.push(sets[k]);
    }
    if (!idx.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    for (const gr of groups) geo.addGroup(gr.start, gr.count, gr.materialIndex);
    geo.computeBoundingSphere();
    return { geo, used, anim };
  }

  function dropChunk(key) {
    const c = chunks.get(key); if (!c) return;
    chunks.delete(key);
    c.par?.remove();
    c.mesh.material = [];   // only the geometry belongs to this chunk. The layer, tile sets or game still own the materials.
    e.remove(c.mesh);
  }

  function rebuild() {
    const byChunk = new Map();
    for (const [k, d] of layer._cells) {
      const [i, j] = k.split(',').map(Number), key = ck(i, j);
      if (!all && !dirty.has(key)) continue;
      const color = paint?.color(d, [i, j]);
      if (paint ? color == null : typeof d.tile !== 'number') continue;
      (byChunk.get(key) ?? byChunk.set(key, []).get(key)).push({ i, j, gid: d.tile, color });
    }
    if (all) {
      for (const key of chunks.keys()) dirty.add(key);
      for (const key of byChunk.keys()) dirty.add(key);
    }
    for (const key of dirty) {
      const made = byChunk.has(key) ? geometryOf(byChunk.get(key)) : null;
      if (!made) { dropChunk(key); continue; }
      let c = chunks.get(key);
      if (!c) {
        const mesh = new THREE.Mesh(made.geo, paint ? mat : made.used.map(s => s.material));
        mesh.name = `grid:${g.name}.${layer.name}[${key}]`; mesh.receiveShadow = !!paint;
        c = { mesh, used: [], anim: [], seen: false, par: null };
        mesh.onBeforeRender = () => { c.seen = true; };
        chunks.set(key, c);
        e.add(mesh, { owner: 'engine:grid' });
      } else { c.mesh.geometry.dispose(); c.mesh.geometry = made.geo; if (!paint) c.mesh.material = made.used.map(s => s.material); }
      c.used = made.used; c.anim = made.anim;
      c.mesh.userData.tiles = made.geo.index.count / 6;   // quads in this chunk
    }
    all = false; dirty.clear();
  }

  /** Rewrite the uv of animated quads whose frame changed, uploading only those quads */
  function animate(c, ms, cache) {
    const uv = c.mesh.geometry.attributes.uv, ranges = [];
    for (const a of c.anim) {
      const key = a.set.name + ':' + a.local;
      let t = cache.get(key); if (t === undefined) cache.set(key, t = shown(a.set, a.local, ms));
      if (t === a.cur) continue;
      a.cur = t;
      writeUv(uv.array, a.v * 2, a.set.uv(t), a.flags, image);
      const last = ranges[ranges.length - 1];
      if (last && last[0] + last[1] === a.v * 2) last[1] += 8; else ranges.push([a.v * 2, 8]);
    }
    if (!ranges.length) return;
    uv.clearUpdateRanges();
    for (const [s, n] of ranges) uv.addUpdateRange(s, n);
    uv.needsUpdate = true;
  }

  const drawn = {
    frame() {
      const inZone = e.world?.inZone(g) ?? true;
      if (ground?.sync(() => {})) all = true;
      if (all || dirty.size) rebuild();
      const ms = e.time.now('world') * 1000, cache = new Map();
      visible = 0;
      for (const c of chunks.values()) {
        if (c.seen) visible++;
        c.seen = false; c.mesh.visible = inZone;
        if (!paint) placeForView(e, c.mesh, depth, up, base);   // painted chunks hold world heights and stay put
        // a tile set whose material the game replaced: the chunk draws with the new one
        if (c.used.some((s, k) => c.mesh.material[k] !== s.material)) { for (const s of c.used) giveAtlas(s); c.mesh.material = c.used.map(s => s.material); }
        if (c.anim.length && inZone) animate(c, ms, cache);
        if (fac && !c.par) c.par = hookParallax(e, g, c.mesh, fac, `layer '${layer.name}'`);
      }
    },
    /** true: cells are { tile: gid } of the grid's tile sets (describe lists it as a tile layer) */
    atlas: !paint,
    /** painted layers only: the material the chunks draw with (layer.material); set one and every chunk takes it as given */
    /** chunks: all of them and those three.js drew last frame; animated: quads with frames */
    stats() { let animated = 0; for (const c of chunks.values()) animated += c.anim.length; return { chunks: { total: chunks.size, visible }, animated }; },
    dispose() {
      layer._watch.delete(watch); offGround?.remove();
      for (const key of chunks.keys()) dropChunk(key);
      own?.dispose();
    },
  };
  if (paint) Object.defineProperty(drawn, 'material', { enumerable: true, get: () => mat, set(m) { mat = m; for (const c of chunks.values()) c.mesh.material = m; } });
  return drawn;
}

/**
 * Drawing of a Tiled image layer (tiled.js images): one textured quad, its own material (atlasMaterial, swappable as mesh.material), handed to parallax() when it has a factor.
 * xy: where Tiled shows it. xz: a backdrop standing on the map's far edge (z = origin.z), stretched for the camera's pitch like an upright layer (placeForView),
 * its Tiled offsety moving it up or down the screen. repeatX / repeatY: the texture repeats over a quad
 * three map sizes wide (or tall) around the map.
 * Returns the grid.images entry { name, mesh, parallax } and frame() / dispose() for the module @internal
 * @param {any} e @param {import('./Grid.js').Grid} g
 * @param {{ name: string, order: number, image: string, at: [number, number], width: number, height: number, repeatX: boolean, repeatY: boolean, hidden: boolean, parallax: [number, number] | null }} def
 * @param {number} px  world size of one pixel of the map's art (cell / tile width)
 */
export function drawImageLayer(e, g, def, px) {
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), neutralMaterial('tiles', { color: 0xffffff, alphaTest: 0.5 }));
  mesh.name = `grid:${g.name}.image.${def.name}`; mesh.visible = !def.hidden;
  const entry = { name: def.name, mesh, parallax: null }, depth = def.order * g.cell * 0.01;
  const stand = g.plane === 'xz', base = stand ? [0, g.y ?? 0, g.origin.z] : [0, 0, 0];
  e.add(mesh, { owner: 'engine:grid' });
  e.assets.useTexture(def.image, tex => {
    const W = (def.width || tex.image.width) * px, H = (def.height || tex.image.height) * px;
    const t = def.repeatX || def.repeatY ? tex.clone() : tex;   // a clone shares the image: wrapping a texture the atlas also uses would change it there too
    t.generateMipmaps = false; t.minFilter = t.magFilter = THREE.NearestFilter;
    if (def.repeatX) t.wrapS = THREE.RepeatWrapping;
    if (def.repeatY) t.wrapT = THREE.RepeatWrapping;
    t.needsUpdate = true;
    if (mesh.material.userData.purpose === 'tiles') { mesh.material.map = t; mesh.material.needsUpdate = true; }
    // the quad in (a, b): a along x, b up the picture; [a0, a1] x [b0, b1] around the image's own rectangle [0, W] x [0, H] (b from its bottom edge)
    const b = g.bounds, mapW = b ? b.maxX - b.minX : W, mapH = b ? (g.plane === 'xy' ? b.maxY - b.minY : b.maxZ - b.minZ) : H;
    const [ax, top] = def.at;
    // shortcut: a repeating image spans the map plus one map size on each side; a view more than twice the map's width shows its end, make it follow the camera then
    const a0 = def.repeatX ? (b ? b.minX : ax) - mapW - ax : 0, a1 = def.repeatX ? (b ? b.maxX : ax + W) + mapW - ax : W;
    const b0 = def.repeatY ? -mapH - H : 0, b1 = def.repeatY ? mapH + 2 * H : H;
    // in the mesh's own space, up the picture is +y on both planes (base and the pitch stretch are placeForView's)
    const corner = (a, v) => (stand ? [ax + a, v - (top - g.origin.z) / g.cellDepth * g.cell, 0] : [ax + a, top - H + v, 0]);   // xz offsety: whole rows down the screen
    const pos = [], uv = [];
    for (const [a, v] of [[a0, b0], [a1, b0], [a1, b1], [a0, b1]]) { pos.push(...corner(a, v)); uv.push(a / W, v / H); }
    const geo = new THREE.BufferGeometry(), facing = [0, 0, 1];
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute([...facing, ...facing, ...facing, ...facing], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex([0, 1, 2, 0, 2, 3]);   // standing on both planes, facing +z
    geo.computeBoundingSphere();
    mesh.geometry.dispose(); mesh.geometry = geo;
  }, { where: `image layer '${def.name}' of grid '${g.name}'`, instead: 'it is not drawn', opts: { pixelated: true } });
  return {
    entry, factor: def.parallax,
    frame() {
      mesh.visible = !def.hidden && (e.world?.inZone(g) ?? true);
      placeForView(e, mesh, depth, stand, base);
      if (def.parallax && !entry.parallax && mesh.geometry.attributes.position) entry.parallax = hookParallax(e, g, mesh, def.parallax, `image layer '${def.name}'`);
    },
    dispose() {
      entry.parallax?.remove(); entry.parallax = null;
      if (mesh.material.userData.purpose === 'tiles') mesh.material.dispose();
      mesh.geometry.dispose(); e.remove(mesh);
    },
  };
}
