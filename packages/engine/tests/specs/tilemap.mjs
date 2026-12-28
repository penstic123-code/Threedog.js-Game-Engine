// Tile maps on grids (data only): the xy plane, tile sets, the Tiled .tmj / .tsj import, remove(), and the save diff of tile layers.
// Fixtures: public/fixtures/tiled/level.tmj (4x3, external terrain.tsj + embedded 'props' set, csv layer with flip flags, base64+zlib solid layer,
// an object layer), infinite.tmj (two chunks, a group layer), town.tmj (10 x 7 oblique town: ground, an upright 'edge' house three cells tall and solid, an upright
// 'center' tree, two repeating image layers with parallax 0.25 and 0.5 (one through a group), an object layer), all with 32 px tiles; the atlases are drawn by tests/tilemap/makeFixtures.mjs.
// The import specs run on the level test page (no drawing is looked at); the draw specs on tests/tilemap, with a screenshot of the side and the top view.
const URL = '/tests/level/index.html', DRAW = '/tests/tilemap/index.html';
const setup = async () => {
  if (!engine.grids) engine.use(window.grids());
  return engine.grids;
};
// In the page (halted, so game time only moves when stepped): step frames until a grid's atlas has loaded and its chunks are built. The runner's frames() waits for
// engine frames, which a halted engine never runs.
const settle = async name => { for (let n = 0; n < 300 && !(engine.grids.get(name).tilesets[0].material && engine.describe().grids[name].chunks?.total); n++) { engine.dev.step(1 / 30); await new Promise(r => setTimeout(r, 20)); } engine.dev.step(1 / 30); };
const FX = 0x80000000, FY = 0x40000000, FD = 0x20000000;

export const specs = [
  {
    name: '[guard] tilemap: rectangular grid placement, preview and nested visibility',
    url: '/tests/threads/',
    notRealWebGPU: 'Node grid and Tiled parser',
    async run({ check }) {
      const { Grid } = await import('../../modules/grid/Grid.js');
      const { makePreview } = await import('../../modules/grid/preview.js');
      const { parseTiledMap } = await import('../../modules/grid/tiled.js');
      const engine = { ground: { height: (x, z) => z > 3 ? 2 : 0 }, control: { position: () => ({ x: 0.5, z: 2 }) } };
      const grids = { _rule: () => ({ size: [1, 1] }), _must: () => grid, _previews: new Set() };
      const grid = new Grid(engine, grids, 'floor', { cell: [1, 4] });
      check('a cliff at the deep edge blocks placement', grid.check('item', [0, 0]).code === 'notFlat');
      engine.ground.height = () => -Infinity;
      check('no floor blocks placement but leaves a finite preview', grid.check('item', [0, 0]).code === 'wrongGround' && Number.isFinite(grid.toWorld([0, 0]).y));
      const { placed } = await import('../../modules/grid/ops.js');
      let code;
      try { placed(grid, { size: [1, 1] }, 'item', [0, 0], 0); } catch (error) { code = error.code; }
      check('preplaced and upstairs records need a real anchor', code === 'grids-misuse' && grid.check('item', [0, 0], { level: 1 }).code === 'wrongGround');
      engine.ground.height = x => x === 1 ? -Infinity : 0;
      grids._rule = () => ({ size: [2, 1], flat: Infinity });
      check('a hole at the center of a wide item cannot be bridged by preview fallback', grid.check('item', [0, 0]).code === 'wrongGround');
      grids._rule = () => ({ size: [1, 1] });
      engine.ground.height = () => -Infinity;
      for (const opts of [{ y: 3 }, { plane: 'xy' }]) {
        const fixed = new Grid(engine, grids, 'fixed', opts);
        check('fixed and wall grids ignore terrain', !fixed.check('item', [0, 0]).code);
      }
      engine.ground.height = () => 0;
      let view;
      const h = makePreview(engine, grids, { grid: 'floor', item: 'item', from: 'front', rotate: false, draw: () => ({ update(v) { view = v; } }) });
      h.frame();
      check('front advances a whole row with the same dimensions as the box', view.cell.join() === '0,1' && view.size.join() === '1,4' && h.ok);
      h.remove();
      const tile = { name: 'floor', type: 'tilelayer', width: 1, height: 1, data: [0] };
      const group = { name: 'hidden', type: 'group', visible: false, parallaxx: 0.5, layers: [
        { name: 'child', type: 'group', visible: true, parallaxx: 0.5, layers: [tile, { type: 'imagelayer', image: 'a.png', name: 'sky' }] },
      ] };
      const map = await parseTiledMap({ width: 1, height: 1, tilewidth: 16, layers: [group, tile] }, { url: 'file:///level.tmj', origin: [0, 0], cell: 1 });
      check('ancestry hides tiles and images, retains parallax and leaves siblings visible', map.layers[0].hidden && map.images[0].hidden
        && map.images[0].parallax[0] === 0.25 && !map.layers[1].hidden);
    },
  },
  {
    name: '[guard] tilemap: zone changes, late solid flags and rollback release walls, rays and delayed atlases',
    url: '/tests/threads/',
    notRealWebGPU: 'CPU grid ownership, with a delayed texture callback',
    async run({ check }) {
      const { grids } = await import('../../modules/grid/index.js');
      const { World } = await import('../../modules/world/World.js');
      const { Rays } = await import('../../core/scene/Rays.js');
      const { Colliders } = await import('../../modules/collision/Collision.js');
      const T = await import('three/webgpu');
      let deliver;
      const e = { assets: { useTexture(name, use) { deliver = use; } }, scene: new T.Scene(), time: { tick: 0 },
        ground: { height: () => 0 }, movement: { radius: 0.1, height: 1.8 }, i18n: { set() {} }, events: { on: () => ({ remove() {} }), emit() {} } };
      e.world = new World(e); e.rays = new Rays(e); e.colliders = new Colliders(e);
      const mod = grids(), G = mod.install(e, { track: h => h, ops: { define() {} } });
      e.grids = G;
      const hit = () => e.rays.cast([0.5, 2, 0.5], [0, -1, 0], { targets: 'all', far: 5 })?.grid;
      const walls = () => { let n = 0; e.colliders.forEachStatic(() => n++); return n; };
      e.world.zone = 'one';
      const undo = G.undoPoint();
      const g = G.add('room', { zone: 'one', y: 0, layers: { wall: [[0, 0, { tile: 1 }]] },
        tilesets: [{ name: 'stone', texture: 'wall.png', tileWidth: 16, tileHeight: 16, columns: 1, count: 1 }] });
      const layer = g.layer('wall', { solid: true, tiles: false });
      check('first options on an existing layer install its walls', walls() === 1 && hit() === 'room');
      e.world.zone = 'two'; mod.frame();
      layer.set([1, 0], { tile: 1 });
      check('off-zone edits keep the data without walls or ray hits', !walls() && !hit() && g.solid([1, 0]));
      e.world.zone = 'one'; mod.frame();
      check('returning restores both cells', walls() === 2 && hit() === 'room');
      undo();
      deliver(new T.Texture({ width: 16, height: 16 }));
      check('rollback releases both providers and a late atlas cannot create a material', !walls() && !hit() && !G.get('room') && !g.tilesets[0].material);
      mod.dispose();
    },
  },
  {
    name: '[guard] tilemap: empty chunks can be painted again',
    url: '/tests/threads/',
    notRealWebGPU: 'Node scene and chunk bookkeeping',
    async run({ check }) {
      const { Scene, MeshBasicMaterial } = await import('three/webgpu');
      const { sceneMethods } = await import('../../core/scene/sceneMethods.js');
      const { drawTileLayer } = await import('../../modules/grid/tileDraw.js');
      const scene = new Scene(), grid = { cell: 1, cellDepth: 4, plane: 'xz', y: 0, tilesets: [], _map: { center: p => p } };
      const layer = { grid, opts: {}, _cells: new Map(), _watch: new Set() };
      let inZone = true, disposed = 0;
      const draw = drawTileLayer({ scene, ...sceneMethods, ground: { revision: () => 0 }, world: { inZone: () => inZone },
        time: { now: () => 0 }, events: { on() {} }, assets: { shared: new Set(), forget() {} }, _poses: { forget() {} },
        gfx: { batching: { held: new Set() } } }, layer, { color: () => 0xffffff, lift: 0 });
      const material = draw.material = new MeshBasicMaterial();
      material.addEventListener('dispose', () => disposed++);
      const edit = present => {
        if (present) layer._cells.set('0,0', {}); else layer._cells.delete('0,0');
        for (const f of layer._watch) f(0, 0);
        draw.frame();
      };
      edit(true);
      const original = scene.children[0];
      original.geometry.computeBoundingBox();
      check('painted depth keeps the rectangular cell gap', Math.abs(original.geometry.boundingBox.max.z - 1.88) < 1e-5);
      grid.plane = 'xy';
      edit(false);
      check('clearing the last cell releases the mesh and its entry', !original.parent && draw.stats().chunks.total === 0);
      inZone = false; edit(true);
      check('filling that cell again mounts a fresh mesh in the correct zone', scene.children.length === 1 && scene.children[0] !== original && !scene.children[0].visible);
      const wall = scene.children[0].geometry;
      wall.computeBoundingBox();
      check('wall paint spans Y with a positive Z normal', Math.abs(wall.boundingBox.max.y - 1.88) < 1e-5 && wall.attributes.normal.getZ(0) > 0.99);
      inZone = true; draw.frame();
      check('the new chunk follows a zone change', scene.children[0]?.visible === true);
      draw.dispose();
      check('disposal drops the replacement and leaves the supplied material alone', !scene.children.length && !layer._watch.size && disposed === 0);
      material.dispose();
    },
  },
  {
    name: 'tilemap: import: cells (rows flipped to j up), flip flags, two tile sets with firstgid, objects, external tile set path',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const g = await G.loadTiled('lv', '/fixtures/tiled/level.tmj', { plane: 'xy' });
        const cells = n => g.layer(n).query().map(c => `${c.cell}:${c.data.tile}`);
        const ts = g.tilesets;
        return {
          size: g.size, plane: g.plane, ground: cells('ground'), walls: cells('walls'),
          sets: ts.map(t => [t.name, t.firstgid, t.count, t.columns, t.texture.replace(location.origin, '')]),
          solidProps: ts[0].props(1), anim: ts[0].animation(2), rect: ts[1].pixelRect(1), uv: ts[0].uv(5, 0),
          objects: g.objects.map(o => ({ ...o })), wallOpts: { solid: g.layer('walls').opts.solid, tiles: g.layer('walls').opts.tiles },
          groundOpts: g.layer('ground').opts.tiles, bounds: g.bounds, d: engine.describe().grids.lv,
          cellOf: g.toCell([1.5, 2.5]), world: g.toWorld([1, 2]),
        };
      }, setup.toString());
      check('map is 4x3 and the plane is xy', r.size.join() === '4,3' && r.plane === 'xy', JSON.stringify([r.size, r.plane]));
      // Tiled row 2 (bottom) is j = 0
      check('ground cells: rows are flipped (Tiled bottom row = j 0), gids keep their flip bits',
        r.ground.join('|') === `0,0:1|1,0:2|1,1:2|2,0:${(FY | FD | 2) >>> 0}|2,1:${(FX | 3) >>> 0}|3,0:9`, r.ground.join('|'));
      check('base64 + zlib layer decodes (gid 10 of the embedded set at [1, 0]); its layer property solid became layer option solid', r.walls.join() === '1,0:10' && r.wallOpts.solid === true, JSON.stringify([r.walls, r.wallOpts]));
      check('two tile sets: external terrain.tsj (firstgid 1, image resolved next to the .tsj) and the embedded one (firstgid 9)',
        JSON.stringify(r.sets) === JSON.stringify([['terrain', 1, 8, 4, '/fixtures/tiled/terrain.png'], ['props', 9, 2, 2, '/fixtures/tiled/props.png']]), JSON.stringify(r.sets));
      check('tile properties and animation come with the set; margin / spacing place a tile; uv is v-up', r.solidProps.solid === true && r.anim.length === 2 && r.anim[1].duration === 200
        && JSON.stringify(r.rect) === '{"x":19,"y":1,"w":16,"h":16}' && r.uv.join() === '0.25,0,0.5,0.5', JSON.stringify([r.solidProps, r.anim, r.rect, r.uv]));
      check('objects: point, rect (min corner, size) and tile object in world units of the plane, props kept',
        r.objects.length === 3 && r.objects[0].shape === 'point' && r.objects[0].x === 1 && r.objects[0].y === 2
        && r.objects[1].x === 2 && r.objects[1].y === 2 && r.objects[1].w === 2 && r.objects[1].h === 1 && r.objects[1].props.label === 'north' && r.objects[1].type === 'area'
        && r.objects[2].gid === 9 && r.objects[2].y === 0 && r.objects[2].w === 0.5 && r.objects[2].layer === 'things', JSON.stringify(r.objects));
      check('tile layers carry depth by order (toward the camera)', r.groundOpts.depth === 0 && r.wallOpts.tiles.depth === 0.01, JSON.stringify([r.groundOpts, r.wallOpts]));
      check('xy math: bounds, toCell from [x, y], toWorld puts j on y', JSON.stringify(r.bounds) === '{"minX":0,"maxX":4,"minY":0,"maxY":3,"minZ":0,"maxZ":0}'
        && r.cellOf.join() === '1,2' && r.world.x === 1.5 && r.world.y === 2.5 && r.world.z === 0, JSON.stringify([r.bounds, r.cellOf, r.world]));
      check('describe: plane, tilesets, tileLayers, from', r.d.plane === 'xy' && r.d.tilesets.terrain === 8 && r.d.tileLayers.walls.solid === true && r.d.tileLayers.ground.cells === 6 && r.d.from === '/fixtures/tiled/level.tmj', JSON.stringify(r.d));
    },
  },
  {
    name: 'tilemap: import infinite map (chunks, negative coordinates, group layer), origin on the pixel grid, XML and missing files refused with the fix',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const g = await G.loadTiled('inf', '/fixtures/tiled/infinite.tmj', { cell: 2, origin: [-4, 0] });   // 32 px tile / cell 2: a pixel is 0.0625 m
        const code = async p => { try { await p; return null; } catch (e) { return { code: e.code, msg: e.message }; } };
        const tmx = await code(G.loadTiled('x1', '/fixtures/tiled/level.tmx'));
        const off = await code(G.loadTiled('x2', '/fixtures/tiled/level.tmj', { origin: [0.01, 0] }));
        const missing = await code(G.loadTiled('x3', '/fixtures/tiled/nope.tmj'));
        return { layers: g.layers.map(l => l.name), cells: g.layers[0].query().map(c => `${c.cell}:${c.data.tile}`), size: g.size, bounds: g.bounds, tmx, off, missing, names: G.list().map(x => x.name) };
      }, setup.toString());
      // xz: Tiled's top row is j 0 (the far edge, smallest z: up the screen of a camera looking from +z), so the map reads as authored
      check('infinite map on xz: bounding box of the chunks, i from the left-most chunk, j = row from the top-most one (not flipped); group flattened to group/layer',
        r.size.join() === '4,4' && r.layers.join() === 'bg/far' && [...r.cells].sort().join('|') === '0,3:4|1,2:3|2,0:1|3,1:2', JSON.stringify([r.size, r.layers, r.cells]));
      check('bounds follow cell and origin', JSON.stringify(r.bounds) === '{"minX":-4,"maxX":4,"minZ":0,"maxZ":8}', JSON.stringify(r.bounds));
      check('[guard] .tmx names the Tiled export fix', r.tmx?.code === 'grids-misuse' && /Export As/.test(r.tmx.msg) && /XML/.test(r.tmx.msg), JSON.stringify(r.tmx));
      check('[guard] an origin off the pixel grid is refused with the nearest valid value', r.off?.code === 'grids-misuse' && /Nearest valid: \[0,0\]/.test(r.off.msg), JSON.stringify(r.off));
      check('[guard] a missing file names the url', r.missing?.code === 'grids-misuse' && /nope\.tmj/.test(r.missing.msg), JSON.stringify(r.missing));
      check('a refused load leaves no grid behind', r.names.join() === 'inf', r.names.join());
    },
  },
  {
    name: 'tilemap: xy plane by hand: toCell / toWorld / bounds on both planes, tile sets from definitions get firstgids, tile layer cells are plain { tile }',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const side = G.add('side', { cell: 0.5, origin: [10, 4], size: [8, 6], plane: 'xy', tilesets: [
          { name: 'a', texture: 'a.png', tileWidth: 16, tileHeight: 16, columns: 4, count: 8 },
          { name: 'b', texture: 'b.png', tileWidth: 16, tileHeight: 16, columns: 2, imageHeight: 32, props: { 1: { solid: true } } }] });
        const top = G.add('top', { cell: 1, origin: [-2, -3], size: [4, 4] });
        const bad = G.add.bind(G);
        let err = null; try { bad('oops', { plane: 'yz' }); } catch (e) { err = e.code; }
        return {
          cell: side.toCell([11.2, 5.1]), cell3: side.toCell([11.2, 5.1, 99]), world: side.toWorld([2, 3]), sb: side.bounds, tb: top.bounds, topCell: top.toCell(-1.5, -2.5), origin: side.origin, topOrigin: top.origin,
          sets: side.tilesets.map(t => [t.name, t.firstgid, t.count]), err, none: G.add('free', { plane: 'xy' }).bounds,
        };
      }, setup.toString());
      check('xy grid: cell from [x, y] (a third value is ignored), center on y, origin is [x, y]', r.cell.join() === '2,2' && r.cell3.join() === '2,2' && r.world.x === 11.25 && r.world.y === 5.75 && r.world.z === 0 && r.origin.y === 4 && r.origin.z === undefined,
        JSON.stringify([r.cell, r.world, r.origin]));
      check('bounds: xy has minY / maxY, xz has minZ / maxZ, unbounded is null', JSON.stringify(r.sb) === '{"minX":10,"maxX":14,"minY":4,"maxY":7,"minZ":0,"maxZ":0}' && JSON.stringify(r.tb) === '{"minX":-2,"maxX":2,"minZ":-3,"maxZ":1}' && r.none === null, JSON.stringify([r.sb, r.tb, r.none]));
      check('xz grid is unchanged: toCell(x, z), origin { x, z }', r.topCell.join() === '0,0' && r.topOrigin.z === -3 && r.topOrigin.y === undefined, JSON.stringify([r.topCell, r.topOrigin]));
      check('tile sets get firstgids in order and the row count from imageHeight', JSON.stringify(r.sets) === '[["a",1,8],["b",9,4]]', JSON.stringify(r.sets));
      check('[guard] an unknown plane is refused', r.err === 'grids-misuse', String(r.err));
    },
  },
  {
    name: 'tilemap: save: cells changed in an op save as a diff of two cells; the save may come before the map; remove() keeps the changes for the next load',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const url = '/fixtures/tiled/level.tmj';
        const g = await G.loadTiled('sv', url, { plane: 'xy' });
        const ground = g.layer('ground'), key = l => JSON.stringify(l.query().map(c => [c.cell, c.data.tile]));
        const original = key(ground);
        engine.ops.define('t.edit', { run: () => { ground.clear([0, 0]); ground.set([3, 1], { tile: 5 }); } });   // one authored cell dug, one new cell
        const cleanBefore = JSON.stringify(G.toJSON());
        engine.ops.run('t.edit', {}, { source: 'test' });
        const edited = key(ground), saved = JSON.parse(JSON.stringify(G.toJSON()));
        const explain = engine.explain({ grid: { grid: 'sv', cell: [3, 1] } }).text;
        engine.saves.save('tm-save');
        // the save comes first, the map after: remove the grid, load, then load the map again
        g.remove();
        await engine.saves.load('tm-save');
        const g2 = await G.loadTiled('sv', url, { plane: 'xy' });
        const afterLoad = key(g2.layer('ground')), wallsSame = g2.layer('walls').count === 1;
        // remove() alone keeps the player's changes too
        g2.remove();
        const savedWhileGone = JSON.parse(JSON.stringify(G.toJSON()));
        const g3 = await G.loadTiled('sv', url, { plane: 'xy' });
        const afterRemove = key(g3.layer('ground'));
        // an unchanged map saves nothing
        engine.ops.define('t.undo', { run: () => { g3.layer('ground').set([0, 0], { tile: 1 }); g3.layer('ground').clear([3, 1]); } });
        engine.ops.run('t.undo', {}, { source: 'test' });
        return { original, cleanBefore, edited, saved, afterLoad, wallsSame, savedWhileGone, afterRemove, cleanAfter: JSON.stringify(G.toJSON()), explain, edits: engine.describe().grids.sv.edited };
      }, setup.toString());
      check('an untouched map saves nothing', r.cleanBefore === '{}', r.cleanBefore);
      check('the save holds only the two changed cells (one set, one clear), not the 6 authored ones', JSON.stringify(r.saved) === '{"sv":{"ground":{"set":[[3,1,{"tile":5}]],"clear":[[0,0]]}}}', JSON.stringify(r.saved));
      check('save before the map: loadTiled afterwards shows the two changes and the rest equals the authored cells', r.afterLoad === r.edited && r.edited !== r.original && r.wallsSame, JSON.stringify([r.afterLoad, r.edited]));
      check('remove() leaves the diff in the save, and the next grid of that name takes it', JSON.stringify(r.savedWhileGone) === JSON.stringify(r.saved) && r.afterRemove === r.edited, JSON.stringify([r.savedWhileGone, r.afterRemove]));
      check('putting every cell back to its authored value empties the save again', r.cleanAfter === '{}', r.cleanAfter);
      check('explain cell: names the tile and says player change / authored', /ground: tile 5 = 'terrain' #4 .*changed by the player/.test(r.explain), r.explain);
    },
  },
  {
    name: 'tilemap: remove: the name is free again, layers of a removed grid refuse, describe no longer lists it, placed records stop occupying',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const g = G.add('rm', { cell: 1, origin: [0, 0], size: [4, 4], y: 0 });
        G.define('rm-crate', { size: [1, 1] });
        engine.ops.run('grid.place', { grid: 'rm', item: 'rm-crate', cell: [1, 1] }, { source: 'test' });
        const had = g.at([1, 1]) !== null, soil = g.layer('soil');
        g.remove(); g.remove();   // twice is fine
        let layerErr = null; try { g.layer('x'); } catch (e) { layerErr = e.code; }
        const gone = G.get('rm') === undefined && engine.describe().grids?.rm === undefined;
        const again = G.add('rm', { cell: 1, origin: [0, 0], size: [4, 4], y: 0 });
        return { had, layerErr, gone, again: again !== g && again.at([1, 1]) !== null, soilCells: soil.count };
      }, setup.toString());
      check('remove: gone from get / describe, layers refuse, a removed grid can be added again and its placed record takes its cell back', r.had && r.gone && r.layerErr === 'grids-misuse' && r.again, JSON.stringify(r));
    },
  },
  {
    name: 'tilemap: draw: chunks of 32 x 32, off-screen chunks are not drawn, one edited cell rebuilds one chunk, flip bits turn the uv, a missing atlas draws nothing',
    url: DRAW,
    async run({ check, ev, frames }) {
      await ev(() => {
        engine.dev.halt();
        const G = engine.grids;
        const g = G.add('w', { cell: 1, origin: [0, 0], size: [80, 6], plane: 'xy', tilesets: [{ name: 'terrain', texture: '/fixtures/tiled/terrain.png', tileWidth: 32, tileHeight: 32, columns: 4, count: 8, imageWidth: 128, imageHeight: 64 }] });
        const ground = g.layer('ground', { tiles: {} }), over = g.layer('over', { tiles: { depth: 0.01 } });
        engine.ops.define('t.fill', { run: () => { for (let i = 0; i < 80; i++) for (let j = 0; j < 2; j++) ground.set([i, j], { tile: 1 + ((i + j) % 2) * 4 }); over.set([2, 1], { tile: 0x80000000 + 6 }); } });
        engine.ops.run('t.fill', {}, { source: 'test' });
        const bad = G.add('bad', { cell: 1, origin: [0, 20], size: [4, 4], plane: 'xy', tilesets: [{ name: 'nope', texture: '/fixtures/tiled/missing.png', tileWidth: 32, tileHeight: 32, columns: 4, count: 8 }] });
        bad.layer('l', { tiles: {} }).set([0, 0], { tile: 1 });
      });
      const r = await ev(async (src) => {
        await (0, eval)('(' + src + ')')('w');
        const mesh = n => engine.scene.getObjectByName(n);
        const names = []; engine.scene.traverse(o => { if (o.name.startsWith('grid:w.')) names.push(o.name); });
        engine.dev.step(1 / 30);   // one more frame: the visible count is what the last render drew
        const d = engine.describe().grids;
        const ids = () => Object.fromEntries(['0,0', '1,0', '2,0'].map(k => [k, mesh(`grid:w.ground[${k}]`).geometry.uuid]));
        const before = ids();
        const mat = mesh('grid:w.ground[0,0]').material[0];
        engine.ops.define('t.dig', { run: () => engine.grids.get('w').layer('ground').clear([40, 1]) });
        engine.ops.run('t.dig', {}, { source: 'test' });
        engine.dev.step(1 / 30);
        const after = ids();
        const quads = mesh('grid:w.ground[1,0]').geometry.index.count / 6;
        // the flipped cell [2, 1] on 'over': corner (0,0) of a horizontally flipped tile reads the tile's right edge
        const ov = mesh('grid:w.over[0,0]'), t = engine.grids.get('w').tilesets[0], rect = t.uv(5), uv = ov.geometry.attributes.uv.array;
        return { names, d: d.w, bad: d.bad, before, after, quads, uv: Array.from(uv.slice(0, 8)), rect, mapNearest: mat.map.minFilter === THREE.NearestFilter && !mat.map.generateMipmaps,
          alphaTest: mat.alphaTest, transparent: mat.transparent, pos: (ov.updateMatrixWorld(), Array.from(ov.geometry.attributes.position.clone().applyMatrix4(ov.matrixWorld).array.slice(0, 12))) };
      }, settle.toString());
      check('80 x 6 cells on two layers: 3 chunks of ground + 1 of the overlay', r.d.chunks.total === 4 && r.names.length === 4, JSON.stringify([r.d.chunks, r.names]));
      check('only the chunks on screen are drawn: the ground chunk at x 0..31 (and the overlay) show, 32..63 and 64..79 do not', r.d.chunks.visible === 2, JSON.stringify(r.d.chunks));
      check('one edited cell rebuilds only its own chunk (the other two keep their geometry)', r.before['0,0'] === r.after['0,0'] && r.before['2,0'] === r.after['2,0'] && r.before['1,0'] !== r.after['1,0'] && r.quads === 63, JSON.stringify([r.before, r.after, r.quads]));
      check('cut-out, not transparent (depth buffer decides who is in front); atlas has no mip levels', r.mapNearest && r.alphaTest === 0.5 && r.transparent === false, JSON.stringify([r.mapNearest, r.alphaTest, r.transparent]));
      check('flipX: corner (0,0) reads the right edge of the tile, corner (1,0) the left edge; v is untouched', r.uv[0] === r.rect[2] && r.uv[1] === r.rect[1] && r.uv[2] === r.rect[0] && r.uv[3] === r.rect[1], JSON.stringify([r.uv, r.rect]));
      check('xy quads stand at z = layer depth', Math.abs(r.pos[2] - 0.01) < 1e-6 && Math.abs(r.pos[5] - 0.01) < 1e-6, JSON.stringify(r.pos));
      check('[guard] a tile set whose image is missing draws nothing and does not break the others (describe shows 0 chunks)', r.bad.chunks.total === 0, JSON.stringify(r.bad));
    },
  },
  {
    name: 'tilemap: draw: a material the game sets on a tile set before its atlas has loaded gets the atlas as its map and draws with it; one with its own map keeps it',
    url: DRAW,
    async run({ check, ev, page }) {
      const r = await ev(async src => {
        engine.dev.halt(); engine.cameras.live().rig.cut('side'); engine.dev.step(1 / 30);
        const def = n => ({ name: n, texture: '/fixtures/tiled/terrain.png?' + n, tileWidth: 32, tileHeight: 32, columns: 4, count: 8 });
        const g = engine.grids.add('mat', { cell: 1, origin: [2, 2], size: [4, 2], plane: 'xy', tilesets: [def('basic'), def('own')] });
        // set at once, before the atlas can have loaded: unlit, no map
        const basic = g.tilesets[0].material = new THREE.MeshBasicMaterial({ alphaTest: 0.5, toneMapped: false });
        const ownMap = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); ownMap.needsUpdate = true;
        const own = g.tilesets[1].material = new THREE.MeshBasicMaterial({ map: ownMap, alphaTest: 0.5, toneMapped: false });
        const before = basic.map;
        const l = g.layer('l', { tiles: {} });
        engine.ops.define('t.mat', { run: () => { l.set([0, 0], { tile: 1 }); l.set([2, 0], { tile: 9 }); } });
        engine.ops.run('t.mat', {}, { source: 'test' });
        await (0, eval)('(' + src + ')')('mat');
        for (let n = 0; n < 4; n++) engine.dev.step(1 / 30);
        const mesh = engine.scene.getObjectByName('grid:mat.l[0,0]');
        return { before: before ?? null, map: basic.map?.image?.width ?? null, kept: g.tilesets[0].material === basic && mesh.material.includes(basic) && mesh.material.includes(own), ownKept: own.map === ownMap };
      }, settle.toString());
      const b = (await page.screenshot({ type: 'png' })).toString('base64');
      // the plain tile's dark mark (top-left) and its body: the atlas is really drawn through the game's material
      const px = await ev(async b64 => {
        const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
        const c = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0);
        const at = (x, y) => { const v = new THREE.Vector3(x, y, 0).project(engine.camera); return c.getImageData(Math.round((v.x + 1) / 2 * img.width), Math.round((1 - v.y) / 2 * img.height), 1, 1).data[0]; };
        return { mark: at(2.12, 2.88), body: at(2.7, 2.3), own: at(4.5, 2.5) };
      }, b);
      check('before the load the material has no map; after it the atlas (128 px wide) is its map and the chunk draws with the game material', r.before === null && r.map === 128 && r.kept, JSON.stringify(r));
      check('a material with its own map keeps it', r.ownKept, JSON.stringify(r));
      check('screenshot: the tile shows the atlas through the unlit material (dark mark, lighter body); the own-map tile is white', px.mark < 20 && px.body > px.mark + 25 && px.own > px.body + 100, JSON.stringify(px));
      await ev(() => engine.grids.get('mat').remove());
    },
  },
  {
    name: 'tilemap: draw: animated tile rewrites only its quads and uploads only those ranges; time stands still while halted; zone hides; xz grid lies flat; remove frees',
    url: DRAW,
    async run({ check, ev, frames }) {
      await ev(() => {
        engine.dev.halt();
        const g = engine.grids.add('a', { cell: 1, origin: [0, 0], size: [8, 4], plane: 'xy', zone: 'cave', tilesets: [{ name: 'terrain', texture: '/fixtures/tiled/terrain.png', tileWidth: 32, tileHeight: 32, columns: 4, count: 8, imageWidth: 128, imageHeight: 64,
          animation: { 2: [{ tileid: 2, duration: 100 }, { tileid: 3, duration: 200 }] } }] });
        const l = g.layer('l', { tiles: {} });
        // gid 3 = local 2, the animated tile: cells 3 and 5; the rest is still tile 1
        engine.ops.define('t.fill', { run: () => { for (let i = 0; i < 8; i++) l.set([i, 0], { tile: i === 3 || i === 5 ? 3 : 2 }); } });
        engine.ops.run('t.fill', {}, { source: 'test' });
      });
      const r = await ev(async (src) => {
        await (0, eval)('(' + src + ')')('a');
        const g = engine.grids.get('a'), set = g.tilesets[0], mesh = engine.scene.getObjectByName('grid:a.l[0,0]'), uv = mesh.geometry.attributes.uv;
        const key = a => Array.from(a).map(x => +x.toFixed(6)).join();
        const corner = k => key(uv.array.slice(k * 8, k * 8 + 2));   // lower-left uv of quad k (unflipped)
        const rows = () => Array.from({ length: 8 }, (_, k) => corner(k));
        const still = key(set.uv(1).slice(0, 2)), f2 = key(set.uv(2).slice(0, 2)), f3 = key(set.uv(3).slice(0, 2));
        const out = { animated: engine.describe().grids.a.animated, still, f2, f3 };
        // game time only moves when stepped: walk it to a chosen point of the 300 ms cycle (frame 1 until 100 ms, frame 2 until 300 ms)
        const goTo = ms => { const now = engine.time.now('world') * 1000; engine.dev.step((((ms - now) % 300) + 300) % 300 / 1000 || 0.3); };
        const ranges = [], add = uv.addUpdateRange.bind(uv); uv.addUpdateRange = (s0, n) => { ranges.push({ start: s0, count: n }); add(s0, n); };
        goTo(50); out.row0 = rows();
        const v0 = uv.version, copy = [...uv.array], r0 = ranges.length;
        goTo(150);   // inside the 200 ms frame
        out.row1 = rows(); out.ranges = ranges.slice(r0); out.bumped = uv.version > v0;
        out.others = copy.every((x, n) => (n >= 24 && n < 32) || (n >= 40 && n < 48) || uv.array[n] === x);
        const v1 = uv.version;
        goTo(250);   // the same frame: nothing rewritten, nothing uploaded
        out.quiet = uv.version === v1;
        goTo(350);   // 50 ms into the next cycle: back to the first frame
        out.row2 = rows();
        // zone: the chunk hides when the world is in another zone
        engine.world.zone = 'town'; engine.dev.step(1 / 30); out.hidden = mesh.visible === false;
        engine.world.zone = 'cave'; engine.dev.step(1 / 30); out.shown = mesh.visible === true;
        // an xz grid lies flat at grid.y, its depth toward the camera, facing +y
        const top = engine.grids.add('t', { cell: 1, origin: [0, 0], size: [4, 4], y: 0.5, tilesets: [{ name: 'terrain', texture: '/fixtures/tiled/terrain.png', tileWidth: 32, tileHeight: 32, columns: 4, count: 8, imageWidth: 128, imageHeight: 64 }] });
        const tl = top.layer('l', { tiles: { depth: 0.02 } });
        engine.ops.define('t.top', { run: () => tl.set([1, 2], { tile: 2 }) });
        engine.ops.run('t.top', {}, { source: 'test' });
        await (0, eval)('(' + src + ')')('t');
        // world corners: the geometry is in the mesh's space, grid.y and the layer depth are on the mesh (tileDraw.js placeForView)
        const tm = engine.scene.getObjectByName('grid:t.l[0,0]'), tn = tm.geometry.attributes.normal.array;
        tm.updateMatrixWorld();
        const tp = Array.from(tm.geometry.attributes.position.clone().applyMatrix4(tm.matrixWorld).array);
        out.flat = { ys: [tp[1], tp[4], tp[7], tp[10]], xs: [tp[0], tp[3], tp[6], tp[9]], zs: [tp[2], tp[5], tp[8], tp[11]], n: Array.from(tn.slice(0, 3)), toward: engine.camera.getWorldDirection(new THREE.Vector3()).negate().multiplyScalar(0.02).toArray() };
        // the winding faces +y: (p1 - p0) x (p2 - p0) has a positive y part
        const a = [tp[3] - tp[0], tp[5] - tp[2]], b = [tp[6] - tp[0], tp[8] - tp[2]];
        out.up = a[1] * b[0] - a[0] * b[1];
        out.descr = engine.describe().grids.t;
        engine.grids.get('a').remove();
        out.gone = engine.scene.getObjectByName('grid:a.l[0,0]') === undefined && engine.describe().grids.a === undefined;
        return out;
      }, settle.toString());
      check('describe counts the two animated quads', r.animated === 2, String(r.animated));
      check('at 50 ms the animated cells show their first frame (tile 2), the others the still tile', r.row0[3] === r.f2 && r.row0[5] === r.f2 && r.row0.filter((_, k) => k !== 3 && k !== 5).every(x => x === r.still), JSON.stringify(r.row0));
      check('at 150 ms they show tile 3; only those two quads are rewritten and only their two uv ranges are uploaded', r.row1[3] === r.f3 && r.row1[5] === r.f3 && r.others && r.bumped
        && JSON.stringify(r.ranges) === JSON.stringify([{ start: 24, count: 8 }, { start: 40, count: 8 }]), JSON.stringify([r.row1, r.ranges, r.others]));
      check('inside the same frame nothing is rewritten; at 350 ms the first frame is back', r.quiet && r.row2[3] === r.f2, JSON.stringify([r.quiet, r.row2[3]]));
      check('zone: the tiles hide in another zone and return', r.hidden && r.shown, JSON.stringify([r.hidden, r.shown]));
      // layer depth (0.02) goes toward whatever camera looks, so it never moves the layer on screen
      const [tx, ty, tz] = r.flat.toward, near = (a, b) => Math.abs(a - b) < 1e-6;
      check('xz grid: quads lie flat at grid.y (0.5) moved depth 0.02 toward the camera, cell [1, 2] spans x 1..2 and z 2..3, normal +y, winding faces +y',
        r.flat.ys.every(y => near(y, 0.5 + ty)) && near(Math.min(...r.flat.xs), 1 + tx) && near(Math.max(...r.flat.xs), 2 + tx) && near(Math.min(...r.flat.zs), 2 + tz) && near(Math.max(...r.flat.zs), 3 + tz) && r.flat.n.join() === '0,1,0' && r.up > 0, JSON.stringify([r.flat, r.up]));
      check('remove(): its chunks leave the scene and describe', r.gone, String(r.gone));
    },
  },
  {
    name: 'tilemap: draw: look: side view of the fixture map and top view of an xz grid, read back from screenshots (tile art up toward +j, flip bits, animation frames differ)',
    url: DRAW,
    async run({ check, ev, page }) {
      await ev(async () => {
        engine.dev.halt();
        await engine.grids.loadTiled('lv', '/fixtures/tiled/level.tmj', { plane: 'xy' });
        engine.cameras.live().rig.cut('side');
      });
      await ev(async src => (0, eval)('(' + src + ')')('lv'), settle.toString());
      const shot = async name => { const b = await page.screenshot({ type: 'png' }); if (process.env.TILEMAP_SHOTS) (await import('node:fs')).writeFileSync(`${process.env.TILEMAP_SHOTS}/${name}.png`, b); return b.toString('base64'); };
      // brightness of the screenshot at a point inside a cell: fx, fy in 0..1 from the cell's top-left corner; null when the corner is off the picture
      const sample = (b64, grid, cells) => ev(async ({ b, grid, cells }) => {
        const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b)).blob());
        const c = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0);
        const g = engine.grids.get(grid), cam = engine.camera; cam.updateMatrixWorld();
        const out = { bg: c.getImageData(4, 4, 1, 1).data[0] };
        for (const [name, [i, j], fx, fy] of cells) {
          // the cell's top edge on screen: +y side on xy, -z side on xz (the camera looks from +z)
          const w = g.plane === 'xy' ? new THREE.Vector3(g.origin.x + (i + fx) * g.cell, g.origin.y + (j + 1 - fy) * g.cell, 0) : new THREE.Vector3(g.origin.x + (i + fx) * g.cell, 0, g.origin.z + (j + fy) * g.cellDepth);
          const v = w.project(cam);
          out[name] = c.getImageData(Math.round((v.x + 1) / 2 * img.width), Math.round((1 - v.y) / 2 * img.height), 1, 1).data[0];
        }
        return out;
      }, { b: b64, grid, cells });
      const A = 0.12, Z = 0.88;
      const side = await sample(await shot('side'), 'lv', [['mid', [0, 0], 0.5, 0.5], ['tl', [1, 1], A, A], ['tr', [1, 1], Z, A], ['flipXtl', [2, 1], A, A], ['flipXtr', [2, 1], Z, A], ['rotTr', [2, 0], Z, A], ['rotTl', [2, 0], A, A], ['empty', [0, 2], 0.5, 0.5]]);
      check('side view: tiles are drawn (a filled cell is not the background, an empty cell is)', side.mid !== side.bg && side.empty === side.bg, JSON.stringify(side));
      check('side view: the dark mark is top-left on a plain tile, top-right on a horizontally flipped one, and a diagonal + vertical flip turns it a quarter (top-right, top-left clear)',
        side.tl < 20 && side.tr > 20 && side.flipXtr < 20 && side.flipXtl > 20 && side.rotTr < 20 && side.rotTl > 20, JSON.stringify(side));
      // animation: the fixture's tile at cell [2, 1] shows two different tiles at two times of its cycle
      const frameAt = ms => ev(ms => { const now = engine.time.now('world') * 1000; engine.dev.step((((ms - now) % 300) + 300) % 300 / 1000 || 0.3); }, ms);
      await frameAt(50); const a = await sample(await shot('side-a'), 'lv', [['c', [2, 1], 0.5, 0.5]]);
      await frameAt(150); const b = await sample(await shot('side-b'), 'lv', [['c', [2, 1], 0.5, 0.5]]);
      check('animation: the cell [2, 1] shows tile 2 at 50 ms and tile 3 at 150 ms (two different grays)', a.c !== b.c, JSON.stringify([a, b]));
      // top view: an xz grid seen from above by a camera on the +z side, up on the screen is -z
      await ev(async () => {
        const g = engine.grids.add('top', { cell: 1, origin: [2, 1], size: [4, 3], tilesets: engine.grids.get('lv').tilesets.map(t => ({ name: t.name, texture: t.texture, tileWidth: t.tileWidth, tileHeight: t.tileHeight, columns: t.columns, count: t.count, firstgid: t.firstgid, imageWidth: t.imageWidth, imageHeight: t.imageHeight, props: {} })) });
        const l = g.layer('ground', { tiles: {} });
        engine.ops.define('t.top', { run: () => { l.set([0, 0], { tile: 2 }); l.set([1, 2], { tile: 2 }); l.set([2, 1], { tile: 0x80000000 + 2 }); } });
        engine.ops.run('t.top', {}, { source: 'test' });
        engine.cameras.live().rig.cut('top');
      });
      await ev(async src => { await (0, eval)('(' + src + ')')('top'); for (let n = 0; n < 4; n++) engine.dev.step(1 / 30); }, settle.toString());
      const top = await sample(await shot('top'), 'top', [['tl', [0, 0], A, A], ['tr', [0, 0], Z, A], ['highTl', [1, 2], A, A], ['flipTr', [2, 1], Z, A], ['flipTl', [2, 1], A, A], ['empty', [3, 2], 0.5, 0.5]]);
      check('top view: tiles lie on the ground; the dark mark is at the top-left of the picture, so tile art points toward -z (up the screen), not mirrored; flipX moves it right',
        top.tl < 20 && top.tr > 20 && top.highTl < 20 && top.flipTr < 20 && top.flipTl > 20 && top.empty === top.bg, JSON.stringify(top));
    },
  },
  {
    name: 'tilemap: cells: sweep stops at the first solid cell (fast, thin wall), slides along a wall, one-way platforms, solid by tile property',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const g = G.add('sw', { cell: 1, plane: 'xy', origin: [0, 0], size: [10, 6], tilesets: [{ name: 'p', texture: '/fixtures/tiled/terrain.png', tileWidth: 8, tileHeight: 8, columns: 2, count: 4, props: { 1: { solid: true } } }] });
        engine.ops.define('t.fill', { run: () => {
          const w = g.layer('walls', { solid: true }); for (let j = 0; j < 6; j++) w.set([5, j], { id: 1 });   // a wall one cell thick at i = 5
          const f = g.layer('floor', { solid: true }); for (let i = 0; i < 10; i++) f.set([i, 0], { id: 1 });   // the floor row
          g.layer('plat', { oneWay: true }).set([2, 3], { id: 1 });
          g.layer('t', { tiles: {} }).set([8, 2], { tile: 2 });   // gid 2 = local 1: solid by property
        } });
        engine.ops.run('t.fill', {}, { source: 'test' });
        const box = (x, y) => ({ x, y, w: 0.8, h: 1.6 });
        const fast = g.sweep(box(1.5, 2.5), 30, 0);              // 30 cells in one move through a one cell wall
        const left = g.sweep(box(4.5, 2.5), -3, 0);              // away from the wall, nothing in the way
        const slide = g.sweep(box(4.2, 2.5), 2, -0.5);           // into the wall and down: stopped on x, still falls on y
        const landed = g.sweep(box(1.5, 3), 0, -30);             // falls onto the floor row
        const upThrough = g.sweep(box(2.5, 1.9), 0, 2);          // rises through the one-way cell [2, 3]
        const standOn = g.sweep(box(2.5, 5.5), 0, -5);           // drops onto it
        const inside = g.sweep(box(2.5, 3.5), 0, -0.1);          // already overlapping the platform: not caught
        const prop = g.sweep(box(6.5, 2.5), 3, 0);               // the tile with property solid at [8, 2]
        return { fast, left, slide, landed, upThrough, standOn, inside, prop, solids: [g.solid([5, 2]), g.solid([2, 3]), g.solid([8, 2]), g.solid([8, 3])], oneWay: [g.oneWay([2, 3]), g.oneWay([5, 2])], explain: engine.explain({ grid: { grid: 'sw', cell: [8, 2] } }).text };
      }, setup.toString());
      const near = (a, b) => Math.abs(a - b) < 1e-6;
      check('a fast box stops at the wall face (x = 5 - 0.4) and reports hitX +1', near(r.fast.x, 4.6) && r.fast.hitX === 1 && r.fast.y === 2.5, JSON.stringify(r.fast));
      check('moving away from a wall is free', near(r.left.x, 1.5) && r.left.hitX === 0, JSON.stringify(r.left));
      check('a box sliding into a wall keeps falling: x stopped, y moved', near(r.slide.x, 4.6) && r.slide.hitX === 1 && near(r.slide.y, 2) && r.slide.hitY === 0, JSON.stringify(r.slide));
      check('falling lands on the floor row top (y = 1 + 0.8) and hitY is -1', near(r.landed.y, 1.8) && r.landed.hitY === -1, JSON.stringify(r.landed));
      check('a one-way cell lets a rising box through', near(r.upThrough.y, 3.9) && r.upThrough.hitY === 0, JSON.stringify(r.upThrough));
      check('a falling box is held on a one-way cell (bottom on the cell top y = 4), one that already overlaps it falls on',
        near(r.standOn.y, 4.8) && r.standOn.hitY === -1 && near(r.inside.y, 3.4) && r.inside.hitY === 0, JSON.stringify([r.standOn, r.inside]));
      check('a tile property solid stops a box like a solid layer', near(r.prop.x, 7.6) && r.prop.hitX === 1, JSON.stringify(r.prop));
      check('grid.solid / oneWay agree: a solid layer, a one-way layer is not solid, a tile property, an empty cell',
        r.solids.join() === 'true,false,true,false' && r.oneWay.join() === 'true,false', JSON.stringify([r.solids, r.oneWay]));
      check('explain names why a cell is solid', /solid: yes, tile #1 of 'p' has the property solid/.test(r.explain), r.explain);
    },
  },
  {
    name: 'tilemap: cells: rays.cast hits the first solid cell on an xy and an xz grid (with cell), a changed cell changes the hit, remove() takes the provider away',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const xy = G.add('ry', { cell: 1, plane: 'xy', origin: [0, 0], size: [10, 5] });
        const xz = G.add('rz', { cell: 2, origin: [300, 300], size: [10, 10], y: 0 });
        engine.ops.define('t.walls', { run: () => { xy.layer('w', { solid: true }).set([4, 2], { id: 1 }); xy.layer('w').set([7, 2], { id: 1 }); xz.layer('w', { solid: true }).set([3, 1], { id: 1 }); } });
        engine.ops.define('t.dig', { run: () => xy.layer('w').clear([4, 2]) });
        engine.ops.run('t.walls', {}, { source: 'test' });
        const cast = (o, d) => engine.rays.cast(o, d, { targets: 'all' });
        const side = cast({ x: 0.5, y: 2.5, z: 0 }, { x: 1, y: 0, z: 0 });      // along the row: wall at i = 4, left face x = 4
        const front = cast({ x: 4.5, y: 2.5, z: 10 }, { x: 0, y: 0, z: -1 });   // from the camera side: front face z = +0.5
        const miss = cast({ x: 0.5, y: 4.5, z: 0 }, { x: 1, y: 0, z: 0 });      // a row without walls
        const down = cast({ x: 307, y: 5, z: 303 }, { x: 0, y: -1, z: 0 });      // xz: onto the top of cell [3, 1] (x 306..308, z 302..304), top at y = 2
        const aslant = cast({ x: 300.5, y: 1, z: 303 }, { x: 1, y: 0, z: 0 });   // along z = 303 at wall height: hits its west face at x = 306
        engine.ops.run('t.dig', {}, { source: 'test' });
        const afterDig = cast({ x: 0.5, y: 2.5, z: 0 }, { x: 1, y: 0, z: 0 });
        xy.remove(); xz.remove();
        const gone = cast({ x: 0.5, y: 2.5, z: 0 }, { x: 1, y: 0, z: 0 });
        const p = h => h && { d: +h.distance.toFixed(4), n: [h.normal.x, h.normal.y, h.normal.z], cell: h.cell, grid: h.grid, pt: [h.point.x, h.point.y, h.point.z].map(v => +v.toFixed(4)) };
        return { side: p(side), front: p(front), miss: p(miss), down: p(down), aslant: p(aslant), afterDig: p(afterDig), gone: p(gone) };
      }, setup.toString());
      check('along an xy row the first wall cell is hit on its left face, with cell and grid', r.side && r.side.d === 3.5 && r.side.n.join() === '-1,0,0' && r.side.cell.join() === '4,2' && r.side.grid === 'ry', JSON.stringify(r.side));
      check('from the camera side the hit is the front face of the cell slab', r.front && r.front.n.join() === '0,0,1' && r.front.cell.join() === '4,2' && r.front.pt[2] === 0.5, JSON.stringify(r.front));
      check('a row without walls misses', r.miss === null, JSON.stringify(r.miss));
      check('xz grid: a ray from above hits the cell top one cell tall; one along the ground hits the side face', r.down && r.down.cell.join() === '3,1' && r.down.n.join() === '0,1,0' && r.down.pt[1] === 2
        && r.aslant && r.aslant.pt[0] === 306 && r.aslant.n.join() === '-1,0,0', JSON.stringify([r.down, r.aslant]));
      check('digging the cell makes the ray reach the next wall (i = 7)', r.afterDig && r.afterDig.cell.join() === '7,2', JSON.stringify(r.afterDig));
      check('after remove() the grid is no longer hit', r.gone === null, JSON.stringify(r.gone));
    },
  },
  {
    // 为什么：实心格只有一种含义，墙。走路、射线、视线、相机读的是同一个 solid，不能有的挡有的不挡。
    name: 'tilemap: cells: one solid xz cell is one wall: characters, rays.cast and collision.lineClear agree, and digging it opens all three',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const col = engine.colliders;
        const g = G.add('one', { cell: 1, origin: [-30, -30], size: [8, 8], y: 0 });
        engine.ops.define('t.wall', { run: () => g.layer('w', { solid: true }).set([4, 3], { id: 1 }) });
        engine.ops.define('t.dig', { run: () => g.layer('w').clear([4, 3]) });
        engine.ops.run('t.wall', {}, { source: 'test' });
        const c = g.toWorld([4, 3]);
        const read = () => ({
          walk: col.walkableAt(c.x, c.z, 0.2),
          ray: !!engine.rays.cast({ x: c.x - 2, y: 0.5, z: c.z }, { x: 1, y: 0, z: 0 }, { targets: 'all' }),
          sight: col.lineClear([c.x - 2, 0.5, c.z], [c.x + 2, 0.5, c.z]),
        });
        const solid = read();
        engine.ops.run('t.dig', {}, { source: 'test' });
        const open = read();
        g.remove();
        return { solid, open };
      }, setup.toString());
      check('a solid cell stops walking, the ray and the line of sight', r.solid.walk === false && r.solid.ray === true && r.solid.sight === false, JSON.stringify(r.solid));
      check('digging it opens walking, the ray and the line of sight', r.open.walk === true && r.open.ray === false && r.open.sight === true, JSON.stringify(r.open));
    },
  },
  {
    // 为什么：着色格子和图块集走同一套 32 x 32 分块：改一格只重建一块，不再整层重建。
    name: 'tilemap: draw: a painted layer is chunked like a tile layer: one edited cell rebuilds one chunk, and a ground change rebuilds all',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        engine.dev.halt();
        const g = G.add('pc', { cell: 1, origin: [-30, -30], size: [80, 4] });
        const soil = g.layer('soil', { tiles: { color: () => 0x886644 } });
        engine.ops.define('t.fill', { run: () => { for (const i of [1, 40]) soil.set([i, 1], { tilled: true }); } });
        engine.ops.define('t.edit', { run: () => soil.set([40, 2], { tilled: true }) });
        engine.ops.run('t.fill', {}, { source: 'test' });
        engine.dev.step(1 / 30, { render: false });
        const mesh = k => engine.scene.getObjectByName(`grid:pc.soil[${k}]`);
        const before = { a: mesh('0,0').geometry.uuid, b: mesh('1,0').geometry.uuid };
        engine.ops.run('t.edit', {}, { source: 'test' });
        engine.dev.step(1 / 30, { render: false });
        const afterEdit = { a: mesh('0,0').geometry.uuid, b: mesh('1,0').geometry.uuid, quads: mesh('1,0').userData.tiles };
        engine.events.emit('ground:change', {});
        engine.dev.step(1 / 30, { render: false });
        const afterGround = { a: mesh('0,0').geometry.uuid, b: mesh('1,0').geometry.uuid };
        const ver = '_ver' in soil;
        g.remove();
        engine.dev._unhalt();
        return { before, afterEdit, afterGround, ver };
      }, setup.toString());
      check('two chunks, one per 32 cells', r.before.a && r.before.b && r.before.a !== r.before.b, JSON.stringify(r.before));
      check('editing a cell in the second chunk rebuilds only that chunk', r.afterEdit.a === r.before.a && r.afterEdit.b !== r.before.b && r.afterEdit.quads === 2, JSON.stringify(r.afterEdit));
      check('a ground change rebuilds every chunk', r.afterGround.a !== r.afterEdit.a && r.afterGround.b !== r.afterEdit.b, JSON.stringify(r.afterGround));
      check('the layer keeps no version counter to poll', r.ver === false, String(r.ver));
    },
  },
  {
    name: 'tilemap: cells: a hidden layer (tiles: false) whose tile has the property solid is solid for grid.solid, rays and collision alike, and editing it tells collision',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const col = engine.colliders;
        // the only layer of the grid is hidden (drawn nowhere) and carries no solid option: what Tiled's invisible layers import as
        const g = G.add('hid', { cell: 1, origin: [-30, -30], size: [8, 8], y: 0,
          tilesets: [{ name: 'p', texture: '/fixtures/tiled/terrain.png', tileWidth: 8, tileHeight: 8, columns: 2, count: 4, props: { 1: { solid: true } } }] });
        const l = g.layer('h', { tiles: false });
        l.set([4, 3], { tile: 2 });   // gid 2 = local 1: solid by property
        const c = g.toWorld([4, 3]), v0 = col.version;
        const solid = g.solid([4, 3]);
        const hit = engine.rays.cast({ x: c.x - 2, y: 0.5, z: c.z }, { x: 1, y: 0, z: 0 }, { targets: 'all' });
        const walk = col.walkableAt(c.x, c.z, 0.2);
        l.clear([4, 3]);
        const bumped = col.version > v0, walkAfter = col.walkableAt(c.x, c.z, 0.2);
        g.remove();
        return { solid, hit: hit && hit.cell, walk, bumped, walkAfter };
      }, setup.toString());
      check('solid() sees the tile property on a hidden layer', r.solid === true, JSON.stringify(r));
      check('a ray hits it', r.hit && r.hit.join() === '4,3', JSON.stringify(r.hit));
      check('a character cannot walk onto it', r.walk === false, JSON.stringify(r.walk));
      check('clearing the cell tells collision and the cell is open again', r.bumped && r.walkAfter === true, JSON.stringify([r.bumped, r.walkAfter]));
    },
  },
  {
    name: 'tilemap: cells: collision.walkable is false on a wall cell and true again after an op digs it, remove() leaves no wall box behind',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async (src) => {
        const G = await (0, eval)(src)();
        const col = engine.colliders, walls0 = col._boxes.size, v0 = col.version;
        const g = G.add('cw', { cell: 1, origin: [-30, -30], size: [8, 8], y: 0 });
        engine.ops.define('t.wall', { run: () => { const w = g.layer('w', { solid: true }); for (let j = 0; j < 8; j++) w.set([4, j], { id: 1 }); } });
        engine.ops.define('t.dig', { run: () => g.layer('w').clear([4, 3]) });
        engine.ops.run('t.wall', {}, { source: 'test' });
        const at = (i, j) => { const [x, z] = g.toWorld([i, j]) && [g.toWorld([i, j]).x, g.toWorld([i, j]).z]; return col.walkableAt(x, z, 0.2); };
        const blocked = at(4, 3), open = at(2, 3), vWall = col.version;
        engine.ops.run('t.dig', {}, { source: 'test' });
        const dug = at(4, 3), vDig = col.version;
        const withWalls = col._boxes.size;
        g.remove();
        return { walls0, withWalls, after: col._boxes.size, blocked, open, dug, bumped: vWall > v0 && vDig > vWall, v0, desc: engine.describe().grids.cw ?? null };
      }, setup.toString());
      check('a wall cell is not walkable, its neighbour is', r.blocked === false && r.open === true, JSON.stringify([r.blocked, r.open]));
      check('digging the cell makes it walkable at once and the collision versions went up (cached paths resample)', r.dug === true && r.bumped, JSON.stringify([r.dug, r.bumped]));
      check('one wall box per solid cell (8, minus the dug one: 7), none left after remove()', r.withWalls === r.walls0 + 7 && r.after === r.walls0, JSON.stringify([r.walls0, r.withWalls, r.after]));
    },
  },
  {
    name: 'tilemap: oblique: 45 and 20 degree views of town.tmj: square ground and upright cells of 32 x 32 art pixels, stacks on their foot, only the foot solid, parallax backdrops, checks that refuse',
    url: DRAW,
    async run({ check, ev, page }) {
      // flat art shades are what is compared: the engine's own AO (on by default) darkens a wall's foot by a level or two against the ground it stands on
      await ev(() => { const ao = engine.gfx.post.get('ao'); if (ao) ao.enabled = false; });
      const shot = async name => { const b = await page.screenshot({ type: 'png' }); if (process.env.TILEMAP_SHOTS) (await import('node:fs')).writeFileSync(`${process.env.TILEMAP_SHOTS}/${name}.png`, b); return b.toString('base64'); };
      // In the page: everything measured on one map. Quads come from the chunk geometry (what is drawn), sizes in art pixels on the camera's screen axes.
      const measure = async (name, b64) => ev(async ({ name, b64 }) => {
        const g = engine.grids.get(name), pg = engine.cameras.live().rig.pixelSnap.grid, cam = engine.camera; cam.updateMatrixWorld();
        const quads = layer => {
          const out = [];
          for (const m of engine.scene.children.filter(o => o.name.startsWith(`grid:${name}.${layer}[`))) {
            const p = m.geometry.attributes.position.array;
            // the geometry is in the mesh's own space: the view's stretch and layer depth are on the mesh (tileDraw.js placeForView)
            for (let q = 0; q < p.length; q += 12) out.push([0, 1, 2, 3].map(k => new THREE.Vector3(p[q + k * 3], p[q + k * 3 + 1], p[q + k * 3 + 2]).applyMatrix4(m.matrixWorld)));
          }
          return out;
        };
        const art = v => pg.toScreen(v).multiplyScalar(32);
        const size = q => { const s = q.map(art), xs = s.map(v => v.x), ys = s.map(v => v.y); return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]; };
        const onLattice = q => q.every(v => { const s = art(v); return Math.abs(s.x - Math.round(s.x)) < 1e-3 && Math.abs(s.y - Math.round(s.y)) < 1e-3; });
        const out = { cellDepth: g.cellDepth, d: engine.describe().grids[name] };
        for (const l of ['ground', 'house', 'tree']) { const qs = quads(l); out[l] = { n: qs.length, sizes: [...new Set(qs.map(q => size(q).map(v => +v.toFixed(3)).join('x')))], lattice: qs.every(onLattice), zs: [...new Set(qs.flatMap(q => q.map(v => +v.z.toFixed(4))))] }; }
        // the screenshot: brightness at the screen pixel of a world point
        const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
        const c = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0);
        const scr = w => { const v = w.clone().project(cam); return [(v.x + 1) / 2 * img.width, (1 - v.y) / 2 * img.height]; };
        const at = (x, y) => c.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
        // a point on the ground of cell [i, j] at fx, fy from its top-left on screen
        const ground = (i, j, fx, fy) => new THREE.Vector3(g.origin.x + (i + fx) * g.cell, 0, g.origin.z + (j + fy) * g.cellDepth);
        // Every row's top edge down the column i = 3 (through the house) and every column's left edge along row 5: on screen exactly where Tiled draws them,
        // 64 screen pixels (32 art pixels, pixelSize 2) apart; each edge is two dark texels (four screen pixels) between tiles: the two pixels on each side of it are dark,
        // the third is not. A texel wider or narrower than an art pixel, or a row that is not square, fails this.
        const edges = [];
        for (let j = 1; j < 7; j++) { const [x, y] = scr(ground(3, j, 0.75, 0)); edges.push({ k: 'row' + j, at: Math.round(y), line: n => at(x, n)[0] }); }
        for (let i = 1; i < 10; i++) { const [x, y] = scr(ground(i, 5, 0, 0.5)); edges.push({ k: 'col' + i, at: Math.round(x), line: n => at(n, y)[0] }); }
        out.edges = edges.map(e => ({ k: e.k, at: e.at, v: [-3, -2, -1, 0, 1, 2].map(o => e.line(e.at + o)) }));
        const rowsY = edges.filter(e => e.k.startsWith('row')).map(e => e.at), colsX = edges.filter(e => e.k.startsWith('col')).map(e => e.at);
        out.steps = [...new Set([...rowsY.slice(1).map((y, k) => y - rowsY[k]), ...colsX.slice(1).map((x, k) => x - colsX[k])])];
        // inside each cell of the house column: the wall's own shade on rows 2..4 (all three stand, none is cut by the ground in front of the foot), the ground's above and below
        out.column = [0, 1, 2, 3, 4, 5].map(j => at(...scr(ground(3, j, 0.75, 0.5)))[0]);
        out.bg = at(2, 2)[0];
        return out;
      }, { name, b64 });
      // a row edge: two dark screen pixels on each side, light beyond. A column edge: the left tile's dark right border (two pixels), then the light bar or dark
      // mark every fixture tile carries on its left edge (makeFixtures.mjs), so only the left side and the jump at the edge are checked
      const edgeOk = e => {
        const [a3, a2, a1, b0, b1, b2] = e.v;
        if (e.k.startsWith('row')) { const hi = Math.max(a3, b2); return a2 < hi - 20 && a1 < hi - 20 && b0 < hi - 20 && b1 < hi - 20 && a3 > a2 + 20 && b2 > b1 + 20; }
        return a3 > a2 + 20 && a3 > a1 + 20 && Math.abs(a2 - a1) < 4 && Math.abs(b0 - a1) > 20;
      };

      // 45 degrees: rows 1 / sin(45) deep, so the camera's tilt shows them square
      const r = await ev(async src => {
        engine.dev.halt();
        engine.cameras.live().rig.cut('rpg'); engine.dev.step(1 / 30);
        const g = await engine.grids.loadTiled('town', '/fixtures/tiled/town.tmj', { cell: [1, 1 / Math.sin(PITCH.RPG)] });
        await (0, eval)('(' + src + ')')('town');
        for (let n = 0; n < 100 && !g.images.every(im => im.mesh.geometry.attributes.position && im.mesh.material.map); n++) { engine.dev.step(1 / 30); await new Promise(f => setTimeout(f, 20)); }
        engine.dev.step(1 / 30);
        const t = f => { try { f(); return null; } catch (x) { return `${x.code}: ${x.message}`; } };
        // a box walking up the screen (-z) from row 6 is stopped by the house's foot row 4, not by the rows drawn above it
        const cd = g.cellDepth, box = g.sweep({ x: 3.5, y: 6.5 * cd, w: 0.6, h: 0.6 }, 0, -3 * cd);
        const exp = engine.explain({ grid: { grid: 'town', cell: [3, 2] } }).text, expFoot = engine.explain({ grid: { grid: 'town', cell: [3, 4] } }).text;
        return {
          solid: [[3, 4], [3, 3], [3, 2], [7, 4], [7, 3], [3, 5]].map(c => g.solid(c)), box, cd, exp, expFoot, objects: g.objects.map(o => [o.name, o.x, +o.y.toFixed(6)]),
          images: g.images.map(im => [im.name, !!im.parallax]),
          refuse: {
            parallaxSolid: t(() => g.layer('bad', { tiles: { parallax: [0.5, 1] }, solid: true })),
            uprightXY: t(() => engine.grids.add('wall', { plane: 'xy', tilesets: [] }).layer('w', { tiles: { upright: 'edge' } })),
            uprightBad: t(() => g.layer('bad2', { tiles: { upright: 'top' } })),
            cellZero: t(() => engine.grids.add('flat0', { cell: [1, 0] })),
            cellThree: t(() => engine.grids.add('flat1', { cell: [1, 1, 1] })),
          },
        };
      }, settle.toString());
      const m45 = await measure('town', await shot('oblique-45'));
      const c45 = Math.SQRT2, PITCH_20 = 20 * Math.PI / 180;
      check('cell [1, 1 / sin 45]: a ground row is that deep, describe says so', Math.abs(r.cd - c45) < 1e-9 && Math.abs(m45.d.cellDepth - c45) < 1e-9, JSON.stringify([r.cd, m45.d.cellDepth]));
      check('45 degrees: every ground quad and every upright quad is 32 x 32 art pixels on screen and its corners sit on the art pixel grid',
        m45.ground.n === 70 && m45.ground.sizes.join() === '32x32' && m45.house.n === 9 && m45.house.sizes.join() === '32x32' && m45.tree.n === 2 && m45.tree.sizes.join() === '32x32' && m45.ground.lattice && m45.house.lattice && m45.tree.lattice,
        JSON.stringify([m45.ground, m45.house, m45.tree]));
      // plus the layer depth toward the camera (0.01 per layer order: house 3, tree 4), whose z part is depth * cos(pitch)
      check("a stack of three stands at its foot's near edge (z = 5 rows), the tree (center) at its foot's middle (z = 4.5 rows)",
        m45.house.zs.length === 1 && Math.abs(m45.house.zs[0] - (5 * c45 + 0.03 * Math.SQRT1_2)) < 1e-3 && m45.tree.zs.length === 1 && Math.abs(m45.tree.zs[0] - (4.5 * c45 + 0.04 * Math.SQRT1_2)) < 1e-3, JSON.stringify([m45.house.zs, m45.tree.zs]));
      check('screenshot 45: every row and column edge is where the Tiled layout puts it, 64 screen pixels apart, two screen pixels per texel on each side',
        m45.steps.join() === '64' && m45.edges.every(edgeOk), JSON.stringify([m45.steps, m45.edges.filter(e => !edgeOk(e))]));
      // one texel colour reads within 1 of 255 apart on a real GPU (measured 164 / 165 on the same wall texel), exactly equal on SwiftShader
      const near = (p, q) => Math.abs(p - q) <= 1;
      check('screenshot 45: the house column shows the wall on rows 2..4 (not cut by the ground in front), ground on rows 0, 1 and 5',
        near(m45.column[2], m45.column[3]) && near(m45.column[3], m45.column[4]) && near(m45.column[0], m45.column[1]) && near(m45.column[1], m45.column[5]) && Math.abs(m45.column[2] - m45.column[0]) > 20, JSON.stringify(m45.column));
      check('only the foot of a stack is solid (house layer solid; the tree is not); the rows drawn above it are free', r.solid.join() === 'true,false,false,false,false,false', JSON.stringify(r.solid));
      check('sweep up the screen stops at the foot row: box top at z = 5 rows', r.box.hitY === -1 && Math.abs(r.box.y - (5 * r.cd + 0.3)) < 1e-9, JSON.stringify(r.box));
      check('explain names the stack and its foot', /stack of 3/.test(r.exp) && /foot \[3,4\]/.test(r.exp) && /solid: yes/.test(r.expFoot) && /foot of an upright stack/.test(r.expFoot), r.exp + ' | ' + r.expFoot);
      check('xz objects: z counts rows from the far edge, a row cellDepth deep (door rect top edge at row 5, spawn point at row 6.5)',
        JSON.stringify(r.objects) === JSON.stringify([['door', 3, +(5 * c45).toFixed(6)], ['spawn', 5.5, +(6.5 * c45).toFixed(6)]]), JSON.stringify(r.objects));
      check('image layers become grid.images with their parallax hooked; describe lists images, parallax factors (a group multiplies) and the upright layers',
        JSON.stringify(r.images) === '[["far",true],["sky/near",true]]' && JSON.stringify(m45.d.parallax) === '{"far":[0.25,1],"sky/near":[0.5,1]}' && m45.d.tileLayers.house.upright === 'edge' && m45.d.tileLayers.tree.upright === 'center',
        JSON.stringify([r.images, m45.d.parallax, m45.d.tileLayers]));
      check('[guard] a parallax layer that is solid is refused (grids-misuse), so are upright on xy, an unknown upright, a cell side of 0 and a cell of three sides',
        /^grids-misuse: .*parallax layer cannot be solid/.test(r.refuse.parallaxSolid) && /^grids-misuse/.test(r.refuse.uprightXY) && /^grids-misuse/.test(r.refuse.uprightBad) && /^grids-misuse/.test(r.refuse.cellZero) && /^grids-misuse/.test(r.refuse.cellThree),
        JSON.stringify(r.refuse));

      // a figure in front of the house hides the wall, behind it is hidden by the wall: the depth buffer, no sorting
      const red = async (z, name) => {
        await ev(z => {
          if (!window.heroMesh) engine.scene.add(window.heroMesh = pixel.pixelSprite({ grid: engine.cameras.live().rig.pixelSnap.grid, material: new THREE.MeshBasicMaterial({ color: 0xff0000, alphaTest: 0.5, toneMapped: false }), width: 16, height: 40 }));
          heroMesh.position.set(3.5, 0, z * Math.SQRT2); engine.dev.step(1 / 30);
        }, z);
        return ev(async b64 => {
          const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
          const c = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0);
          const d = c.getImageData(0, 0, img.width, img.height).data; let n = 0;
          // The fixture is grayscale. Measure the sprite silhouette after the
          // display transform, which can add green and blue to saturated red.
          for (let k = 0; k < d.length; k += 4) if (d[k] - Math.max(d[k + 1], d[k + 2]) > 100) n++;
          return n;
        }, await shot(name));
      };
      const front = await red(5.5, 'oblique-45-front'), behind = await red(3.5, 'oblique-45-behind');
      check('a 16 x 40 sprite in front of the house shows whole (2560 screen pixels at pixelSize 2); behind it (two rows back) it is hidden by the wall', front === 2560 && behind === 0, JSON.stringify([front, behind]));

      // the camera turns to 20 degrees over the same map: the upright layer follows the camera (no rebuild, the same geometry), standing 1 / cos(20) tall
      const turned = await ev(async () => {
        engine.scene.remove(heroMesh);
        const house = () => engine.scene.children.find(o => o.name.startsWith('grid:town.house[')), geo = house().geometry;
        engine.cameras.live().rig.cut('brawler'); engine.dev.step(1 / 30); engine.dev.step(1 / 30);
        const out = { same: house().geometry === geo, scale: house().scale.y };
        engine.grids.get('town').remove();
        return out;
      });
      check('camera turned to 20 degrees: the upright layer keeps its geometry and stands 1 / cos(20) tall', turned.same && Math.abs(turned.scale - 1 / Math.cos(PITCH_20)) < 1e-6, JSON.stringify(turned));

      // 20 degrees: the same map with rows 1 / sin(20) deep, beside it
      const p = await ev(async src => {
        const g = await engine.grids.loadTiled('street', '/fixtures/tiled/town.tmj', { cell: [1, 1 / Math.sin(PITCH.BRAWLER)], origin: [40, 0] });
        await (0, eval)('(' + src + ')')('street');
        for (let n = 0; n < 100 && !g.images.every(im => im.mesh.geometry.attributes.position && im.parallax); n++) { engine.dev.step(1 / 30); await new Promise(f => setTimeout(f, 20)); }
        engine.dev.step(1 / 30);
        return { ok: true };
      }, settle.toString());
      const m20 = await measure('street', await shot('oblique-20'));
      // where each backdrop is drawn (its matrix after the parallax hook), in art pixels on screen relative to the camera, before and after the camera moves 10 m right
      const drawnAt = () => ev(() => {
        const g = engine.grids.get('street'), pg = engine.cameras.live().rig.pixelSnap.grid, cam = pg.toScreen(new THREE.Vector3().setFromMatrixPosition(engine.camera.matrixWorld));
        const ground = engine.scene.children.find(o => o.name.startsWith('grid:street.ground['));
        const rel = m => { const s = pg.toScreen(new THREE.Vector3().setFromMatrixPosition(m.matrixWorld)); return [+((s.x - cam.x) * 32).toFixed(3), +((s.y - cam.y) * 32).toFixed(3)]; };
        return { far: rel(g.images[0].mesh), near: rel(g.images[1].mesh), ground: rel(ground) };
      });
      const a = await drawnAt();
      await ev(() => { engine.cameras.live().rig.cut('brawler2'); engine.dev.step(1 / 30); engine.dev.step(1 / 30); });
      await shot('oblique-20-moved');
      const b = await drawnAt();
      const dx = k => +(b[k][0] - a[k][0]).toFixed(3), dy = k => +(b[k][1] - a[k][1]).toFixed(3);
      check('20 degrees: every ground and upright quad is 32 x 32 art pixels on the art pixel grid; rows and columns 64 screen pixels apart in the screenshot',
        Math.abs(m20.d.cellDepth - 1 / Math.sin(PITCH_20)) < 1e-9 && m20.ground.sizes.join() === '32x32' && m20.house.sizes.join() === '32x32' && m20.ground.lattice && m20.house.lattice && m20.steps.join() === '64' && m20.edges.every(edgeOk),
        JSON.stringify([m20.d.cellDepth, m20.ground, m20.house, m20.steps, m20.edges.filter(e => !edgeOk(e))]));
      check('camera 10 m right (320 art pixels): the ground moves 320 pixels left, the 0.5 backdrop 160, the 0.25 backdrop 80, none moves up or down',
        dx('ground') === -320 && dx('near') === -160 && dx('far') === -80 && dy('ground') === 0 && dy('near') === 0 && dy('far') === 0, JSON.stringify([a, b]));
      await ev(() => engine.grids.get('street').remove());
    },
  },
];
