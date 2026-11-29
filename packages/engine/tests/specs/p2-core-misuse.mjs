// P2 audit fixes (2026-11-28): wrong arguments to core calls say what is wrong at the call (coded error) instead of failing later or silently,
// and the small mismatches the audit found (prototype names, ops.run(null), pointer-lock time, Start button after a failed new game).
import * as THREE from 'three';
import { ease } from '../../core/base/easing.js';
import { hintFor } from '../../core/base/errorHints.js';
import { readParams } from '../../core/base/params.js';
import { declareUniforms } from '../../render/uniformDecl.js';
import { mergeCommon } from '../../render/mergeCommon.js';

const quiet = fn => { const w = console.warn, e = console.error, lines = []; console.warn = console.error = (...a) => lines.push(a.map(String).join(' ')); try { return [fn(), lines]; } finally { console.warn = w; console.error = e; } };
const codeOf = fn => { try { fn(); return null; } catch (e) { return e?.code ?? 'raw:' + e?.message; } };

export const specs = [
  {
    name: 'P2 core misuse (pure): inherited names are unknown, a uniform array of 1 or 5 throws, mergeCommon drops a differing attribute layout',
    url: '/?cutscene=skip',
    async run({ check }) {
      const fn = ease('constructor');   // (the warning itself is dev-only: this Node process may not be in dev)
      check("ease('constructor') is linear, not Object", fn(0.3) === 0.3 && fn !== Object);
      check("a message tagged [constructor] has no hint", hintFor('boom [constructor]') === null);
      const [rp, rpWarn] = quiet(() => codeOf(() => readParams('x', { a: 'int?' }, { toString: 1 })));
      check('readParams: an option named toString is an unknown option (throws in dev, warns in release)', rp === 'module-params' || rpWarn.length > 0, JSON.stringify([rp, rpWarn]));
      check('uniforms: [0.4] throws material-option', codeOf(() => declareUniforms('wind uniforms', { uK: [0.4] })) === 'material-option');
      check('uniforms: 5 numbers throws material-option', codeOf(() => declareUniforms('wind uniforms', { uK: [1, 2, 3, 4, 5] })) === 'material-option');
      check('uniforms: 3 numbers still a vec3', declareUniforms('w', { uK: [1, 2, 3] }).decl === 'uniform vec3 uK;');
      const box = (itemSize) => { const g = new THREE.BoxGeometry(); const uv = g.attributes.uv.array; g.setAttribute('uv', new THREE.BufferAttribute(itemSize === 2 ? uv : new Float32Array(24 * 3), itemSize)); return g; };
      const [merged] = quiet(() => mergeCommon([box(2), box(3)]));
      check('mergeCommon: a uv that is vec2 on one geometry and vec3 on the other is dropped, a geometry comes back', merged?.isBufferGeometry && !merged.attributes.uv && merged.attributes.position.count === 48, String(merged));
    },
  },
  {
    name: 'P2 core misuse (engine): use / add / ops / audio / fade / stream / thing.set refuse a wrong argument at the call',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const code = fn => { try { fn(); return null; } catch (e) { return e?.code ?? 'raw:' + e?.message; } };
        const out = {}, Node3 = engine.scene.constructor;   // the page has no THREE global: a Scene is an Object3D too
        out.useEmpty = code(() => engine.use({}));
        out.useString = code(() => engine.use('sky'));
        out.addLoader = code(() => engine.add({ scene: new Node3(), animations: [] }));
        out.addUndefined = code(() => engine.add(undefined));
        engine.ops.define('p2.need', { args: { shop: 'string' }, run: () => ({}) });
        out.opsNull = code(() => engine.ops.run('p2.need', null));
        out.canNull = code(() => engine.ops.can('p2.need', null));
        out.vol = code(() => engine.audio.setVolume('master', '0.3'));
        out.duck = code(() => engine.audio.duck({ music: 'low' }));
        out.streamNoBuild = code(() => engine.stream.add({ position: [0, 0], radius: 3 }));
        out.streamRadius = code(() => engine.stream.add({ position: [0, 0], radius: 'big', build: () => new Node3() }));
        const o = new Node3(); engine.add(o, { id: 'p2-rock' });
        out.setScale = engine.ops.can('thing.set', { id: 'p2-rock', scale: 'big' }).code;
        out.setRot = engine.ops.can('thing.set', { id: 'p2-rock', rotation: 'x' }).code;
        out.setOk = engine.ops.can('thing.set', { id: 'p2-rock', scale: 2 }).ok;
        return out;
      });
      check('engine.use({}) and engine.use("sky") throw engine-misuse', r.useEmpty === 'engine-misuse' && r.useString === 'engine-misuse', JSON.stringify([r.useEmpty, r.useString]));
      check('engine.add(loaderResult) and engine.add(undefined) throw engine-misuse', r.addLoader === 'engine-misuse' && r.addUndefined === 'engine-misuse', JSON.stringify([r.addLoader, r.addUndefined]));
      check('ops.run / can with null args say the missing arg (op-misuse) like {}', r.opsNull === 'op-misuse' && r.canNull === 'op-misuse', JSON.stringify([r.opsNull, r.canNull]));
      check('audio.setVolume("0.3") and duck({ music: "low" }) throw engine-misuse', r.vol === 'engine-misuse' && r.duck === 'engine-misuse', JSON.stringify([r.vol, r.duck]));
      check('stream.add without build or with radius "big" throws', r.streamNoBuild === 'module-params' && r.streamRadius === 'module-params', JSON.stringify([r.streamNoBuild, r.streamRadius]));
      check('thing.set with scale "big" / rotation "x" is refused with badScale / badRotation, a number passes', r.setScale === 'badScale' && r.setRot === 'badRotation' && r.setOk === true, JSON.stringify([r.setScale, r.setRot, r.setOk]));
    },
  },
];
