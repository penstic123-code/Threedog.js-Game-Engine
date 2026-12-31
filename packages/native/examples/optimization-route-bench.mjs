// Called by optimization-coexist-check --bench [--miss | --unbatched] [--auto-only] [--actors]. Use exactly the
// game benchmark meter and camera digest. No timers on individual draws.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THREE as T, runFrames } from '../src/index.js';
import { meter } from '../src/frameMeter.js';
import { optimizationPolicy } from '../src/scene/optimizationPolicy.js';

// Restart outside the meter so each policy receives the same 160 fixed
// steps, including the same animation phase. The two paths pass in front
// of the occluder at z=-5, in separate lanes with no contact.
function startActors(e, warm, frames) {
  const root = new T.Group();
  const model = new T.Mesh(new T.CapsuleGeometry(.19, .64), new T.MeshStandardMaterial({ color: 0xd97935 }));
  model.position.y = .55;
  model.castShadow = model.receiveShadow = true;
  root.add(model);
  const stride = { dx: .012, dz: 0 };
  const player = e.players.add({ body: { spawn: { x: -1.1, z: -4 }, rig: { root, body: model } },
    drive: () => stride });
  const crate = new T.Mesh(new T.BoxGeometry(.31, .31, .31), new T.MeshStandardMaterial({ color: 0x36aa78 }));
  crate.position.set(1.65, .45, -3);
  crate.castShadow = crate.receiveShadow = true;
  e.scene.add(crate);
  const entry = e.rigid.add(crate, { mass: 2, damping: 0 });
  entry.body.setGravityScale(0, true);
  entry.body.setLinvel({ x: -.34, y: 0, z: 0 }, true);
  const hero = player.character, r = e.renderer;
  const samples = new Float64Array((frames - warm + 1) * 6);
  let drawn = 0, moved = 0;
  function record(i) {
    if (i < warm) return;
    const k = (i - warm) * 6;
    hero.position.toArray(samples, k);
    crate.position.toArray(samples, k + 3);
    if (i === warm) return;
    if (samples[k] > samples[k - 6] && samples[k + 3] < samples[k - 3]) moved++;
    if (r.drawnAt.get(model) === r.info.frame && r.drawnAt.get(crate) === r.info.frame) drawn++;
  }
  return {
    record,
    finish() {
      record(frames);
      const route = createHash('sha256').update(samples).digest('hex');
      const result = { route, drawn, moved, heroDx: samples.at(-6) - samples[0], crateDx: samples.at(-3) - samples[3] };
      console.log('actor-route', JSON.stringify(result));
      assert.equal(moved, frames - warm, 'both actors must move on every measured step');
      assert.equal(drawn, frames - warm, 'both actors must be drawn on every measured step');
      assert.ok(Math.abs(crate.position.x - entry.body.translation().x) < 1e-5);
      return result;
    },
    remove() {
      player.remove();
      model.geometry.dispose();
      model.material.dispose();
      entry.remove();
      e.scene.remove(crate);
      crate.geometry.dispose();
      crate.material.dispose();
    },
  };
}

export async function measure(e, { keep, add, texture, row, hidden, placed }) {
  const { camera, renderer: r } = e, stream = r.backend._stream;
  const miss = process.argv.includes('--miss');
  const unbatched = process.argv.includes('--unbatched');
  const edits = process.argv.includes('--edits');
  const actors = process.argv.includes('--actors');
  if (actors) {
    const { world, rigid, colliders } = await import('threedog');
    const { characters } = await import('@threedog/kits');
    e.use(world(), colliders(), characters({ npcs: false }), rigid());
  }
  const pose = new T.Vector3();
  const rowEdit = edits && e.renderWorld?.edit(row);
  assert.ok(!(miss && unbatched), 'choose a single workload');
  assert.equal(stream.step, false, 'use a Release run without single-stepping');
  // A shared opaque material and instances exercise both native forms.
  // Distinct cutout surfaces force individual material refreshes instead.
  const map = texture([218, 232, 219]);
  const paint = n => keep(new T.MeshStandardMaterial({ map, color: 0x609092 + n * 431,
    roughness: .27 + n * .004, alphaTest: miss ? .31 : 0 }));
  const common = paint(0), grain = keep(new T.SphereGeometry(.075, 16, 12));
  if (miss || unbatched) row.visible = hidden.visible = placed.visible = false;
  const group = unbatched ? add(new T.Group()) : null;
  if (group) group.userData.batch = false;
  const shared = group && keep(new T.BoxGeometry(.32, .39, .34));
  for (let i = 0; i < 128; ++i) {
    const material = miss ? paint(i + 1) : common;
    const mesh = !group && i % 4 === 0;
    const o = mesh ? keep(new T.InstancedMesh(grain, material, 12)) :
      new T.Mesh(shared || keep(new T.BoxGeometry(.32, .27 + (i % 7) * .08, .34)), material);
    if (mesh) for (let j = 0; j < 12; ++j) {
      const x = j < 2 ? -30 : j >= 10 ? 30 : (j % 4 - 1.5) * .17;
      o.setMatrixAt(j, new T.Matrix4().makeTranslation(x, (j % 2) * .2, 0));
    }
    o.castShadow = o.receiveShadow = true;
    o.position.set((i % 16 - 7.5) * .55, -1.8 + Math.floor(i / 16) * .53, -8 - i % 3 * 1.1);
    if (group) group.add(o);
    else add(o);
  }
  await e.start();
  await runFrames(e, 64);
  assert.equal(!!r.engineGI?.ddgi, true);
  const dir = mkdtempSync(join(tmpdir(), '3dog-route-'));
  console.log('route-reports', dir);
  // Keep the first full route separate from the two warmed repeats.
  const controls = process.argv.includes('--auto-only') ? ['auto', 'auto', 'auto'] :
    miss ? ['list', 'auto', 'auto', 'list'] : ['off','list','auto','auto','list','off'];
  const warm = 40, frames = 160;
  let route, actorRoute;
  for (const [j, mode] of controls.entries()) {
    // "list" bypasses only DRAW_SPAN and PROJECTED. Placement, the
    // native draw list and its range trimming remain enabled.
    r._nativeDrawing.policy = optimizationPolicy(mode === 'off' ? 'off' : 'auto');
    stream.spans = mode !== 'list';
    const pair = actors && startActors(e, warm, frames);
    const clock = meter(e, warm);
    function sample(i) {
      if (pair) pair.record(i);
      const t = (i - warm) / (frames - warm);
      if (edits) {
        pose.set(Math.sin(4 * t * Math.PI) * .38, 0, 0);
        if (rowEdit) rowEdit.setTransform({ position: pose });
        else row.position.copy(pose);
      }
      camera.position.set(Math.sin(t * Math.PI * 2) * .9, .35, .5 + 5 * t);
      camera.lookAt(0, 0, -7);
    }
    let motion;
    try {
      await runFrames(e, frames, { meter: clock, sample });
      if (pair) {
        motion = pair.finish();
        assert.equal(motion.route, actorRoute ??= motion.route, 'actor route changed between controls');
      }
    } finally {
      if (pair) pair.remove();
    }
    const file = join(dir, j + '-' + mode + '.bench.json');
    clock.save(file);
    const b = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(b.conditions.route && !b.conditions.changed && !b.upscale);
    assert.equal(b.conditions.route, route ??= b.conditions.route);
    assert.equal(b.intervals, frames - warm);
    assert.equal(b.aliasViolationsAtEnd, 0);
    const { replay } = b.optimizations.paths;
    const w = replay.evidence;
    assert.equal(w.unreadyDraws, 0);
    if (process.argv.includes('--digest')) console.log('digest', j, createHash('sha256').update(r.readPixels()).digest('hex'));
    if (mode !== 'auto') assert.equal(w.nativeSpanDraws, 0);
    console.log('route', JSON.stringify({ mode, miss, unbatched, ...(actors ? { motion, renderWorld: w.renderWorld } : {}),
      ms: b.frameMedianMs, p95: b.frameP95Ms, gpu: b.gpuMedianMs,
      cpu: +b.processCpuMsPerFrame.toFixed(2), submit: b.renderThread.submit, spans: w.nativeSpanDraws,
      dispatch: w.jsObjectDispatches, drawChecks: w.jsDrawChecks, discarded: w.spanMissDrawChecks }));
  }
}
