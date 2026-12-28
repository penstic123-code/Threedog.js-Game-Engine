// Procedural tree generator wrapping @dgreenheck/ez-tree for 100% WebGPURenderer (WebGPU + WebGL2) and headless Node compatibility.
// Replaces ez-tree's GLSL onBeforeCompile MeshPhongMaterial with clean WebGPU-safe MeshStandardMaterial,
// adds vertex colors + windWeight attributes across all meshes, grounds bases at y = 0, and supports procedural zero-fetch mode.
import * as THREE from 'three/webgpu';
import {
  applyFloraAO,
  clamp,
  createRng,
  groundFloraObject,
  normalizeSeed,
  resolveColor,
  tagFlora,
} from './common.js';

/**
 * Load @dgreenheck/ez-tree safely in both browsers and headless Node.
 * In Node without a DOM, ez-tree's top-level textures.js calls TextureLoader.load -> document.createElementNS.
 * A minimal stub is installed only for the duration of module evaluation and removed immediately in finally.
 */
async function loadEzTreeModule() {
  const hasDoc = typeof globalThis.document !== 'undefined';
  if (!hasDoc) {
    globalThis.document = {
      createElementNS: () => ({
        addEventListener() {},
        removeEventListener() {},
        set src(_v) {},
      }),
    };
  }
  try {
    return await import('@dgreenheck/ez-tree');
  } finally {
    if (!hasDoc) {
      delete globalThis.document;
    }
  }
}

const EZ_TREE = await loadEzTreeModule();
const { Tree: EzTree, TreePreset } = EZ_TREE;

const PRESET_NAMES = Object.freeze(Object.keys(TreePreset).sort());
const PRESET_LOOKUP = new Map();
for (const name of PRESET_NAMES) {
  PRESET_LOOKUP.set(name.toLowerCase(), name);
  PRESET_LOOKUP.set(name.toLowerCase().replace(/[\s_-]+/g, ''), name);
}

const DEFAULT_BARK_COLORS = {
  birch: 0xd6cfc2,
  oak: 0x6b4e38,
  pine: 0x644332,
  willow: 0x665c4c,
};

const DEFAULT_LEAF_COLORS = {
  ash: 0x5c8f3c,
  aspen: 0x7aa83e,
  oak: 0x4b7e34,
  pine: 0x2f5e35,
};

/**
 * List all available tree preset names sorted alphabetically.
 * @returns {string[]}
 */
export function listTreePresets() {
  return [...PRESET_NAMES];
}

function resolvePresetName(input) {
  if (!input) return 'Oak Medium';
  if (typeof input !== 'string') {
    throw new Error(`createTree: preset must be a string; got ${typeof input}`);
  }
  const key = input.trim().toLowerCase();
  const found = PRESET_LOOKUP.get(key) ?? PRESET_LOOKUP.get(key.replace(/[\s_-]+/g, ''));
  if (!found) {
    throw new Error(`createTree: unknown tree preset "${input}". Available presets: ${PRESET_NAMES.join(', ')}`);
  }
  return found;
}

function deepMergeOptions(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object') {
      deepMergeOptions(target[k], v);
    } else if (v !== undefined) {
      target[k] = v;
    }
  }
}

/**
 * Generate a lightweight 64x64 pure-JS RGBA DataTexture leaf cluster cutout mask.
 * Works identically in Node headless, WebGPU, and WebGL2 with zero network fetches and zero DOM dependencies.
 */
function createProceduralLeafAlphaTexture(leafType = 'oak', seed = 1) {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  const rng = createRng(normalizeSeed(seed, 1) ^ 0x51a3f2);

  // Cluster of leaf ellipses shaped by leaf species
  const leaflets = [];
  if (leafType === 'pine') {
    // Radiating needle fans
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2 + (rng() - 0.5) * 0.25;
      const dist = 0.14 + rng() * 0.24;
      leaflets.push({
        cx: 0.5 + Math.cos(a) * dist,
        cy: 0.5 + Math.sin(a) * dist,
        rx: 0.24 + rng() * 0.08,
        ry: 0.055 + rng() * 0.02,
        cos: Math.cos(a),
        sin: Math.sin(a),
      });
    }
  } else {
    // Broadleaf cluster (oak / ash / aspen)
    const count = leafType === 'ash' ? 9 : 7;
    const aspect = leafType === 'aspen' ? 0.82 : 0.64;
    for (let i = 0; i < count; i++) {
      const ring = i === 0 ? 0 : 0.17 + rng() * 0.16;
      const a = (i / Math.max(count - 1, 1)) * Math.PI * 2 + (rng() - 0.5) * 0.45;
      const rx = (i === 0 ? 0.24 : 0.17 + rng() * 0.07);
      const ry = rx * aspect;
      leaflets.push({
        cx: 0.5 + Math.cos(a) * ring,
        cy: 0.5 + Math.sin(a) * ring,
        rx,
        ry,
        cos: Math.cos(a),
        sin: Math.sin(a),
      });
    }
  }

  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      let minDist = Infinity;
      let shade = 0.88;
      for (let i = 0; i < leaflets.length; i++) {
        const lf = leaflets[i];
        const dx = u - lf.cx;
        const dy = v - lf.cy;
        const lx = (dx * lf.cos + dy * lf.sin) / lf.rx;
        const ly = (-dx * lf.sin + dy * lf.cos) / lf.ry;
        const d = lx * lx + ly * ly;
        if (d < minDist) {
          minDist = d;
          // Subtle midrib/edge brightness modulation baked into white RGB
          shade = clamp(0.84 + (1 - Math.min(d, 1)) * 0.16 + ((i % 3) - 1) * 0.03, 0.72, 1.0);
        }
      }
      const alpha = minDist <= 1.0 ? 255 : minDist < 1.18 ? Math.round((1 - (minDist - 1.0) / 0.18) * 255) : 0;
      const lum = Math.round(shade * 255);
      const idx = (y * size + x) * 4;
      data[idx] = lum;
      data[idx + 1] = lum;
      data[idx + 2] = lum;
      data[idx + 3] = alpha;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Rebuild a BufferGeometry with scaled vertices, ensured normals/UVs, vertex colors, and windWeight.
 */
function buildFloraGeometry(srcGeo, scale, { kind, rng, maxHeight, procedural }) {
  const geo = new THREE.BufferGeometry();
  const srcPos = srcGeo.attributes.position;
  const count = srcPos.count;

  const pos = new Float32Array(count * 3);
  const uv = new Float32Array(count * 2);
  const col = new Float32Array(count * 3);
  const wind = new Float32Array(count);

  const srcUv = srcGeo.attributes.uv;
  const invH = maxHeight > 1e-5 ? 1 / maxHeight : 1;

  for (let i = 0; i < count; i++) {
    const x = srcPos.getX(i) * scale;
    const y = srcPos.getY(i) * scale;
    const z = srcPos.getZ(i) * scale;
    const i3 = i * 3;
    const i2 = i * 2;
    pos[i3] = x;
    pos[i3 + 1] = y;
    pos[i3 + 2] = z;

    const u = srcUv ? srcUv.getX(i) : 0;
    const v = srcUv ? srcUv.getY(i) : 0;
    uv[i2] = u;
    uv[i2 + 1] = v;

    const hNorm = clamp(y * invH, 0, 1);

    // Albedo belongs to the material. Keep the vertex channel achromatic for
    // local variation and optional AO so recoloring never multiplies two palettes.
    let value = 1;
    if (kind === 'leaves') {
      wind[i] = clamp(0.22 + 0.78 * (0.45 + 0.55 * hNorm) * (0.35 + 0.65 * clamp(v, 0, 1)), 0, 1);
      if (procedural) value = 0.9 + 0.1 * rng();
    } else if (kind === 'branches') {
      wind[i] = clamp(Math.pow(hNorm, 1.8) * 0.35, 0, 0.35);
      if (procedural) value = 0.94 + 0.06 * rng();
    }
    col[i3] = col[i3 + 1] = col[i3 + 2] = value;
  }

  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (srcGeo.attributes.normal && srcGeo.attributes.normal.count === count) {
    const srcNor = srcGeo.attributes.normal;
    const nor = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      nor[i3] = srcNor.getX(i);
      nor[i3 + 1] = srcNor.getY(i);
      nor[i3 + 2] = srcNor.getZ(i);
    }
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));

  if (srcGeo.index) {
    const idxArr = srcGeo.index.array;
    const copyIdx = idxArr instanceof Uint32Array ? new Uint32Array(idxArr) : new Uint16Array(idxArr);
    geo.setIndex(new THREE.BufferAttribute(copyIdx, 1));
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function tagSharedTexture(tex) {
  if (tex && typeof tex === 'object') {
    tex.userData = { ...(tex.userData ?? {}), floraShared: true };
  }
  return tex ?? null;
}

/**
 * Create a deterministic, grounded, WebGPURenderer-compatible procedural tree powered by @dgreenheck/ez-tree.
 *
 * @param {string | {
 *   preset?: string,
 *   seed?: number,
 *   scale?: number,
 *   detail?: 'low' | 'medium' | 'high',
 *   leafRaytrace?: boolean | 'opaque' | 'alpha',
 *   barkColor?: THREE.ColorRepresentation,
 *   leafColor?: THREE.ColorRepresentation,
 *   procedural?: boolean,
 *   ao?: boolean | { samples?: number, radius?: number, strength?: number, bias?: number, seed?: number },
 *   castShadow?: boolean,
 *   receiveShadow?: boolean,
 *   overrides?: Record<string, any>
 * }} [presetOrOpts]
 * @returns {THREE.Group}
 */
export function createTree(presetOrOpts = 'Oak Medium') {
  const opts = typeof presetOrOpts === 'string'
    ? { preset: presetOrOpts }
    : (presetOrOpts && typeof presetOrOpts === 'object' ? presetOrOpts : {});

  const resolvedPreset = resolvePresetName(opts.preset);
  const scale = opts.scale !== undefined ? opts.scale : 0.1;
  if (!(typeof scale === 'number' && Number.isFinite(scale) && scale > 0)) {
    throw new Error(`createTree: scale must be a finite positive number; got ${scale}`);
  }
  const detail = opts.detail ?? 'medium';
  if (detail !== 'low' && detail !== 'medium' && detail !== 'high') {
    throw new Error(`createTree: detail must be 'low' | 'medium' | 'high'; got ${JSON.stringify(detail)}`);
  }

  const hasBrowserDom = typeof globalThis.document !== 'undefined';
  const isProcedural = opts.procedural !== undefined ? Boolean(opts.procedural) : !hasBrowserDom;
  const castShadow = opts.castShadow !== undefined ? Boolean(opts.castShadow) : true;
  const receiveShadow = opts.receiveShadow !== undefined ? Boolean(opts.receiveShadow) : true;

  // Build options from preset without running generate() twice
  const rawTree = new EzTree();
  const presetData = structuredClone(TreePreset[resolvedPreset]);
  rawTree.options.copy(presetData);
  if (detail !== 'high') {
    const segScale = detail === 'low' ? 0.55 : 0.75;
    const leafScale = detail === 'low' ? 0.5 : 0.72;
    const b = rawTree.options.branch;
    if (b?.sections) {
      for (const k of Object.keys(b.sections)) {
        if (typeof b.sections[k] === 'number') b.sections[k] = Math.max(3, Math.round(b.sections[k] * segScale));
      }
    }
    if (b?.segments) {
      for (const k of Object.keys(b.segments)) {
        if (typeof b.segments[k] === 'number') b.segments[k] = Math.max(3, Math.round(b.segments[k] * segScale));
      }
    }
    // Lower the triangle budget without also thinning out the canopy. Preserve
    // nominal card area per twig. Explicit counts and sizes remain project inputs.
    const leaves = rawTree.options.leaves;
    if (leaves?.count > 0 && opts.overrides?.leaves?.count === undefined) {
      const count = Math.max(1, Math.round(leaves.count * leafScale));
      if (leaves.size > 0) leaves.size *= Math.sqrt(leaves.count / count);
      leaves.count = count;
    }
  }
  if (opts.overrides && typeof opts.overrides === 'object') {
    deepMergeOptions(rawTree.options, opts.overrides);
  }
  const finalSeed = opts.seed !== undefined
    ? normalizeSeed(opts.seed, 1)
    : normalizeSeed(rawTree.options.seed, 1);
  rawTree.options.seed = finalSeed;

  // Avoid fetching or binding bark textures unnecessarily when procedural mode is requested
  if (isProcedural) {
    rawTree.options.bark.textured = false;
  }

  rawTree.generate();

  // Compute unscaled height for wind weight normalization
  const rawBox = new THREE.Box3().setFromObject(rawTree);
  const maxHeight = Math.max((rawBox.max.y - Math.min(rawBox.min.y, 0)) * scale, 1e-4);

  const barkType = rawTree.options.bark?.type ?? 'oak';
  const leafType = rawTree.options.leaves?.type ?? 'oak';
  const barkTint = resolveColor(
    opts.barkColor,
    isProcedural ? (DEFAULT_BARK_COLORS[barkType] ?? 0x6b4e38) : (rawTree.options.bark?.tint ?? 0xffffff),
  );
  const leafTint = resolveColor(
    opts.leafColor,
    isProcedural ? (DEFAULT_LEAF_COLORS[leafType] ?? 0x4b7e34) : (rawTree.options.leaves?.tint ?? 0xffffff),
  );

  const rng = createRng(finalSeed ^ 0x9e3779b9);
  const group = new THREE.Group();
  group.name = `tree:${resolvedPreset}`;
  const ownedTextures = [];
  const createdMeshes = [];

  // 1. Branches mesh -> WebGPU-safe MeshStandardMaterial (never MeshPhongMaterial / onBeforeCompile)
  if (rawTree.branchesMesh?.geometry?.attributes?.position?.count > 0) {
    const branchGeo = buildFloraGeometry(rawTree.branchesMesh.geometry, scale, {
      kind: 'branches',
      rng,
      maxHeight,
      procedural: isProcedural,
    });
    const rawBarkMat = rawTree.branchesMesh.material;
    const branchMat = new THREE.MeshStandardMaterial({
      name: 'tree-branches',
      color: barkTint,
      vertexColors: true,
      roughness: 0.92,
      metalness: 0.0,
      flatShading: Boolean(rawTree.options.bark?.flatShading),
    });
    if (!isProcedural && rawBarkMat) {
      if (rawBarkMat.map) branchMat.map = tagSharedTexture(rawBarkMat.map);
      if (rawBarkMat.normalMap) branchMat.normalMap = tagSharedTexture(rawBarkMat.normalMap);
      if (rawBarkMat.roughnessMap) branchMat.roughnessMap = tagSharedTexture(rawBarkMat.roughnessMap);
    }
    const branches = new THREE.Mesh(branchGeo, branchMat);
    branches.name = 'branches';
    branches.castShadow = castShadow;
    branches.receiveShadow = receiveShadow;
    group.add(branches);
    createdMeshes.push(branches);
  }

  // 2. Leaves mesh -> WebGPU-safe MeshStandardMaterial (strips ez-tree's GLSL onBeforeCompile completely)
  if (rawTree.leavesMesh?.geometry?.attributes?.position?.count > 0) {
    const leafGeo = buildFloraGeometry(rawTree.leavesMesh.geometry, scale, {
      kind: 'leaves',
      rng,
      maxHeight,
      procedural: isProcedural,
    });
    const rawLeafMat = rawTree.leavesMesh.material;
    let leafMap = null;
    if (isProcedural) {
      leafMap = createProceduralLeafAlphaTexture(leafType, finalSeed);
      ownedTextures.push(leafMap);
    } else if (rawLeafMat?.map) {
      leafMap = tagSharedTexture(rawLeafMat.map);
    }
    const leafMat = new THREE.MeshStandardMaterial({
      name: 'tree-leaves',
      color: leafTint,
      vertexColors: true,
      map: leafMap,
      side: THREE.DoubleSide,
      alphaTest: isProcedural ? 0.42 : (rawTree.options.leaves?.alphaTest ?? 0.5),
      roughness: 0.78,
      metalness: 0.0,
    });
    if (isProcedural && leafMap) {
      leafMat.userData.floraOwnedTextures = [leafMap];
    }
    const leaves = new THREE.Mesh(leafGeo, leafMat);
    leaves.name = 'leaves';
    leaves.castShadow = castShadow;
    leaves.receiveShadow = receiveShadow;
    // Avoid slow DXR any-hit shaders on dense leaf cards by default (still renders full alpha cutout in raster).
    leaves.userData.raytrace = opts.leafRaytrace !== undefined ? opts.leafRaytrace : 'opaque';
    group.add(leaves);
    createdMeshes.push(leaves);
  }

  // 3. Optional trellis meshes (e.g., 'Trellis' preset)
  if (rawTree.trellisMesh) {
    const trellisColor = resolveColor(rawTree.options.trellis?.color, 0x8b4513);
    const trellisGeos = [];
    rawTree.trellisMesh.updateMatrixWorld(true);
    rawTree.trellisMesh.traverse(node => {
      if (!node.isMesh || !node.geometry?.attributes?.position?.count) return;
      const cloned = node.geometry.clone();
      cloned.applyMatrix4(node.matrixWorld);
      trellisGeos.push(cloned);
    });
    for (let i = 0; i < trellisGeos.length; i++) {
      const tGeo = buildFloraGeometry(trellisGeos[i], scale, {
        kind: 'trellis',
        rng,
        maxHeight,
        procedural: true,
      });
      trellisGeos[i].dispose();
      const tMat = new THREE.MeshStandardMaterial({
        name: 'tree-trellis',
        color: trellisColor,
        vertexColors: true,
        roughness: 0.88,
        metalness: 0.0,
      });
      const tMesh = new THREE.Mesh(tGeo, tMat);
      tMesh.name = `trellis-${i}`;
      tMesh.castShadow = castShadow;
      tMesh.receiveShadow = receiveShadow;
      group.add(tMesh);
      createdMeshes.push(tMesh);
    }
  }

  // Ground the entire tree group cleanly at y = 0 before optional vertex AO
  groundFloraObject(group);

  // Optional vertex AO (bakeVertexAO from threedog)
  if (opts.ao) {
    const allGeos = createdMeshes.map(m => m.geometry);
    for (const m of createdMeshes) {
      const others = allGeos.filter(g => g !== m.geometry);
      applyFloraAO(m.geometry, opts.ao, others, finalSeed, 12);
    }
  }

  // Clean up temporary ez-tree geometries and materials (keeping ez-tree's module-level singleton textures intact)
  rawTree.branchesMesh?.geometry?.dispose?.();
  rawTree.branchesMesh?.material?.dispose?.();
  rawTree.leavesMesh?.geometry?.dispose?.();
  rawTree.leavesMesh?.material?.dispose?.();
  if (rawTree.trellisMesh?.dispose) rawTree.trellisMesh.dispose();

  tagFlora(group, {
    kind: 'tree',
    materials: opts.materials,
    seed: finalSeed,
    extra: {
      floraPreset: resolvedPreset,
      floraProcedural: isProcedural,
      floraOwnedTextures: ownedTextures,
    },
  });

  return group;
}
