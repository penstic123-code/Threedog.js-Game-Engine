// Drive the actual host ladder and Quality's frame boundary, without a device.
import '../src/register.js';
import assert from 'node:assert/strict';
import test from 'node:test';
const { Quality } = await import('../src/quality.js');
const { QUALITY_RATIOS } = await import('../src/upscale/UpscaleNode.js');
const { createAdaptive, adapt } = await import('../../engine/core/scene/adaptive.js');

function fixture() {
  let enabled = true, asked = 'auto', scale = 1, size = [1920, 1080];
  const a = createAdaptive({ point: { value: () => enabled }, target: 60, max: 1, held: () => false });
  a.steps = ['resolution'];
  a.warned = true;
  const renderer = { backend: {}, xr: {}, frame: { gate() {} }, getDrawingBufferSize(v) { return v.set(...size); } };
  const e = { ready: true, view: { adaptive: a }, _oPixelRatio: { check() {} },
    mod: { get: () => ({ value: () => asked }) }, host: { canAdaptResolution: () => false, resolutionStep: () => q.resolutionStep(true) } };
  const q = e.quality = Object.assign(Object.create(Quality.prototype), {
    renderer, _owner: e, _nativeAA: true, _upscalerChoice: 'auto', _autoNotch: 0, _manualNotch: 0,
    prepared: true, scene: {}, _watch: { sync() {} }, _flushContent() {}, _syncCamera() {},
    _authoredLods: {}, _managedLods: new Set(),
    _readLevels: () => ({ renderScale: scale }), _upscale: {}, _pipeline: { render() {} },
    _syncAO() {}, _syncExposure() {}, _postTx: { commitAtFrameBoundary() {} },
    caps: { path: 'raster', ceiling: 'high' }, _aoSet: { gtao: { getTextureNode: () => ({}) } }, _sceneLights: [],
    _applyScale() {},
  });
  q._upscale.setQuality = preset => { q.applied = preset; q._upscale.ratio = QUALITY_RATIOS[preset]; };
  const frame = () => q.render(q.scene, {});
  frame();
  return { a, q, frame, heavy: () => adapt(e, 2, 40, false, 40),
    enable(v) { enabled = v; }, ask(v) { asked = v; }, scale(v) { scale = v; }, size(v) { size = v; } };
}

test('fixed quality returns every native resolution notch and does not resurrect it', () => {
  const f = fixture();
  f.heavy(); f.heavy();
  assert.equal(f.q.applied, 'balanced');
  f.enable(false); f.frame();
  assert.equal(f.q.applied, 'native');
  f.enable(true); f.frame();
  assert.equal(f.q._resNotch, 0);
  f.heavy();
  assert.equal(f.q.applied, 'quality');
  f.a.steps = [];
  f.frame();
  assert.equal(f.q.applied, 'native');
});

test('changing the render ceiling restores the ladder, manual Quality steps still work', () => {
  const f = fixture();
  f.heavy(); f.heavy();
  f.scale(.75); f.frame();
  assert.equal(f.q._resNotch, 0);
  assert.equal(f.q.applied, 'performance');
  f.scale(1); f.enable(false); f.frame();
  const manual = f.q.resolutionStep();
  assert.ok(manual.down());
  f.frame();
  assert.equal(f.q.applied, 'quality');
  manual.up(); f.frame();
  assert.equal(f.q.applied, 'native');
});

test('the host only releases its own step, even with a manual step already in effect', () => {
  const f = fixture(), manual = f.q.resolutionStep();
  assert.ok(manual.down());
  f.heavy();
  assert.equal(f.q.applied, 'balanced');
  f.enable(false); f.frame();
  assert.ok(manual.lowered());
  assert.equal(f.q.applied, 'quality');
  manual.up();
  assert.equal(f.q.applied, 'native');
});

test('an unaccepted shared point cannot change the running DLAA resolution', () => {
  const f = fixture();
  assert.equal(f.q.applied, 'native');
  f.ask('bogus'); f.frame();
  assert.equal(f.q.applied, 'native');
  f.ask('dlss'); f.q._upscalerChoice = 'dlss'; f.frame();
  assert.equal(f.q.applied, 'quality');
  f.ask('auto'); f.frame();
  assert.equal(f.q.applied, 'quality');
  f.q._upscalerChoice = 'auto'; f.frame();
  assert.equal(f.q.applied, 'native');
  f.size([2560, 1440]); f.frame();
  assert.equal(f.q.applied, 'quality');
});

test('on recovery ReSTIR sees the new size before drawing the first restored picture', () => {
  const f = fixture(), q = f.q;
  q._nativeAA = false;
  f.size([1000, 540]);
  f.frame();
  f.heavy();
  q.restir = { fits: (w, h) => w <= 640 && h <= 360 };
  q._restirFits = true;
  const gates = [];
  q._applyRestir = () => gates.push(q._restirFits);
  f.frame();
  assert.equal(q.applied, 'balanced');
  assert.equal(q._restirFits, true);
  f.enable(false); f.frame();
  assert.equal(q.applied, 'quality');
  assert.equal(q._restirFits, false);
  assert.deepEqual(gates, [false], 'do not apply twice or enable a stale size');
  f.size([640, 360]); f.frame(); f.frame();
  assert.deepEqual(gates, [false, true], 'resize alone must re-enable exactly once');
});
