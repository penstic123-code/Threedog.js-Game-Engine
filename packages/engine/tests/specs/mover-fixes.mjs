// Guards for the character movers and motion state (field ground on both movers, tilted supports, seats, jumps, loads). Vehicle test page: flat floor
// at y 0, rigid installed, the local player inside the physics region (so the auto mover walks it with Rapier). Same format as the other files here.
const J = JSON.stringify;
const READY = { timeout: 60000 };
const rigidReady = ctx => ctx.page.waitForFunction(() => window.engine?.ready && window.engine.rigid?.ready, null, READY);

export const specs = [
  {
    name: '[guard] field ground holds the walker at its edge and lets it slide along, on the Rapier mover and on the grid mover',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const p = engine.players.local.character, S = 1 / 60, out = {};
        // blocked ground east of x = 3 between z -20 and -3 (an arena edge); the floor elsewhere is free
        const field = engine.colliders.add({ shape: 'field', fn: (x, z) => x > 3 && z > -20 && z < -3 });
        let dir = { x: 0, z: 0 };
        const hold = engine.control.take(p, { owner: 'fieldTest', layer: 'script', step: () => dir });
        const walk = (x, z, s) => { dir = { x, z }; engine.dev.step(s, { render: false, describe: false }); };
        const run = mover => {
          p.mover = mover; p.placeAt({ x: 0, z: -12 }); walk(0, 0, 0.3);
          walk(1, 0, 2.5);
          const held = { name: p.mover.name, x: +p.position.x.toFixed(3) };
          walk(0.7, 0.7, 1);
          return { ...held, slideX: +p.position.x.toFixed(3), slideZ: +(p.position.z + 12).toFixed(3) };
        };
        out.rapier = run('auto');
        out.simple = run(c => c._simple);   // the grid mover itself (auto uses it outside the physics region)
        out.radius = p.radius;
        p.mover = 'auto'; hold.remove(); field.remove();
        return out;
      });
      const edge = 3 - r.radius;
      for (const k of ['rapier', 'simple']) {
        const m = r[k];
        ctx.check(`${k}: walking into the field stops at its edge (x near 3 - radius)`, m.name === k && m.x <= edge + 0.02 && m.x > edge - 0.3, J(r));
        ctx.check(`${k}: walking along the edge slides (z grows, x stays out of the field)`, m.slideZ > 1 && m.slideX <= edge + 0.02, J(r));
      }
    },
  },
  {
    name: '[guard] a tilted support is stood on at its surface; an untilted one at its top',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, S = 1 / 60, th = 20 * Math.PI / 180, x0 = -20, z0 = 15, y0 = 3;
        const c = new (engine.players.local.character.constructor)(engine, { rig: { root: new T.Group() }, mover: ch => ch._simple }); engine.add(c.root);
        const deck = new T.Mesh(new T.BoxGeometry(6, 0.2, 6)); deck.position.set(x0, y0, z0); deck.rotation.z = th; engine.scene.add(deck);
        const h = engine.characters.support(deck, { id: 'tilt-deck' });
        const stand = x => { c.placeAt({ x, z: z0 }); c.move(0, 0, false, S); return c.root.position.y; };
        // the top plane passes through the centre lifted 0.1 along its normal (-sin, cos, 0) and rises tan(th) per metre in x
        const surface = x => y0 + 0.1 * Math.cos(th) + Math.tan(th) * (x - (x0 - 0.1 * Math.sin(th)));
        const out = { tilted: [-1.5, 0, 1.5].map(d => [+stand(x0 + d).toFixed(4), +surface(x0 + d).toFixed(4)]) };
        deck.rotation.z = 0; deck.position.y = 0.5;
        out.flat = stand(x0 + 1);
        h.remove(); c.dispose(); deck.removeFromParent();
        return out;
      });
      ctx.check('on a 20° support the feet are on its surface (to 1 mm)', r.tilted.every(([a, b]) => Math.abs(a - b) < 1e-3), J(r));
      ctx.check('untilted, the feet are on its top', Math.abs(r.flat - 0.6) < 1e-6, J(r));
    },
  },
  {
    name: '[guard] a seated driver makes no footsteps',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, p = engine.players.local.character, object = new T.Object3D();
        object.position.set(-20, 0, -5); engine.scene.add(object);
        // a game's own vehicle (vehicle.contract.js) going at 6 m/s: the seat sets the rider's moveAmount to it
        const v = { object, speed: 6, driver: null, seatPosition: () => object.position.clone(), exitPosition: () => ({ x: -22, y: 0, z: -5 }), drive() {} };
        let steps = 0;
        const off = engine.events.on('character:step', ({ character }) => { if (character === p) steps++; });
        p.enter(v); engine.dev.step(1);
        const seated = { steps, amount: p.moveAmount, state: p.state };
        p.exit({ force: true }); off.remove(); object.removeFromParent();
        return seated;
      });
      ctx.check('driving at 6 m/s for 1 s: no character:step', r.amount > 0.4 && r.state === 'drive' && r.steps === 0, J(r));
    },
  },
  {
    name: '[guard] a rider seated in a vehicle on a moving platform stays on its seat',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, p = engine.players.local.character, S = 1 / 60;
        const deck = new T.Mesh(new T.BoxGeometry(6, 0.2, 6)); deck.position.set(-20, 0.5, 20); engine.scene.add(deck);
        const h = engine.characters.support(deck, { id: 'seat-deck' });
        // a cart parked on the deck (a child, so it moves with it); its seat is 1 m above the deck's centre
        const object = new T.Object3D(); object.position.set(0, 1, 0); deck.add(object);
        const v = { object, speed: 0, driver: null, hideDriver: false, seatPosition: () => object.getWorldPosition(new T.Vector3()), exitPosition: () => ({ x: -16, y: 0, z: 20 }), drive() {} };
        p.placeAt({ x: -20, z: 21 }); engine.dev.step(0.2, { render: false });
        const rode = p.support.kind;
        p.enter(v);
        let worst = 0;
        for (let i = 0; i < 60; i++) {
          deck.position.x += 0.05; engine.dev.step(S, { render: false });
          worst = Math.max(worst, p.root.position.distanceTo(v.seatPosition(0)));
        }
        engine.dev.step(S);   // a drawn frame too: the frame-time carry must not move it either
        worst = Math.max(worst, p.root.position.distanceTo(v.seatPosition(0)));
        p.exit({ force: true }); h.remove(); deck.removeFromParent();
        return { rode, worst: +worst.toFixed(4) };
      });
      ctx.check('it stood on the platform before it sat', r.rode === 'platform', J(r));
      ctx.check('while the platform moves 3 m the rider is on the seat (within 1 mm)', r.worst < 1e-3, J(r));
    },
  },
  {
    name: '[guard] a launch is not cut by letting go of a jump held before it',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, S = 1 / 60;
        const c = new (engine.players.local.character.constructor)(engine, { rig: { root: new T.Group() }, jumpCut: 0.5, mover: ch => ch._simple }); engine.add(c.root);
        c.placeAt({ x: -20, z: -25 }); c.move(0, 0, false, S);
        c.jump(); c.move(0, 0, false, S);
        const jumped = c.vy > 0;
        c.launch(15); c.releaseJump();
        const vy = c.vy;
        c.dispose();
        return { jumped, vy };
      });
      ctx.check('the jump key let go after a launch keeps the launch speed', r.jumped && r.vy === 15, J(r));
    },
  },
  {
    name: '[guard] knockback does not survive loadMotion',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, S = 1 / 60;
        const c = new (engine.players.local.character.constructor)(engine, { rig: { root: new T.Group() }, mover: ch => ch._simple }); engine.add(c.root);
        c.placeAt({ x: -20, z: -25 }); c.move(0, 0, false, S);
        const saved = c.saveMotion();
        c.push(8, 0, 1);
        c.loadMotion(saved);
        const x0 = c.root.position.x;
        for (let i = 0; i < 10; i++) c.move(0, 0, false, S);
        const moved = c.root.position.x - x0;
        c.dispose();
        return { moved: +moved.toFixed(4) };
      });
      ctx.check('after loading a still stance it stays still', Math.abs(r.moved) < 1e-3, J(r));
    },
  },
  {
    name: '[guard] Rapier mover: a support lower than step height steps up from physics ground and carries; flat walking and supports below or above are not snapped to',
    url: '/tests/vehicle/index.html',
    timeout: 90000,
    async run(ctx) {
      await rigidReady(ctx);
      const r = await ctx.ev(() => {
        engine.dev.halt();
        const T = window.THREE, p = engine.players.local.character, S = 1 / 60, out = {};
        const slab = (id, x, top, z = -30) => { const m = new T.Mesh(new T.BoxGeometry(3, 0.2, 3)); m.position.set(x, top - 0.1, z); engine.scene.add(m); return { m, h: engine.characters.support(m, { id }) }; };
        // a buried slab (top 0.2 under the floor) and a shelf at 1.6 m on the way, then a low deck (top 0.25, under the 0.45 m step) to walk onto
        const buried = slab('e-buried', -22, -0.2), shelf = slab('e-shelf', -18, 1.6), deck = slab('e-deck', -13, 0.25);
        let dir = { x: 0, z: 0 };
        const hold = engine.control.take(p, { owner: 'stepTest', layer: 'script', step: () => dir });
        p.placeAt({ x: -26, z: -30 }); dir = { x: 0, z: 0 }; engine.dev.step(0.3, { render: false, describe: false });
        out.name = p.mover.name;
        // walk +x over the buried slab and under the shelf: the height stays on the floor
        let lo = Infinity, hi = -Infinity; dir = { x: 1, z: 0 };
        while (p.position.x < -16) { engine.dev.step(S, { render: false, describe: false }); lo = Math.min(lo, p.position.y); hi = Math.max(hi, p.position.y); }
        out.flat = [+lo.toFixed(4), +hi.toFixed(4)];
        // walk on onto the low deck and stop on it
        while (p.position.x < -13) engine.dev.step(S, { render: false, describe: false });
        dir = { x: 0, z: 0 }; engine.dev.step(0.3, { render: false, describe: false });
        out.on = { y: +p.position.y.toFixed(4), kind: p.support.kind, id: p.support.id };
        // the deck slides 1 m in x over a second: the rider goes with it, standing still and steady on top
        const x0 = p.position.x; let ylo = Infinity, yhi = -Infinity;
        for (let i = 0; i < 60; i++) { deck.m.position.x += 1 / 60; engine.dev.step(S, { render: false, describe: false }); ylo = Math.min(ylo, p.position.y); yhi = Math.max(yhi, p.position.y); }
        out.carried = +(p.position.x - x0).toFixed(3); out.rideY = [+ylo.toFixed(4), +yhi.toFixed(4)];
        hold.remove(); for (const s of [buried, shelf, deck]) { s.h.remove(); s.m.removeFromParent(); }
        return out;
      });
      ctx.check('the player walks on the Rapier mover', r.name === 'rapier', J(r));
      ctx.check('flat floor over a buried slab and under a shelf: no snap (height within 1 cm)', r.flat[1] - r.flat[0] < 0.01 && r.flat[1] < 0.1, J(r));
      ctx.check('it stepped up onto the 0.25 m deck and stands on it', Math.abs(r.on.y - 0.25) < 0.01 && r.on.kind === 'platform' && r.on.id === 'e-deck', J(r));
      ctx.check('the moving deck carries it, without jitter', Math.abs(r.carried - 1) < 0.02 && r.rideY[1] - r.rideY[0] < 0.005, J(r));
    },
  },
];
