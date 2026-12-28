// engine.dev.catalog('picture'): every picture capability on one line each: on now, can it run here, rough cost, one way to turn it on, where it is
// explained, what it cannot do. Capabilities only, never values: no row says how strong or which color. Read live, so nothing drifts:
//   three's own features: the small table below (the only list in the engine; each row reads its "on" off the scene and renderer)
//   post effects in the chain: their own definition's `about` (@threedog/post-effects puts it on every effect), "runs here" from the chain's rule
//   effects not added yet: `offered` (factories with .about); the dev bridge passes the ones of @threedog/post-effects, which the engine never imports
import * as THREE from 'three/webgpu';
import { runsHere } from '../../render/postRuns.js';
import { backendName } from '../../render/backend.js';
import { pictureChecks } from './pictureChecks.js';
import { someLight } from '../base/util.js';
import { sceneFog, sceneEnvironment, outputStage } from './describeRender.js';

const R34 = s => `recipes/23-lighting.md §"${s}"`, EXTRAS = R34('Soft shadows, area lights, translucency, lens flare');

/** What the scene holds that no single field says: walked once per menu (the menu is asked for, never per frame) */
function sceneHas(scene) {
  const has = { area: false, sss: false, flare: false, probes: false };
  scene.traverse(o => {
    if (o.isRectAreaLight) has.area = true;
    if (o.isLensflare || o.isLensflareMesh) has.flare = true;
    if (o.isLightProbeGrid) has.probes = true;
    if (o.isMesh) for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m?.isMeshSSSNodeMaterial) has.sss = true;
  });
  return has;
}

/**
 * three.js's own picture features. Each row: on(e, has), runs (renderers it runs on), cost, on-line, recipe, limits.
 * Why here and not on three's classes: three carries no such facts; this is the one table, the effects carry their own.
 */
const THREE_ROWS = [
  { id: 'fog', on: e => !!sceneFog(e.scene), cost: 'low', how: 'engine.use(fog({ density: 0.02, falloff: 0.1 }))', recipe: R34('Fog: the fog module'),
    limits: 'exponential height fog lit by the sun and the sky; nothing shadows it yet, so no light shafts (describe().fog says why). Your own fog function: engine.use(myFog(), { replaces: "fog" })' },
  { id: 'environment map', on: e => !!sceneEnvironment(e.scene), cost: 'low', how: 'engine.scene.environment = pmrem.fromScene(new RoomEnvironment()).texture', recipe: R34('Environment maps'),
    limits: 'one map seen from one point for the whole scene: no local reflections, no shadow in it (indoors gets sky light)' },
  { id: 'tone curve', on: (e, has) => has.outputOwner === 'renderer' && e.renderer.toneMapping !== THREE.NoToneMapping, cost: 'low', how: 'engine.renderer.toneMapping = THREE.AgXToneMapping', recipe: R34('Exposure and the tone curve'),
    limits: 'one curve and one exposure for the whole screen (autoExposure for one that adapts, WebGPU)' },
  { id: 'shadows', on: e => !!e.renderer.shadowMap?.enabled && someLight(e.scene, l => l.castShadow), cost: 'medium', how: 'light.castShadow = true; mesh.castShadow = mesh.receiveShadow = true',
    recipe: 'recipes/23-lighting.md', limits: 'one box per light: nothing outside it casts; each cascade or point light face is another render of the scene' },
  { id: 'lightmap', on: e => !!e._lightmap, cost: 'low', how: "await engine.gfx.lightmap.load('light/main/')", recipe: R34('Lightmaps (baked light on what never moves)'),
    limits: 'only what never moves; a moved mesh keeps its old light, a new light is not in it' },
  { id: 'light probes', on: (e, has) => !!e._probeSets?.size || has.probes, cost: 'low', how: 'await engine.gfx.probes.bake({ bounds, spacing })', recipe: R34('Light probes (baked indirect light)'),
    limits: 'soft indirect light only, no reflections; light blends between probes, so thin walls leak' },
  { id: 'reflection probes', on: e => !!e._reflectionProbes?.size, cost: 'low', how: 'engine.gfx.probes.addReflection({ bounds })', recipe: R34('Reflection probes (local indoor reflections)'),
    limits: 'static local capture until probe.bake() is called; parallax follows each zone capture origin' },
  { id: 'area lights', on: (e, has) => has.area, cost: 'medium', how: 'engine.scene.add(new THREE.RectAreaLight(color, intensity, w, h))', recipe: EXTRAS,
    limits: 'no shadows; lights MeshStandard / MeshPhysical only' },
  { id: 'translucency (SSS)', on: (e, has) => has.sss, cost: 'low', how: 'new THREE.MeshSSSNodeMaterial({ ... }) (three/webgpu)', recipe: EXTRAS,
    limits: 'a per-light approximation, not light traveling through the volume' },
  { id: 'lens flare', on: (e, has) => has.flare, cost: 'low', how: 'light.add(lensflare) (LensflareMesh)', recipe: EXTRAS,
    limits: 'follows one light; hidden only by what the depth test sees' },
];

/** "yes", or why not: the chain's own rule for effects (runsHere), the renderer kind for three's WebGPU-only features */
const runsText = w => (w ? `held: ${w.why}` : 'yes');

function postRow(e, name, about, inChain) {
  const a = about ?? {};
  return { id: name, from: about ? '@threedog/post-effects' : 'game', on: inChain ? !!inChain.enabled : false,
    runs: runsText(inChain ? runsHere(inChain._def, e) : runsHere({ backend: a.backend }, e)), cost: a.cost ?? 'unknown', how: a.on ?? (inChain ? 'in the chain (the game\'s own effect)' : ''),
    recipe: a.recipe ?? 'recipes/24-post.md §"Post effect chain"', limits: a.limits ?? 'not declared (give the effect an about field)' };
}

/**
 * The picture menu. @param {any} e @param {{ offered?: any[] }} [o] offered: effect factories (with .about) or { name, ...about }
 * @returns {{ id: 'picture', kind: 'menu', env: any, rows: any[], checks: { id: string, text: string }[], more: string | null }}
 */
export function pictureMenu(e, { offered = [] } = {}) {
  const r = e.renderer, output = outputStage(e);
  const has = { ...sceneHas(e.scene), outputOwner: output.owner };
  const rows = THREE_ROWS.map(t => ({ id: t.id, from: 'three', on: !!t.on(e, has), runs: 'yes',
    cost: t.cost, how: t.how, recipe: t.recipe, limits: t.limits }));
  const chain = e.gfx.post?._list ?? [], names = new Set(chain.map(h => h.name));
  for (const h of chain) {
    const row = postRow(e, h.name, h._def.about, h);
    if (h.slot === 'tone') row.on = output.effect?.name === h.name;
    rows.push(row);
  }
  let listed = 0;
  for (const x of offered) {
    const about = typeof x === 'function' ? x.about : x, name = typeof x === 'function' ? x.name : x?.name;
    if (!about || !name || names.has(name)) continue;
    names.add(name); listed++;
    rows.push(postRow(e, name, about, null));
  }
  return { id: 'picture', kind: 'menu', env: { outputOwner: output.owner, toneEffect: output.effect?.name ?? null, renderer: r.backend?.isNativeBackend ? 'NativeRenderer' : 'WebGPURenderer', backend: backendName(r), preset: e.gfx.quality.preset },
    rows, checks: pictureChecks(e),
    more: listed ? null : "effects not added yet: threedog catalog picture lists them, or engine.dev.catalog('picture', { offered: Object.values(await import('@threedog/post-effects')) })" };
}
