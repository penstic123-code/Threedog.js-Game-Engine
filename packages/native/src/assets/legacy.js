// FBX / OBJ input (asset1d): three's FBXLoader / OBJLoader read the file, GLTFExporter turns it into a glb, and that glb goes through the one bake path (bake.mjs bakeAsset).
// No second pipeline: this file only produces the glb (`fileToGlb`, used by the bake) or the raw THREE object (`loadLegacy`, the raw stage engine.assets shows before the bake is done).
// Both need what a browser has and Node lacks (decoded images for textures, a canvas and FileReader for the exporter), so those are small stand-ins here, the texture one goes through a LoadingManager handler, the exporter ones are installed only while one runs.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolveObjectURL } from 'node:buffer';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { Group, Loader, LoadingManager, MeshStandardMaterial, Texture } from 'three';
import { decodeImage } from '../../../tools/lib/image.mjs';
import { codedError } from '../../../engine/core/base/errorHints.js';

export const isLegacy = file => /\.(fbx|obj)$/i.test(file);

/** Bytes of a texture reference: a blob: URL (embedded in the FBX), a data: URL, or a file next to the model */
async function textureBytes(url, base, onDependency) {
  if (url.startsWith('blob:')) { const b = resolveObjectURL(url); if (!b) throw new Error('embedded texture is gone'); return new Uint8Array(await b.arrayBuffer()); }
  if (url.startsWith('data:')) return new Uint8Array(Buffer.from(url.slice(url.indexOf(',') + 1), url.includes(';base64') ? 'base64' : 'utf8'));
  const f = decodeURIComponent(url).replace(/\\/g, '/'), p = isAbsolute(f) ? f : resolve(base, f);
  onDependency?.(p);
  if (!existsSync(p)) throw new Error(`file not found: ${p}`);
  return new Uint8Array(await readFile(p));
}

/**
 * 给 FBXLoader / MTLLoader 一个自己的 LoadingManager：贴图扩展名的 handler 换成按 `decodeImage`（引擎的 PNG / sharp 解码器）读文件的加载器，不再读 <img>。
 * 两个 loader 都先问 `manager.getHandler()`，所以不用改 TextureLoader.prototype（改全局原型在并发导入时会互相覆盖、出错时留下补丁）。
 * 它们在图片到达前就返回，所以每次读取都被收集，`fn` 之后统一等完；读不了的贴图记在 `failed`（调用方从材质里摘掉）。
 */
async function withNodeTextures(base, fn, onDependency) {
  const pending = [], failed = new Map();
  class NodeTextureLoader extends Loader {
    load(url, onLoad, _p, onError) {
      const tex = new Texture(), full = /^(blob:|data:)/.test(url) || isAbsolute(url) ? url : (this.path ?? '') + url;
      pending.push(textureBytes(full, base, onDependency).then(b => decodeImage(b)).then(img => {
        tex.image = { data: img.data, width: img.width, height: img.height };   // picture order, top row first; flipY stays true as for an <img> texture (the exporter undoes it)
        tex.needsUpdate = true; onLoad?.(tex);
      }).catch(e => { failed.set(tex, `${basename(url)}: ${e.message}`); onError?.(e); }));
      return tex;
    }
  }
  const manager = new LoadingManager();
  manager.addHandler(/\.(png|jpe?g|webp|tga|bmp|gif)$/i, new NodeTextureLoader(manager));
  const out = await fn(manager);
  await Promise.all(pending);
  return { out, failed };
}

const bufferOf = async file => { const b = await readFile(file); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };

/**
 * Phong / Lambert (what FBXLoader and MTLLoader make) -> MeshStandardMaterial, metalness 0, roughness from the Phong shininess. glTF has only metal-rough, so the baked
 * model looks like this anyway; doing it here makes the raw stage and the baked one agree, and gives GLTFExporter a material it writes properly.
 * Specular maps and bump maps are dropped (see the shortcut on fileToGlb).
 */
function toStandard(m) {
  if (!(m.isMeshPhongMaterial || m.isMeshLambertMaterial)) return m;
  const std = new MeshStandardMaterial({
    name: m.name, color: m.color, map: m.map, normalMap: m.normalMap, emissive: m.emissive, emissiveMap: m.emissiveMap, emissiveIntensity: m.emissiveIntensity, aoMap: m.aoMap,
    opacity: m.opacity, transparent: m.transparent, alphaTest: m.alphaTest, side: m.side, vertexColors: m.vertexColors, flatShading: m.flatShading,
    metalness: 0, roughness: m.isMeshPhongMaterial ? Math.min(1, Math.sqrt(2 / (Math.max(m.shininess, 0) + 2))) : 1,
  });
  if (m.normalScale) std.normalScale.copy(m.normalScale);
  m.dispose();
  return std;
}

/**
 * Reads an .fbx or .obj into a THREE.Group in meters, +Y up, and says what it assumed.
 * FBX states its unit (UnitScaleFactor, centimeters per unit: 1 = cm) and up axis (FBXLoader already rotates Z-up to Y-up, the vertex data stay); OBJ states neither,
 * so meters and Y-up are assumed and said so.
 * @returns {Promise<{ object: Group, animations: any[], did: {code,what,why}[], problems: {code,msg}[] }>}
 */
export async function loadLegacy(file, onDependency) {
  file = resolve(file);
  const base = dirname(file) + '/', did = [], problems = [], fbx = /\.fbx$/i.test(file);
  const { out, failed } = await withNodeTextures(base, async manager => {
    if (fbx) {
      const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js');
      return new FBXLoader(manager).parse(await bufferOf(file), base);
    }
    const { OBJLoader } = await import('three/addons/loaders/OBJLoader.js');
    const text = await readFile(file, 'utf8'), loader = new OBJLoader(manager);
    const mtl = /^\s*mtllib\s+(.+?)\s*$/m.exec(text)?.[1];
    if (mtl) onDependency?.(resolve(base, mtl));
    if (mtl && existsSync(resolve(base, mtl))) {
      const { MTLLoader } = await import('three/addons/loaders/MTLLoader.js');
      const mats = new MTLLoader(manager).parse(await readFile(resolve(base, mtl), 'utf8'), base);
      mats.preload(); loader.setMaterials(mats);
    } else if (mtl) problems.push({ code: 'missing-mtl', msg: `${basename(file)} names material library '${mtl}' but it is not next to the file: default gray material` });
    return loader.parse(text);
  }, onDependency);
  for (const [tex, why] of failed) {
    out.traverse(o => { for (const m of Array.isArray(o.material) ? o.material : o.material ? [o.material] : []) for (const [k, v] of Object.entries(m)) if (v === tex) m[k] = null; });
    problems.push({ code: 'missing-texture', msg: `${why}: removed from its material` });
  }
  // OBJ / FBX may carry no normals; the native backend's lit path needs them (it crashes without), and the bake would generate them anyway
  // Loaders hand over triangle soup (no index): vertices equal in every attribute are welded, which cuts the vertex count (a box 36 -> 24) and the GPU memory with it;
  // a missing normal is made first (flat per face when nothing says otherwise).
  const { mergeVertices } = await import('three/addons/utils/BufferGeometryUtils.js');
  out.traverse(o => {
    if (!o.geometry) return;
    if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
    if (!o.geometry.index) o.geometry = mergeVertices(o.geometry);
  });
  out.traverse(o => { if (o.material) o.material = Array.isArray(o.material) ? o.material.map(toStandard) : toStandard(o.material); });
  const object = new Group(); object.name = basename(file).replace(/\.[^.]+$/, ''); object.add(out);
  const animations = out.animations ?? [];
  if (fbx) {
    const cm = out.userData.unitScaleFactor, zUp = Math.abs(out.rotation.x + Math.PI / 2) < 1e-6;
    if (cm == null) did.push({ code: 'import-unit', what: 'FBX does not state a unit: kept as meters', why: 'GlobalSettings has no UnitScaleFactor' });
    else if (cm === 100) did.push({ code: 'import-unit', what: 'FBX unit is meters (UnitScaleFactor 100): kept', why: 'glTF is meters' });
    else { object.scale.setScalar(cm / 100); did.push({ code: 'import-unit', what: `FBX unit ${cm} cm per unit (UnitScaleFactor ${cm}): scaled x${cm / 100} to meters`, why: 'glTF is meters; FBX UnitScaleFactor 1 means centimeters' }); }
    did.push({ code: 'import-orientation', what: zUp ? 'FBX is Z-up: rotated -90 degrees about X to Y-up (vertex data unchanged)' : 'FBX is Y-up: kept', why: 'glTF and three.js are +Y up' });
  } else {
    did.push({ code: 'import-unit', what: 'OBJ has no unit: assumed meters, kept', why: 'override with the manifest import.scale if it is not' });
    did.push({ code: 'import-orientation', what: 'OBJ has no up axis: assumed +Y up, kept', why: 'a Z-up OBJ shows up as orientation-suspect when it is much longer in Z than tall' });
  }
  return { object, animations, did, problems };
}

/** Stand-ins for the browser canvas, ImageData and FileReader that GLTFExporter reaches for; texture images are PNG-encoded by sharp */
async function withExporterShims(fn) {
  const sharp = createRequire(import.meta.url)('sharp'), saved = {};
  const shims = {
    ImageData: class { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } },
    FileReader: class {
      readAsArrayBuffer(blob) { blob.arrayBuffer().then(r => { this.result = r; this.onloadend?.(); }); }
      readAsDataURL(blob) { blob.arrayBuffer().then(r => { this.result = `data:${blob.type};base64,${Buffer.from(r).toString('base64')}`; this.onloadend?.(); }); }
    },
    OffscreenCanvas: class {
      constructor(w, h) {
        this.width = w; this.height = h; let flip = false, px = null;
        this.ctx = { translate() {}, scale: (x, y) => { flip = y < 0; }, putImageData: im => { px = im; } };
        this.convertToBlob = async () => {
          const { data, width, height } = px, row = width * 4, out = Buffer.alloc(data.length);
          for (let y = 0; y < height; y++) out.set(data.subarray((flip ? height - 1 - y : y) * row, (flip ? height - y : y + 1) * row), y * row);   // the exporter asked for a vertical flip: a real canvas flips drawImage, so it is done here
          return new Blob([await sharp(out, { raw: { width, height, channels: 4 } }).png().toBuffer()], { type: 'image/png' });
        };
      }
      getContext() { return this.ctx; }
    },
  };
  for (const k of Object.keys(shims)) { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); globalThis[k] = shims[k]; }
  try { return await fn(); }
  finally { for (const [k, d] of Object.entries(saved)) d ? Object.defineProperty(globalThis, k, d) : delete globalThis[k]; }
}

/**
 * .fbx / .obj -> glb bytes + what the import assumed (unit, orientation) + problems.

 */
// shortcut: Phong/Lambert become metalness 0 + a roughness guess (toStandard): specular color/maps and bump maps are lost, base color + normal + emissive + AO stay; upgrade when a source needs specular maps.
export async function fileToGlb(file, onDependency) {
  const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
  const r = await loadLegacy(file, onDependency);
  let glb;
  try {
    glb = await withExporterShims(() => new GLTFExporter().parseAsync(r.object, { binary: true, animations: r.animations, onlyVisible: false }));
  } catch (e) { throw codedError('asset-convert-failed', `${basename(file)}: GLTFExporter: ${e.message}`); }
  return { glb: Buffer.from(glb), did: r.did, problems: r.problems };
}
