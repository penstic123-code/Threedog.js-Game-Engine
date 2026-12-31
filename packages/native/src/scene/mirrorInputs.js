// A planar reflection is a color image. Depth-only caster equivalence is
// insufficient: a material, layer, fog, light, clear color or texture can
// change without any movement. Restrict exact reuse to stock unlit inputs.
import { BackSide, Color, Material, Mesh, InstancedMesh, MeshBasicMaterial, MeshStandardMaterial, NormalBlending, NoBlending } from 'three/webgpu';
import { hasDrawNodes, perObjectDraw, staticFlag } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { alphaSource, attribute, geometryInputs } from './cascadeReuse.js';
import { GRP, INFO } from './gather.js';

const clear = new Color();
const attrs = ['normal', 'tangent', 'color', 'uv', 'uv1', 'uv2', 'uv3'];
const maps = ['map', 'alphaMap', 'lightMap', 'aoMap', 'roughnessMap', 'normalMap', 'metalnessMap', 'emissiveMap', 'bumpMap'];
const fields = ['opacity', 'side', 'alphaTest', 'vertexColors', 'transparent', 'depthTest', 'depthWrite', 'depthFunc',
  'colorWrite', 'polygonOffset', 'polygonOffsetUnits', 'polygonOffsetFactor', 'aoMapIntensity', 'lightMapIntensity',
  'fog', 'wireframe', 'wireframeLinewidth', 'blending', 'premultipliedAlpha', 'toneMapped', 'flatShading',
  'roughness', 'metalness', 'emissiveIntensity', 'bumpScale', 'envMapIntensity'];

function color(k, c) {
  k.add(c?.r); k.add(c?.g); k.add(c?.b);
}

// Camera-centred sky shells move with the source. During a bounded hold
// classify this as camera motion. A shell moving away from the eye, any
// rotation/scale change, or any other mesh transform still breaks history.
function pose(k, o, m, source, adaptive) {
  const w = o.matrixWorld.elements, c = source.matrixWorld.elements;
  const follows = adaptive && o.constructor === Mesh && !o.castShadow && !o.receiveShadow &&
    m.constructor === MeshBasicMaterial && m.side === BackSide && !m.fog &&
    w[12] === c[12] && w[13] === c[13] && w[14] === c[14];
  k.add(follows);
  if (!follows) k.matrix(o.matrixWorld);
  else {
    for (let j = 0; j < 12; j++) k.add(w[j]);
    k.add(w[15]);
  }
}

function surface(k, m, adaptive) {
  if (m.constructor !== MeshBasicMaterial && !(adaptive && m.constructor === MeshStandardMaterial)) return false;
  if (m.onBeforeRender !== Material.prototype.onBeforeRender || m.onBeforeCompile !== Material.prototype.onBeforeCompile ||
      m.clippingPlanes?.length || m.alphaHash || m.displacementMap || m.envMap || m.stencilWrite ||
      (m.blending !== NormalBlending && m.blending !== NoBlending) || listOf(m)?.length ||
      m.transparent || m.wireframe || m.alphaToCoverage ||
      hasDrawNodes(m)) return false;
  k.add(m.version);
  color(k, m.color); color(k, m.emissive);
  k.add(m.normalScale?.x); k.add(m.normalScale?.y);
  for (const key of fields) k.add(m[key]);
  for (const key of maps) if (!alphaSource(k, m[key])) return false;
  return true;
}

export function mirrorInputs(k, r, scene, g, view, mirrors, adaptive) {
  if (scene.backgroundNode || scene.environmentNode || scene.fogNode || scene.contextNode ||
      scene.background && !scene.background.isColor || r.getRenderObjectFunction() || r.clippingPlanes?.length ||
      !r.autoClearColor || !r.autoClearDepth || !r.sortObjects || r._opaqueSort || r._transparentSort) return false;
  k.add(r.getClearAlpha()); k.add(r.getClearDepth()); color(k, r.getClearColor(clear));
  k.add(r.contextNode); k.add(r.contextNode?.version);
  if (view.exclude) for (const o of view.exclude) if (!o?.isMesh || o.children.length) return false;
  k.add(r.opaque); k.add(r.transparent); k.add(r.toneMapping); k.add(r.toneMappingExposure);
  color(k, scene.background);
  const fog = scene.fog;
  k.add(fog); color(k, fog?.color); k.add(fog?.near); k.add(fog?.far); k.add(fog?.density);
  if (adaptive) {
    if (scene.environment && !alphaSource(k, scene.environment)) return false;
    k.add(scene.environment); k.add(scene.environmentIntensity);
    const rot = scene.environmentRotation;
    k.add(rot?.x); k.add(rot?.y); k.add(rot?.z);
  }
  for (let i = 0; i < g.workCount; i++) {
    if (!g.workLight[i]) return false;
    if (!adaptive) continue;
    const l = g.work[i];
    if (view.exclude?.has(l) || !l.intensity) continue;
    k.add(l); k.add(l.layers.mask); k.matrix(l.matrixWorld);
    if (l.target) k.matrix(l.target.matrixWorld);
    color(k, l.color); color(k, l.groundColor);
    k.add(l.intensity); k.add(l.castShadow); k.add(l.distance); k.add(l.decay);
    k.add(l.angle); k.add(l.penumbra); k.add(l.shadow?.needsUpdate);
  }
  // groupOrders is camera-specific scratch (potentially from a shadow
  // view). Include the actual hierarchy and each mesh's membership.
  for (let i = 0; i < g.groupCount * GRP; i++) k.add(g.groups[i]);
  for (let i = 0; i < g.n; i++) {
    const o = g.objects[i], m = o.material, geo = o.geometry;
    if (view.exclude?.has(o) || !o.visible || !m || m.visible === false) continue;
    if (o.constructor !== Mesh && o.constructor !== InstancedMesh || perObjectDraw(o) || staticFlag(o) === false ||
        o.morphTargetInfluences || o.morphTexture || !geo || geo.indirect || geo.isInstancedBufferGeometry ||
        geo.morphAttributes.position || Array.isArray(m)) return false;
    k.add(o); k.add(g.info[g.slots[i] * INFO + 2]); k.add(o.layers.mask); k.add(o.renderOrder); k.add(o.count); k.add(o.frustumCulled);
    k.add(o.receiveShadow); pose(k, o, m, view.source, adaptive);
    if (!geometryInputs(k, o, geo, adaptive) || !attribute(k, o.instanceColor)) return false;
    for (const key of attrs) if (!attribute(k, geo.attributes[key])) return false;
    k.add(m);
    // A second non-bouncing plane may be seen in this pass. It can only
    // participate in the bounded adaptive hold, never exact color reuse.
    if (adaptive && mirrors.has(m)) { k.add(m.version); continue; }
    if (!surface(k, m, adaptive)) return false;
  }
  return true;
}
