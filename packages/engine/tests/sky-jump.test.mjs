import test from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three/webgpu';
import { Jobs } from '../core/threads/Jobs.js';
import { SkyLight } from '../modules/sky/light.js';
import { environmentMethods, skyKey } from '../modules/sky/environment.js';

// Real sky sampling, invalidation and queue. Only the PMREM capture is a counter.
function fixture(level = 'high', interval) {
  const engine = { _commits: { epoch: 1 }, events: { on: () => ({ remove() {} }) },
    gfx: { quality: { running: () => level } }, mod: { get: () => ({ value: () => level }) } };
  const jobs = engine.jobs = new Jobs(engine);
  let releases = 0;
  const sky = { ...environmentMethods, engine, dome: { material: { uuid: 'dome', version: 0 } },
    _oEnv: { on: true, manual() {}, mark() {} },
    _envBuild() {
      const env = this._env;
      env.target ??= { texture: {}, dispose() { releases++; } };
      env.key = skyKey(this); env.builds++; env.buildMs = 2;
    } };
  const light = sky.light = new SkyLight(sky);
  sky.uniforms = light.uniforms;
  const set = angle => light.update(new Vector3(Math.cos(angle), Math.sin(angle), 0));
  const draw = (dt = 1 / 30) => { sky._envFrame(dt); sky._envCheck(); };
  const grant = () => jobs.run({ deterministic: true });
  const handle = sky._envStart({ interval });
  set(1);
  draw();
  assert.equal(jobs.pending, 1);
  assert.equal(sky._envSettled(), false);
  grant(); draw(); // first drawn frame refreshes the loading map
  assert.equal(sky._envSettled(), true);
  draw(); // consume the initial deferred check on a stable sky
  assert.equal(jobs.pending, 0);
  const env = sky._env;
  return { sky, light, env, jobs, set, draw, grant, handle, start: env.builds, released: () => releases };
}

for (const [level, seconds] of [['high', 1], ['medium', 2], ['low', 4]]) {
  test('a sudden solar elevation change requests the next budgeted sky capture at ' + level, () => {
    const { sky, env, jobs, set, draw, grant, handle, start } = fixture(level);
    assert.equal(env.interval, seconds);
    set(.99); sky.uniforms.uMie.value += .1; draw();
    assert.equal(jobs.pending, 0, 'gradual sun and weather changes keep their interval');
    set(-.7); set(-.9); draw(); draw();
    assert.equal(jobs.pending, 1, 'coalesce changes before the grant');
    assert.equal(env.builds, start);
    grant();
    assert.equal(env.builds, start, 'the job only grants the late draw');
    sky.uniforms.uMie.value += .2;
    draw();
    assert.equal(env.key, skyKey(sky));
    assert.equal(env.builds, start + 1);
    draw(seconds);
    assert.equal(jobs.pending, 0, 'unchanged sky cannot queue a duplicate');
    sky.uniforms.uMie.value += .1;
    draw(seconds - .01);
    assert.equal(jobs.pending, 0, 'weather still waits for the selected quality interval');
    draw(.02);
    assert.equal(jobs.pending, 1);
    grant(); draw();
    assert.equal(env.builds, start + 2);
    handle.remove();
  });
}

test('a specified interval wins over a direct clock edit, explicit state jumps keep their own refresh', () => {
  const { env, light, jobs, set, draw, grant, handle, start } = fixture('high', 1);
  set(-.9); draw(); draw();
  assert.equal(jobs.pending, 0);
  draw(1); grant(); draw();
  assert.equal(env.builds, start + 1);
  light.jump(); set(1); draw(); grant(); draw();
  assert.equal(env.builds, start + 2);
  handle.remove();
});

test('manual ownership, removal and queued work never revive an old environment', () => {
  const { sky, env, jobs, set, draw, grant, handle, start, released } = fixture();
  sky._oEnv.on = false;
  set(-1); draw();
  assert.equal(jobs.pending, 0);
  sky._oEnv.on = true;
  set(.5); draw();
  assert.equal(jobs.pending, 1);
  handle.remove(); handle.remove(); grant(); set(-1); draw();
  assert.equal(sky._env, null);
  assert.equal(env.builds, start);
  assert.equal(released(), 1);
  assert.equal(jobs.pending, 0);
});
