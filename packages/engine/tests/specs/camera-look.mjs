// Follow camera looking up (presets.camera.thirdPersonAction): judged by the view. A real mouse moves up, then a ray from the camera centre must hit
// a marker placed high in front of the player, on flat ground, on a roof, at a roof edge and next to a wall. Page: tests/camera-look.

const URL = '/tests/camera-look/index.html';

/** Lock the pointer with a real click (fall back to dragging if the browser refuses), then move the mouse up `px` pixels */
async function setupMouse(page, ev) {
  const box = await page.locator('#view').boundingBox(), cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.click(cx, cy);
  const locked = await ev(() => __t.until(() => document.pointerLockElement === engine.renderer.domElement, 3000).then(() => true, () => false));
  return { cx, cy, locked };
}
async function lookUp(page, m, frames, px = 420) {
  await page.mouse.move(m.cx, m.cy);
  if (!m.locked) await page.mouse.down();
  for (let i = 1; i <= 21; i++) { await page.mouse.move(m.cx, m.cy - px * i / 21); if (i % 3 === 0) await frames(1); }
  if (!m.locked) await page.mouse.up();
  await frames(6);
}

export const specs = [
  {
    // [guard] overShoulder said "third-person shooter" but kept the follow camera's minPitch 0.05: the locked mouse could not look up at all
    name: '[guard] every camera preset that locks the mouse can look up (minPitch < 0)',
    url: URL,
    async run({ check, ev }) {
      const bad = await ev(() => Object.entries(window.presets.camera).filter(([, o]) => o.pointerLock && !(o.minPitch < 0)).map(([k]) => k));
      check('pointer-lock camera presets look up', !bad.length, bad.join(', '));
    },
  },
  {
    name: 'Follow camera looks up ~60° by the view (thirdPersonAction): a high marker sits at the screen centre on ground, roof, roof edge, by a wall',
    url: URL,
    async run({ page, check, ev, frames }) {
      const m = await setupMouse(page, ev);
      for (const name of ['ground', 'roof', 'roofEdge', 'wall']) {
        await page.mouse.move(m.cx, m.cy);   // mouse back to the middle (looks down, then the scene resets pitch)
        await frames(2);
        await ev(n => window.scene(n), name);
        await frames(8);
        const before = await ev(() => window.view());
        if (name === 'wall') {
          check('wall: the wall behind pulls the arm in (shorter than 4.5 m)', before.arm < 4.4, JSON.stringify(before));
          check('wall: the camera is right behind the head, so the player is hidden and does not fill the screen centre', before.playerHidden && before.first !== 'player', JSON.stringify(before));
        }
        await lookUp(page, m, frames);
        const v = await ev(() => window.view());
        check(`${name}: mouse up turns the view up at least 50° (pointer ${m.locked ? 'locked' : 'dragged'})`, v.upDeg >= 50, JSON.stringify(v));
        check(`${name}: the ray from the camera centre hits the high marker first`, v.first === 'marker', JSON.stringify(v));
        check(`${name}: the camera stays above the ground under it`, v.camY > v.groundUnder + 0.1, JSON.stringify(v));
      }
    },
  },
  {
    name: "Follow camera ground: 'raise' cannot look up from flat ground (the control case), a function decides, a wrong name throws",
    url: URL + '?ground=raise',
    async run({ page, check, ev, frames }) {
      const m = await setupMouse(page, ev);
      await ev(() => window.scene('ground')); await frames(8);
      await lookUp(page, m, frames);
      const v = await ev(() => window.view());
      check("raise: same mouse, flat ground: the view stays low and misses the marker (this is the old problem the test must see)", v.upDeg < 45 && v.first !== 'marker', JSON.stringify(v));
      const r = await ev(async () => {
        const out = {};
        let facts = null;
        window._gh = engine.cameras.add(window.followRig({ ...window.presets.camera.thirdPersonAction, ground: f => { facts = f; return { x: f.position.x, y: 50, z: f.position.z }; } }), { priority: 10, blend: 0 });
        await __t.frames(3);
        out.fnY = Math.round(engine.camera.position.y); out.factKeys = facts && ['position', 'lookPoint', 'dir', 'arm', 'distance', 'groundY', 'clearance', 'surface', 'rig'].every(k => k in facts);
        try { engine.cameras.add(window.followRig({ ground: 'lift' }), { priority: 20 }); out.err = ''; } catch (e) { out.err = e.message; }
        window._gh.remove();
        return out;
      });
      check('ground: fn gets the facts and its returned position is used', r.fnY === 50 && r.factKeys, JSON.stringify(r));
      check("ground: 'lift' throws and lists the choices", /shorten/.test(r.err) && /raise/.test(r.err), r.err);
    },
  },
  {
    name: "Follow camera ground: 'shorten' sees a 0.25 m bump in the middle of an 8 m arm (between the old 12 samples), at a small per-frame cost",
    url: URL,
    async run({ check, ev, frames }) {
      await ev(() => window.scene('bump'));
      await ev(() => { engine.cameras.live().rig.setView({ yaw: 0, pitch: 0.2, distance: 8 }); engine.cameras.live().rig._d = undefined; });
      await frames(8);
      const v = await ev(() => window.view());
      check('bump: the arm stops in front of the bump (about 4.1 m out), not the full 8 m', v.arm > 3 && v.arm < 4.15, JSON.stringify(v));
      const t = await ev(() => {
        const rig = engine.cameras.live().rig, surf = (x, z) => engine.ground.height(x, z, 1.6), n = 2000;
        const time = d => { const t0 = performance.now(); for (let i = 0; i < n; i++) rig._shorten(0.5, 1.6, 0, 0, 0.2, 0.98, d, surf); return (performance.now() - t0) / n; };
        time(8);   // warm up
        return { ms8: time(8), ms40: time(40) };
      });
      // a clear arm is the most samples (no early stop): 40 at 8 m, the cap at 40 m. Software-rendered CI is slow, so the bound is loose
      check('cost: one clear-arm check stays well under a millisecond (8 m and a capped 40 m arm)', t.ms8 < 0.5 && t.ms40 < 1, JSON.stringify(t));
    },
  },
  {
    name: 'Follow camera in a forest: tree colliders with occluder: false keep the full arm, the same ring without it pulls the camera in',
    url: URL,
    async run({ check, ev, frames }) {
      // 16 trunks (r 0.4) on a 4 m ring round the player: with the camera pad they close every gap, so a blocking ring always catches the arm
      const armWith = async occluder => {
        await ev(o => {
          window.scene('forest');
          const p = engine.players.local.character.position;
          window._ring = Array.from({ length: 16 }, (_, i) => engine.colliders.add({ shape: 'circle', position: [p.x + 4 * Math.cos(i * Math.PI / 8), 0, p.z + 4 * Math.sin(i * Math.PI / 8)], radius: 0.4, ...(o === null ? {} : { occluder: o }) }));
          engine.cameras.live().rig.setView({ yaw: 0.3, pitch: 0.2, distance: 8 }); engine.cameras.live().rig._d = undefined;
        }, occluder);
        await frames(8);
        return ev(() => { const v = window.view(); window._ring.forEach(h => h.remove()); return v; });
      };
      const off = await armWith(false), on = await armWith(null);
      check('occluder: false: the arm keeps its full 8 m', off.arm > 7.9, JSON.stringify(off));
      check('default (blocks the camera): the arm stops before the 4 m ring', on.arm < 4, JSON.stringify(on));
    },
  },
  {
    // A floor above the player's own is a walk surface of layered ground, drawn but no collider: without the floor check the arm rose through it
    name: 'Follow camera under floors: open sky keeps the pose bit for bit; under a bridge deck the camera stays ceilingClearance below it; out past the deck edge and on the deck the arm is free',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const e = engine, rig = e.cameras.add(window.followRig({ pitch: 0.42, distance: 13 }), { priority: 10, blend: 0 }).rig, out = {};
        await __t.frames(2);
        e.dev.halt();
        // the floor check is the only new step: record what it was given and what it gave back
        const calls = [], own = rig._underFloors;
        rig._underFloors = function (...a) { const v = own.apply(this, a); calls.push([a[6], v]); return v; };
        const view = (at, yaw) => {
          e.ops.allow(() => player.placeAt(at)); rig.setView({ yaw }); rig._snap(); rig._d = undefined;
          for (let i = 0; i < 3; i++) e.dev.step(1 / 60, { describe: false });
          const c = e.camera.position, v = rig.getView(), cp = Math.cos(v.pitch), u = [Math.sin(v.yaw) * cp, Math.sin(v.pitch), Math.cos(v.yaw) * cp];
          return { y: c.y, arm: rig.arm, off: Math.max(...['x', 'y', 'z'].map((k, i) => Math.abs(c[k] - (v.lookPoint[k] + u[i] * v.distance)))) };
        };
        // open sky: flat ground, nothing near
        out.sky = view([0, 0, -40], 0.3); out.skyCalls = calls.splice(0);
        // a deck 4 m up over x -3..3 (every z), walkable: one layered ground (the highest layer not above refY + one step)
        const DECK = 4, step = e.control.movement.stepHeight;
        e.ground.set({ height: (x, z, refY) => Math.abs(x) <= 3 && (refY === undefined || refY + step >= DECK) ? DECK : 0 });
        out.under = view([0, 0, -40], 0);              // the arm runs along the deck (+z): under it all the way
        out.edge = view([0, 0, -40], Math.PI / 2);     // the arm runs across (+x): it leaves the deck at x = 3, still below it
        out.on = view([0, DECK, -40], 0);              // standing on the deck: the deck is the player's own floor
        out.deck = DECK; out.clear = rig.ceilingClearance; out.distance = rig.distance;
        return out;
      });
      check('open sky: the floor check hands back the arm it was given, every frame (so the pose is the one before it)', r.skyCalls.length > 0 && r.skyCalls.every(([a, b]) => a === b), JSON.stringify(r.skyCalls));
      check('open sky: the camera sits at the full arm on the view line (within 1e-6)', r.sky.off < 1e-6 && Math.abs(r.sky.arm - r.distance) < 1e-6, JSON.stringify(r.sky));
      check('under the deck: the camera stays ceilingClearance under it, the arm pulled in', r.under.y <= r.deck - r.clear + 1e-9 && r.under.y > r.deck - r.clear - 0.05 && r.under.arm < r.distance, JSON.stringify(r.under));
      check('across the deck edge: the arm leaves the deck below it and keeps its full length', Math.abs(r.edge.arm - r.distance) < 1e-6, JSON.stringify(r.edge));
      check('on the deck: its own floor does not pull the arm in', Math.abs(r.on.arm - r.distance) < 1e-6 && r.on.y > r.deck, JSON.stringify(r.on));
    },
  },
  {
    // a crown or an eave has no collider of its own up there: both island games showed the camera inside one at normal play
    name: 'Follow camera: a mesh with no collider blocks the arm only when registered with rays.addStatic({ occluder: true }), and by default without any option',
    url: URL,
    async run({ check, ev, frames }) {
      const armWith = async ({ register, mode }) => {
        await ev(({ register, mode }) => {
          window.scene('forest');
          engine.colliders.cameraOcclusion = mode ?? 'both';
          engine.cameras.live().rig.setView({ yaw: 0.3, pitch: 0.2, distance: 8 }); engine.cameras.live().rig._d = undefined;
        }, { register, mode });
        await frames(8);
        await ev(({ register }) => {
          const c = engine.camera.position, p = engine.players.local.character.position, m = new THREE.Mesh(new THREE.BoxGeometry(3, 3, 3), new THREE.MeshBasicMaterial());
          m.position.set((c.x + p.x) / 2, (c.y + p.y + 1.5) / 2, (c.z + p.z) / 2); engine.scene.add(m); m.updateMatrixWorld(true);
          window._crown = { m, h: register ? engine.rays.addStatic(m, { occluder: true }) : null };
        }, { register });
        await frames(8);
        return ev(() => { const v = window.view(), { m, h } = window._crown; h?.remove(); m.removeFromParent(); engine.colliders.cameraOcclusion = 'both'; return v; });
      };
      const plain = await armWith({ register: false }), marked = await armWith({ register: true }), colliders = await armWith({ register: true, mode: 'colliders' });
      check('an unregistered mesh does not block: the arm keeps its 8 m', plain.arm > 7.9, JSON.stringify(plain));
      check('a registered mesh pulls the arm in with no gameplay collider and no option', marked.arm < 5, JSON.stringify(marked));
      check("cameraOcclusion: 'colliders' still ignores registered meshes", colliders.arm > 7.9, JSON.stringify(colliders));
    },
  },
  {
    name: 'Follow camera external view control:setView clamps, getView reports, mouseLook: false ignores the mouse',
    url: URL,
    async run({ page, check, ev, frames }) {
      const m = await setupMouse(page, ev);
      await ev(() => window.scene('ground')); await frames(4);
      const r = await ev(async () => {
        const rig = engine.cameras.live().rig;
        rig.setView({ yaw: 1, pitch: -5, distance: 100 });
        const out = { pitch: rig.pitch, distance: rig.distance, yaw: rig.yaw };
        await __t.frames(4);
        const v = rig.getView();
        out.keys = ['yaw', 'pitch', 'distance', 'arm', 'lookPoint', 'look'].every(k => k in v);
        out.lookUp = v.look.y > 0.5;
        rig.mouseLook = false; rig.setView({ pitch: 0.3 });
        return out;
      });
      check('setView clamps pitch to minPitch and distance to maxDistance, keeps yaw', r.pitch === -1.05 && r.distance === 9 && r.yaw === 1, JSON.stringify(r));
      check('getView reports yaw / pitch / distance / arm / lookPoint / look, and look points up after setView({ pitch: min })', r.keys && r.lookUp, JSON.stringify(r));
      await lookUp(page, m, frames);
      const p = await ev(() => engine.cameras.live().rig.pitch);
      check('mouseLook: false: moving the mouse leaves the pitch the game set', p === 0.3, String(p));
    },
  },
];
