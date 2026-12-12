// followRig({ follow: { x, y, z } }): the camera follows only the named axes of the (drawn, blended) body; a held axis keeps the value it had when the rig took the body.
// Page: tests/camera-look (a player on flat ground, followRig exported on window).
const URL = '/tests/camera-look/index.html';

export const specs = [
  {
    name: 'followRig follow axes: x only at 144 fps over a 60 Hz step, the camera moves every frame by the same amount, y and z stay',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const p = window.player, STEP = 1 / 60;
        p.placeAt([0, 0, 5]);
        const h = engine.cameras.add(window.followRig({ follow: { x: true, y: false, z: false }, smoothing: 1e4, mouseLook: false, ground: 'none', hideTargetNear: 0 }), { priority: 50, blend: 0 });
        const fps = 144, dt = 1 / fps, xs = [], zs = [], ys = [];
        let acc = 0;
        engine.cameras._frame(dt);   // takes the body: held axes are the ones here
                for (let f = 0; f < fps + 10; f++) {   // the first 10 frames settle the rig and the pose history
          acc += dt;
          while (acc >= STEP) { acc -= STEP; p.position.x += 0.075; p.position.y += 0.0; p.position.z = 5 + 0.01 * f; engine._poses.end(); }   // the body moves on the fixed step
          engine.time.stepBlend = acc / STEP;
          engine.cameras._frame(dt);
          if (f < 10) continue;
          const v = h.rig.getView().lookPoint; xs.push(v.x); ys.push(v.y); zs.push(v.z);
        }
        engine.time.stepBlend = 1; h.remove();
        const d = xs.slice(1).map((x, i) => x - xs[i]);
        return { d, ys, zs };
      });
      const mean = r.d.reduce((a, b) => a + b, 0) / r.d.length, lo = Math.min(...r.d), hi = Math.max(...r.d);
      check("the camera x changes on every frame gap", r.d.every(v => v > 0), `min ${lo} d=${r.d.slice(0, 12).map(v => v.toFixed(4))}`);
      check('the per-frame movement is even (blended target, not the step\'s)', lo > mean * 0.8 && hi < mean * 1.2, `min ${lo} mean ${mean} max ${hi}`);
      check('z is held (the body\'s z drifted, the camera\'s did not)', r.zs.every(z => Math.abs(z - r.zs[0]) < 1e-6), `${r.zs[0]}..${r.zs[r.zs.length - 1]}`);
      check('y is held', r.ys.every(y => Math.abs(y - r.ys[0]) < 1e-6));
    },
  },
  {
    name: 'followRig follow axes: a wrong key throws, the held axes survive save / load of the rig',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        let err = '';
        try { engine.cameras.add(window.followRig({ follow: { w: true } }), { priority: 40 }); } catch (e) { err = e.message; }
        const p = window.player; p.placeAt([0, 0, 7]);
        const h = engine.cameras.add(window.followRig({ follow: { x: true, y: false, z: false }, mouseLook: false, ground: 'none' }), { priority: 50, blend: 0 });
        engine.cameras._frame(1 / 60);
        const saved = h.rig.save();
        p.placeAt([0, 0, 40]);
        engine.cameras._frame(1 / 60);
        const held = h.rig.getView().lookPoint.z;
        h.rig.load(saved); p.placeAt([0, 0, 90]); engine.cameras._frame(1 / 60);
        const out = { err, saved, held, after: h.rig.getView().lookPoint.z };
        h.remove();
        return out;
      });
      check('an unknown follow axis is named in the error', /follow/.test(r.err) && /w/.test(r.err), r.err);
      check('the rig keeps z = 7 after the body was placed at 40', Math.abs(r.held - 7) < 1e-3, JSON.stringify(r));
      check('the held axes are in the rig save and come back', r.saved.hold && Math.abs(r.saved.hold.z - 7) < 1e-6 && Math.abs(r.after - 7) < 1e-3, JSON.stringify(r));
    },
  },
  {
    // 新开局基线可能在 rig 还没找到身体时取：那时的零向量不是位置，存出去会把相机锁在 0
    name: '[guard] followRig follow axes: a rig with no body yet saves no held axis, a pending load is passed on, and the body then gives its own value',
    url: URL,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const opts = { follow: { x: true, y: false, z: false }, mouseLook: false, ground: 'none' };
        const rig = window.followRig(opts).make(engine);   // made, never framed: no body yet
        const bare = rig.save();
        rig.load({ hold: { z: 3 } });
        const pending = rig.save();
        const p = window.player; p.placeAt([0, 0, 12]);
        const h = engine.cameras.add(window.followRig(opts), { priority: 50, blend: 0 });
        h.rig.load(bare);   // what a new game does with the baseline, before the rig's first frame
        engine.cameras._frame(1 / 60);
        const out = { bare, pending, z: h.rig.getView().lookPoint.z };
        h.remove();
        return out;
      });
      check('no body: the save has no hold', !r.bare.hold, JSON.stringify(r));
      check('a load waiting for the body is in the save as loaded', r.pending.hold?.z === 3, JSON.stringify(r));
      check('the baseline taken before the body leaves the held z to the body (12, not 0)', Math.abs(r.z - 12) < 1e-3, JSON.stringify(r));
    },
  },
];
