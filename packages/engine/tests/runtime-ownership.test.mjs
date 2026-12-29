import assert from 'node:assert/strict';
import test from 'node:test';
import { Group, Mesh, AnimationClip, NumberKeyframeTrack } from 'three/webgpu';
import { Things } from '../core/scene/things.js';
import { Animator } from '../core/assets/Animator.js';
import { Audio } from '../core/audio/Audio.js';

test('assigning an id to a session object replaces its previous disposal registration only after validation', () => {
  const owned = new Set(), root = new Group();
  root.name = 'windmill';
  const engine = {
    session: { _phase: () => 'play' }, ops: {}, time: { tick: 1 },
    _runtime: { adopt: h => owned.add(h), release: h => owned.delete(h) },
  };
  const things = engine._things = new Things(engine);
  const first = things.add(root);
  assert.equal(first.stable, false);
  assert.equal(things.live(root.name), null);
  assert.throws(() => things.add(root, { id: 'bad#id' }), { code: 'thing-id' });
  assert.ok(owned.has(first.scope));
  const named = things.add(root, { id: root.name });
  assert.deepEqual([...owned], [named.scope]);
  things.forget(root);
  assert.equal(owned.size, 0);
});

function face() {
  const mesh = new Mesh();
  mesh.morphTargetDictionary = { smile: 0 };
  mesh.morphTargetInfluences = [0];
  return mesh;
}
const engine = () => ({ _onAnimate() { return { remove() {} }; } });

test('reading morph names does not capture a stale baseline and clearing twice leaves new weights alone', () => {
  const a = face(), b = face(), animator = new Animator(engine(), new Group().add(a, b));
  assert.deepEqual(animator.morphNames(), ['smile']);
  a.morphTargetInfluences[0] = 0.2;
  b.morphTargetInfluences[0] = 0.3;
  animator.setMorph('smile', 0.8);
  animator.update(0.1);
  animator.setMorph('smile', null);
  assert.deepEqual([a.morphTargetInfluences[0], b.morphTargetInfluences[0]], [0.2, 0.3]);
  a.morphTargetInfluences[0] = 0.6;
  animator.setMorph('smile', null);
  assert.equal(a.morphTargetInfluences[0], 0.6);
  animator.dispose();
});

test('release returns a morph to the current clip sample, including a paused mixer', () => {
  const mesh = face();
  mesh.animations = [new AnimationClip('smile', 1, [new NumberKeyframeTrack('.morphTargetInfluences[0]', [0, 1], [0, 1])])];
  const animator = new Animator(engine(), mesh, { states: { smile: { clip: 'smile' } } });
  animator.go('smile');
  animator.update(0.25);
  animator.setMorph('smile', 1);
  animator.update(0.25);
  animator.update(0);
  assert.equal(mesh.morphTargetInfluences[0], 1);
  animator.setMorph('smile', null);
  assert.equal(mesh.morphTargetInfluences[0], 0.5);
  animator.dispose();
});

function audioBus() {
  const node = () => ({ links: new Set(), connect(target) { this.links.add(target); }, disconnect(target) { this.links.delete(target); } });
  const master = node(), destination = node();
  master.connect(destination);
  return Object.assign(Object.create(Audio.prototype), {
    ctx: { destination, createGain() { throw Error('node quota'); } }, master, _inserts: [], _chains: {},
  });
}
test('a failing insert factory leaves no phantom AudioNode or DSP registration', () => {
  const audio = audioBus();
  assert.throws(() => audio.addDsp('master', { kind: 'gain' }), /node quota/);
  assert.throws(() => audio.addNode('master', () => { throw Error('create failed'); }), /create failed/);
  assert.equal(audio._inserts.length, 0);
});

test('an insert rejected while wiring does not mute the existing bus', () => {
  const audio = audioBus();
  assert.throws(() => audio.addNode('master', () => ({ connect() { throw Error('no outputs'); } })), /no outputs/);
  assert.deepEqual([...audio.master.links], [audio.ctx.destination]);
  assert.equal(audio._inserts.length, 0);
});
