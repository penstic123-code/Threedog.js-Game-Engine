// A style pack is a module (recipe 21): switching looks twice leaves the scene, renderer and hooks as they were. Why a test: a leftover light or a stale fog shows only
// as a slightly wrong picture, long after the switch that caused it.
// 不许绕开: every pack and the template is installed for real through the real ctx, and the check reads the three.js objects, so a new direct write in any of their files fails here.
import { mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';
import { copyTemplates } from '../lib/scaffold.mjs';

export const name = 'picture switch: the default game template is a picture module, and switching twice leaves nothing behind';
const url = (...p) => pathToFileURL(join(ENGINE, '..', ...p)).href;

export async function run({ check }) {
  const { THREE } = await import('threedog');
  const { moduleMethods } = await import(pathToFileURL(join(ENGINE, 'core', 'engine', 'modules.js')).href);
  const hooks = new Set(), posts = new Set();
  const handle = (set, v) => { set.add(v); return { set() {}, remove() { set.delete(v); } }; };
  const scene = new THREE.Scene(), background = scene.background = new THREE.Color(0x123456);
  const uniform = v => ({ value: v });
  const e = Object.assign(Object.create(moduleMethods), {
    _modules: new Map([['sky', {}]]), _modInst: new Map(), _modTracked: new Map(), _modState: new Map(), _borrowed: new WeakMap(), disposed: false,
    scene, tier: 'high', focus: new THREE.Vector3(), camera: new THREE.PerspectiveCamera(),
    renderer: { toneMapping: THREE.LinearToneMapping, shadowMap: { type: THREE.PCFShadowMap }, getPixelRatio: () => 1 },
    gfx: {
      uniforms: { uDaylight: uniform(1), uSunDir: uniform(new THREE.Vector3(0, 1, 0)), uWeatherLight: uniform(1), uTime: uniform(0) },
      sky: { dome: { visible: true }, rows: 'start', override(spec) { this.rows = spec.name; return { remove: () => { this.rows = 'start'; } }; } },
      lights: { sun: new THREE.DirectionalLight() },
      post: { add: fx => handle(posts, fx), get: () => null }, shadows: { setMapSize() {}, mapSizeForLevel: () => 2048, add: () => handle(new Set(), 0) }, quality: { running: () => 'high', watchRunning: () => ({ remove() {} }) },
    },
    onRender: fn => handle(hooks, fn),
    events: { on: () => ({ remove() {} }) },
    session: { _untrack: h => h, release() {} },
  });
  const state = () => JSON.stringify({ kids: scene.children.length, fog: scene.fog, same: scene.background === background, bg: background.getHex(), tone: e.renderer.toneMapping,
    shadow: e.renderer.shadowMap.type, dome: e.gfx.sky.dome.visible, rows: e.gfx.sky.rows, hooks: hooks.size, posts: posts.size });
  const start = state();

  const gpuGame = mkdtempSync(join(ENGINE, '..', 'tools', 'td-pic-gpu-'));
  copyTemplates(gpuGame, { name: 'g' });
  try {
    const { createPicture } = await import(url('tools', basename(gpuGame), 'picture', 'index.js'));
    const m = createPicture();
    check('template: a type picture module holding the picture slot', m.type === 'picture' && m.provides.includes('picture') && m.provides.includes('tone'), JSON.stringify(m.provides));
    // round 1 under a sky (the sky's sun and environment light the scene: the picture adds one override and no light), round 2 without one (its own studio lights, named for the sun slot)
    for (let round = 1; round <= 2; round++) {
      if (round === 2) e._modules.delete('sky');
      e._modInst.set(m.name, { ac: new AbortController() });
      const api = m.install(e, e._modCtx(m));
      check(round === 1 ? 'template: under a sky it adds no light of its own (override only)' : 'template: without a sky its main light carries the name the sun slot looks for',
        round === 1 ? scene.getObjectByName('sun') == null && e.gfx.sky.rows === 'studio' : scene.getObjectByName('sun')?.isLight === true);
      const disposed = [];
      for (const mat of Object.values(api.materials)) mat.addEventListener('dispose', () => disposed.push(mat));
      for (const h of [...e._modTracked.get(m.name)]) h.remove();
      e._modTracked.delete(m.name);
      check(`template: round ${round} leaves scene, renderer and hooks as they were`, state() === start, state());
      check('template: its materials are disposed', disposed.length === Object.keys(api.materials).length);
    }
  } finally {
    rmSync(gpuGame, { recursive: true, force: true });
  }
}
