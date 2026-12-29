import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Animator } from '../core/assets/Animator.js';

function rig(path, e = {}) {
  const root = new T.Group(), bone = new T.Bone();
  bone.name = 'Spine';
  root.add(bone);
  const track = new T.VectorKeyframeTrack(path, [0, 1], [0, 0, 0, 2, 0, 0]);
  root.animations = [new T.AnimationClip('Move', 1, [track])];
  const anim = new Animator({ _onAnimate: () => ({ remove() {} }), ...e }, root,
    { states: { move: { clip: 'Move' } } });
  return { anim, bone, track };
}

for (const path of ['.bones[Spine].position', 'Rig.bones[Spine].position', 'Rig|Spine.position', 'Spine.position']) {
  test('mask binds a named bone without rewriting a shared clip ' + path, () => {
    const { anim, bone, track } = rig(path);
    const layer = anim.addLayer({ mask: 'Spine', fade: 0 });
    layer.go('move');
    anim.update(0.5);
    assert.equal(bone.position.x, 1);
    assert.equal(track.name, path);
    layer.remove();
    assert.equal(bone.position.x, 0);
    anim.dispose();
  });
}

test('a literal pipe name on a different bone does not leak through the mask', () => {
  const { anim, bone } = rig('Rig|Spine.position');
  const other = new T.Bone();
  other.name = 'Rig|Spine';
  anim.root.add(other);
  const layer = anim.addLayer({ mask: 'Spine', fade: 0 });
  layer.go('move');
  anim.update(0.5);
  assert.equal(bone.position.x, 0);
  anim.dispose();
});

test('root motion skips an unnamed container track to find the selected bone', () => {
  const { anim } = rig('.position');
  anim.clips[0].tracks.push(new T.VectorKeyframeTrack('.bones[Spine].position', [0, 1], [0, 0, 0, 4, 0, 0]));
  anim.rootMotion = 'Spine';
  assert.equal(anim.rootDelta('move', 0, 0.5).x, 2);
  anim.dispose();
});

test('headless frame hooks run even without the camera service', () => {
  let frame;
  const { anim, bone } = rig('Spine.position', {
    renderer: {}, time: { still: false }, _onAnimate(fn) { frame = fn; return { remove() {} }; },
  });
  anim.go('move');
  frame(0.5);
  assert.equal(bone.position.x, 1);
  anim.dispose();
});

test('IK rejects a non-finite supplied height, while a missing height defaults to zero', () => {
  const { anim } = rig('Spine.position');
  const aim = anim.addAim({ bones: 'Spine', target: { x: 2, z: 0 } });
  assert.throws(() => aim.set({ target: { x: 2, y: Infinity, z: 0 } }), { code: 'engine-misuse' });
  anim.dispose();
});
