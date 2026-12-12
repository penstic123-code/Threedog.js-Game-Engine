// Display centre and simulation centre (camera design step 4): the stream sources a player's body and live camera make, `cover`, `simulate`, and the listener of a rig
// that declares one during a blend. Each item builds its own headless engine (threads test page): a world, a ground, one player with a body.
const PAGE = { url: '/tests/threads/', timeout: 90000 };
// Runs in the page: { E, T, P, step, model }: the engine, the module exports, the player, a stepper (seconds) and a box model
const SETUP = `async name => {
  const T = threedogThreads.all, THREE = threedogThreads.THREE, E = threedogThreads.mk(T.createEngine, name, {});
  const ground = new THREE.Mesh(new THREE.BoxGeometry(2000, 0.2, 2000), new THREE.MeshBasicMaterial()), scene = new THREE.Group();
  ground.name = 'ground'; ground.position.y = -0.1; scene.add(ground);
  E.use(T.world(), T.colliders(), T.characters({ npcs: false }), T.level({ scene }));
  await E.start();
  const P = E.players.add({ body: { spawn: { x: 0, z: 0 } } });
  const step = s => { for (let i = 0; i < Math.round(s * 60); i++) E.dev.step(1 / 60, { render: false, describe: false }); };
  const model = () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  return { E, T, P, step, model };
}`;
// ev takes a function and an argument: the code goes over as text and is made into a function in the page
const go = (ev, code) => ev(c => new Function('return ' + c)()(), code);
const setup = (name, src) => `async () => { const { E, T, P, step, model } = await (${SETUP})('${name}'); try { ${src} } finally { E.dispose(); } }`;

export const specs = [
  {
    name: 'topdown 200m from body shows npcs: a model 150 m from the body gets built once a camera 200 m up looks at it, and not without the camera',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-top', `
        const o = {};
        E.world.define('far-npc', { present: { build: model } });
        E.ops.allow(() => E.world.add({ id: 'far-npc-1', kind: 'far-npc', position: [150, 0, 0] }));
        step(0.5);
        o.without = !!E.world.view('far-npc-1');
        E.cameras.add(T.topDownRig({ height: 200, minHeight: 100, maxHeight: 300, start: { x: 0, z: 0 } }), { priority: 5, blend: 0 });
        step(1);
        o.with = !!E.world.view('far-npc-1');
        o.cover = E.stream.sources().find(s => s.name === 'camera').cover;
        o.centres = E.stream.sources({ simulate: true }).length;
        return o;`));
      check('without the camera 200 m up the model 150 m away is not built (the present radius is 60 m)', r.without === false, JSON.stringify(r));
      check('the camera source covers more than 150 m of ground', r.cover > 150, JSON.stringify(r));
      check('with the camera the model is built', r.with === true, JSON.stringify(r));
      check('the camera does not simulate: the body is the one simulation center', r.centres === 1, JSON.stringify(r));
    },
  },
  {
    name: 'follow zoomed edge record built: zoomed out, a record at the edge of the picture is built, one well beyond it is not',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-edge', `
        E.cameras.add(T.followRig({ distance: 45, pitch: 0.7, minDistance: 4, maxDistance: 60 }), { priority: 5, blend: 0 });
        step(1);
        const f = E.view.focus.clone(), fw = E.cameras.forward(), cover = E.stream.sources().find(s => s.name === 'camera').cover;
        E.world.define('edge', { present: { build: model } });
        const at = d => [f.x + fw.x * d, 0, f.z + fw.z * d];
        E.ops.allow(() => { E.world.add({ id: 'edge-in', kind: 'edge', position: at(cover - 4) }); E.world.add({ id: 'edge-out', kind: 'edge', position: at(cover + 70) }); });
        step(1);
        return { cover, inside: !!E.world.view('edge-in'), outside: !!E.world.view('edge-out') };`));
      check('the picture reaches past the present radius (60 m), by the ground its top edge shows', r.cover > 60, JSON.stringify(r));
      check('the record at the edge of the picture is built', r.inside === true, JSON.stringify(r));
      check('a record well beyond the edge is not', r.outside === false, JSON.stringify(r));
    },
  },
  {
    name: 'blend keeps both sources: while a camera blends in, the one leaving keeps its stream source; it goes when the blend ends',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-blend', `
        const o = {}, names = () => E.stream.sources().filter(s => s.name.startsWith('camera')).map(s => ({ n: s.name, x: Math.round(s.x) }));
        E.cameras.add(T.followRig({}), { priority: 0, blend: 0 });
        step(0.5);
        o.before = names();
        E.cameras.add(T.shotRig({ position: [400, 5, 5], lookAt: [400, 0, 0] }), { priority: 5, blend: 1 });
        step(0.3);
        o.during = names();
        step(1.5);
        o.after = names();
        return o;`));
      check('before: one camera source, at the player', r.before.length === 1 && Math.abs(r.before[0].x) < 20, JSON.stringify(r));
      check('during the blend: two, the new focus far away and the old one where the camera was', r.during.length === 2 && r.during.some(s => s.x > 300) && r.during.some(s => Math.abs(s.x) < 20), JSON.stringify(r));
      check('after the blend: the leaving camera\'s source is gone', r.after.length === 1 && r.after[0].x > 300, JSON.stringify(r));
    },
  },
  {
    name: 'two players two centres: each player with a body is a simulation center, its camera is a display source only, and a record near neither is not simulated',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-two', `
        const hits = { a: 0, b: 0, none: 0 }, o = {};
        E.world.define('two-c', { simulate: { near: rec => { hits[rec.tag]++; }, radius: 30 } });
        E.world.define('p2-body', { simulate: { near() {} } });
        E.ops.allow(() => {
          E.world.add({ id: 'p2-body-1', kind: 'p2-body', position: [400, 0, 0] });
          E.world.add({ id: 'two-a', kind: 'two-c', position: [3, 0, 0], tag: 'a' });
          E.world.add({ id: 'two-b', kind: 'two-c', position: [403, 0, 0], tag: 'b' });
          E.world.add({ id: 'two-n', kind: 'two-c', position: [200, 0, 0], tag: 'none' });
        });
        const p2 = E.players.add({ id: 'p2', body: 'p2-body-1' });
        const cam = E.cameras.add(T.shotRig({ position: [-300, 5, 0], lookAt: [-300, 0, -5] }), { priority: 5, blend: 0, player: 'p2' });
        step(0.5);
        o.centres = E.stream.sources({ simulate: true }).map(s => s.name);
        o.cam2 = E.stream.sources().filter(s => s.name === 'camera:p2').map(s => ({ simulate: s.simulate, x: Math.round(s.x) }));
        o.hits = { ...hits };
        cam.remove(); p2.remove(); step(0.1);
        o.after = E.stream.sources().filter(s => s.name.includes('p2')).length;
        return o;`));
      check('two simulation centers: the bodies of both players', r.centres.length === 2 && r.centres.includes('player:p2'), JSON.stringify(r));
      check('the second player\'s camera is a source at its focus that does not simulate', r.cam2.length === 1 && !r.cam2[0].simulate && r.cam2[0].x < -250, JSON.stringify(r));
      check('records near either body are simulated, the one between them is not', r.hits.a > 5 && r.hits.b > 5 && r.hits.none === 0, JSON.stringify(r));
      check('removing the player and its camera takes both sources away', r.after === 0, JSON.stringify(r));
    },
  },
  {
    name: 'bodiless player simulates at camera focus: a player with no body is simulated where its camera looks, and the camera source also holds colliders',
    ...PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, all } = threedogThreads, o = {};
        const E = threedogThreads.mk(createEngine, 'sc-bodiless', { threads: false });
        E.use(world());
        await E.start();
        let hits = 0;
        E.world.define('bl', { simulate: { near: () => { hits++; }, radius: 20 } });
        E.ops.allow(() => E.world.add({ id: 'bl-1', kind: 'bl', position: [700, 0, 0] }));
        E.players.add({ id: 'god', body: null });
        E.cameras.add(all.shotRig({ position: [700, 30, 20], lookAt: [700, 0, 0] }), { priority: 5, blend: 0 });
        for (let i = 0; i < 20; i++) E.dev.step(1 / 60, { render: false, describe: false });
        o.centres = E.stream.sources({ simulate: true }).map(s => ({ n: s.name, physics: s.physics, x: Math.round(s.x) }));
        o.hits = hits;
        E.dispose();
        return o;
      });
      check('the camera source is the one simulation center, at the focus of the camera', r.centres.length === 1 && r.centres[0].n === 'camera' && Math.abs(r.centres[0].x - 700) < 40, JSON.stringify(r));
      check('it has colliders too (nothing else stands for the player)', r.centres[0]?.physics === true, JSON.stringify(r));
      check('the record under the camera is simulated', r.hits > 5, JSON.stringify(r));
    },
  },
  {
    name: 'base source simulates: a source with simulate: true far from the player simulates the records near it, the player\'s own side keeps going, and remove() ends it',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-base', `
        const n = { home: 0, base: 0 }, o = {};
        E.world.define('base-k', { simulate: { near: rec => { n[rec.tag]++; }, radius: 30 } });
        E.ops.allow(() => {
          E.world.add({ id: 'bk-home', kind: 'base-k', position: [3, 0, 0], tag: 'home' });
          E.world.add({ id: 'bk-base', kind: 'base-k', position: [600, 0, 0], tag: 'base' });
        });
        step(0.5);
        o.without = { ...n }; n.home = n.base = 0;
        const base = E.stream.addSource({ x: 600, z: 0 }, { simulate: true, physics: false, name: 'base' });
        step(0.5);
        o.with = { ...n }; n.home = n.base = 0;
        base.remove();
        step(0.5);
        o.removed = { ...n };
        return o;`));
      check('without the base source only the player\'s side is simulated', r.without.home > 5 && r.without.base === 0, JSON.stringify(r));
      check('with it both sides are', r.with.home > 5 && r.with.base > 5, JSON.stringify(r));
      check('after remove() the base side stops', r.removed.home > 5 && r.removed.base === 0, JSON.stringify(r));
    },
  },
  {
    name: 'listener blend interpolates: a rig\'s declared listener moves with the camera blend instead of jumping at the handle switch',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-ear', `
        const o = { xs: [] };
        const rig = x => ({ camera: new (E.camera.constructor)(), update() {}, listener(out) { out.position.set(x, 0, 0); out.quaternion.identity(); } });
        E.cameras.add(rig(0), { priority: 5, blend: 0 });
        step(0.2);
        const ear = () => Math.round(E.cameras._listeners()[0].position.x * 10) / 10;
        o.start = ear();
        E.cameras.add(rig(100), { priority: 6, blend: 1 });
        for (let i = 0; i < 6; i++) { step(0.2); o.xs.push(ear()); }
        return o;`));
      check('the listener starts at the first rig\'s', r.start === 0, JSON.stringify(r));
      check('during the blend it is between the two and rising (no jump)', r.xs.slice(0, 3).every((x, i, v) => x > 0 && x < 100 && (i === 0 || x > v[i - 1])), JSON.stringify(r));
      check('when the blend ends it is the second rig\'s', r.xs.at(-1) === 100, JSON.stringify(r));
    },
  },
  {
    name: 'ortho reversed depth cover: an orthographic shot looking down at an angle covers the same ground with a reversed depth buffer as with a forward one',
    ...PAGE,
    async run({ check, ev }) {
      const r = await go(ev, setup('sc-ortho', `
        const THREE = threedogThreads.THREE;
        const h = E.cameras.add(T.shotRig({ position: [0, 100, 100], lookAt: [0, 0, 0], size: 100 }), { priority: 5, blend: 0 });
        step(0.5);
        const cover = () => E.stream.sources().find(s => s.name === 'camera').cover;
        const o = { forward: cover() };
        // the engine's own renderer draws WebGPU-style with a reversed depth buffer: three sets these two on the camera when it draws
        for (const c of new Set([h.rig.camera, E.camera])) { c.coordinateSystem = THREE.WebGPUCoordinateSystem; c._reversedDepth = true; c.updateProjectionMatrix(); }
        step(0.5);
        o.reversed = cover();
        return o;`));
      check('a forward-depth orthographic view looking down covers ground', r.forward > 50, JSON.stringify(r));
      check('the same view with reversed depth covers the same ground (not 0)', r.reversed === r.forward, JSON.stringify(r));
    },
  },
];
