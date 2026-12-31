// User mutations separate the representatives on either side of a callback.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { Fn, vec3, uniform } = await import('three/tsl');
const { OnAfterObjectUpdate } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { default: StandardDrawingPipeline } = await import('three/src/renderers/common/StandardDrawingPipeline.js');
const { native } = await import('../src/addon.js');
const r = await new NativeRenderer({ width: 160, height: 64 }).init();
const camera = new T.OrthographicCamera(-2.5, 2.5, 1, -1, .1, 10);
camera.position.z = 3;
const scene = new T.Scene();
const g = new T.PlaneGeometry(.8, 1);
const flat = new T.MeshBasicMaterial({ color: 0x34b2d9 });
const tint = uniform(new T.Color(0x2266bb));
const custom = new T.MeshBasicNodeMaterial({ colorNode: tint });
const other = new T.MeshStandardMaterial({ emissive: 0x508040 });
const items = [];
for (let i = 0; i < 5; ++i) {
  const o = new T.Mesh(g, i === 1 ? other : flat);
  o.position.x = i - 2;
  o.renderOrder = i + 1;
  scene.add(o);
  items.push(o);
}
const failures = [];
function acquire() {
  flat.colorWrite = true;
  flat.color.setHex(0x34b2d9);
  tint.value.setHex(0x2266bb);
  r.beginFrame();
  r.render(scene, camera);
  return Buffer.from(r.readPixels());
}
function check(label, install) {
  acquire(); acquire();
  const before = acquire();
  let calls = 0;
  const off = install(() => ++calls);
  try {
    const a = acquire(), b = acquire();

    r.records.enabled = false;
    const expected = acquire();
    assert.equal(calls, 3, label);
    assert.ok(!before.equals(expected), label + ' must affect the reference image');
    if (!a.equals(expected) || !b.equals(expected)) failures.push(label);
  } finally {
    r.records.enabled = true;
    off();
  }
}
function hook(index, name, change) {
  return count => {
    items[index][name] = () => { count(); change(); };
    return () => { delete items[index][name]; };
  };
}
const post = new T.MeshBasicNodeMaterial();
try {
  r.backend._stream.step = false; // keep the validation layer active
  check('leader changed the pipeline', hook(0, 'onAfterRender', () => { flat.colorWrite = false; }));
  check('unrelated object changed a later material', hook(1, 'onBeforeRender', () => { flat.colorWrite = false; }));
  const previous = r.drawingPipeline;
  r.drawingPipeline = new StandardDrawingPipeline();
  try {
    check('alternate drawing pipeline', hook(0, 'onAfterRender', () => { flat.colorWrite = false; }));
  } finally { r.drawingPipeline = previous; }
  check('custom dispatch', count => {
    r.setRenderObjectFunction(function (o, ...args) {
      if (o === items[2]) { count(); flat.colorWrite = false; }
      this.renderObject(o, ...args);
    });
    return () => r.setRenderObjectFunction(null);
  });
  for (const o of items) if (o.material === flat) o.material = custom;
  check('shared TSL uniform', hook(1, 'onAfterRender', () => { tint.value.setHex(0xd0301c); }));
  console.log('mismatching paths', failures);
  const copy = g.clone();
  let events = 0;
  post.colorNode = Fn(() => {
    OnAfterObjectUpdate(({ object }) => {
      ++events;
      object.geometry.setDrawRange(999, 1);
    });
    return vec3(1, 0, 0);
  })();
  items[0].material = post;
  items[0].geometry = copy;
  try {
    const first = acquire();

    assert.equal(events, 1);
    assert.ok(!first.equals(acquire()), 'afterObject can empty the next draw');
  } finally { copy.dispose(); }
  assert.deepEqual(failures, []);
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
} finally {
  g.dispose();
  for (const m of [flat, other, custom, post]) m.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total, 0);
assert.equal(receipt.unreleasedAtShutdown.resHandles + receipt.unreleasedAtShutdown.uniforms, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('record-order-check: ok', receipt.adapter, receipt.observed, receipt.counts);
