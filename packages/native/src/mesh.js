import { Color, SRGBColorSpace, BufferAttribute, BufferGeometry, Mesh, MeshStandardNodeMaterial } from 'three/webgpu';
import { shadowDefaults } from '../../engine/core/assets/assetEntry.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { unknownOptionText } from '../../engine/core/base/validate.js';
import { isOptions } from '../../engine/core/base/util.js';
import { indexFormat, validIndex } from './indexBuffer.js';
import { trackModelMaterial } from '../../engine/render/terms.js';

function fail(why) {
  throw codedError('material-option', 'engine.gfx.mesh: ' + why, TypeError);
}

function checkIndices(count, length, at) {
  if (!length || length % 3) fail('supply three indices per triangle, got ' + length);
  for (let i = 0; i < length; i++) {
    const index = at(i);
    if (!Number.isInteger(index) || index < 0 || index >= count)
      fail('indices[' + i + '] = ' + index + ' must be an integer in 0..' + (count - 1));
  }
}

const fields = ['positions', 'indices', 'colors', 'hexColors', 'normals', 'uvs', 'attributes'];
function fromArrays(data) {
  if (data && typeof data === 'object' && !Array.isArray(data) && !ArrayBuffer.isView(data)) {
    for (const key of Object.keys(data)) {
      const message = unknownOptionText('engine.gfx.mesh', key, fields);
      if (message) throw codedError('unknown-option', message, TypeError);
    }
  }
  if (!data?.positions) fail('expected a triangle BufferGeometry or { positions, indices?, colors? or hexColors?, normals?, uvs? }');
  const { positions, indices, colors, hexColors, normals, uvs } = data;
  const count = positions.length / 3;
  if (!Number.isInteger(count) || count < 3) fail('positions must contain at least three xyz triples');
  const geometry = new BufferGeometry();
  function attribute(name, values, size) {
    if (!Array.isArray(values) && !(values instanceof Float32Array)) fail(name + ' expects a flat number[] or Float32Array');
    if (values.length !== count * size) fail(name + ' expects ' + size + ' components per vertex for ' + count + ' vertices');
    const array = values instanceof Float32Array ? values : new Float32Array(values);
    for (let i = 0; i < array.length; i++)
      if (!Number.isFinite(array[i]) || typeof values[i] !== 'number') fail(name + '[' + i + '] must be a finite float');
    geometry.setAttribute(name, new BufferAttribute(array, size));
  }
  attribute('position', positions, 3);
  if (normals !== undefined) attribute('normal', normals, 3);
  if (hexColors !== undefined) {
    if (colors !== undefined) fail('choose hexColors (sRGB) or colors (linear RGB or RGBA), not both');
    if ((!Array.isArray(hexColors) && !(hexColors instanceof Uint32Array)) || hexColors.length !== count)
      fail('hexColors expects one sRGB 0xRRGGBB per vertex for ' + count + ' vertices');
    const rgb = new Float32Array(count * 3), color = new Color();
    for (let i = 0; i < count; i++) {
      const hex = hexColors[i];
      if (!Number.isInteger(hex) || hex < 0 || hex > 0xffffff) fail('hexColors[' + i + '] expects sRGB 0xRRGGBB');
      color.setHex(hex).toArray(rgb, i * 3);
    }
    geometry.setAttribute('color', new BufferAttribute(rgb, 3));
  } else if (colors instanceof Uint8Array || colors instanceof Uint8ClampedArray) {
    // Integer RGB(A) is authored sRGB. Alpha is coverage, never gamma corrected.
    const size = colors.length / count;
    if (size !== 3 && size !== 4) fail('byte colors require 3 or 4 channels per vertex');
    const linear = new Float32Array(colors.length), c = new Color();
    for (let i = 0; i < colors.length; i += size) {
      c.setRGB(colors[i] / 255, colors[i+1] / 255, colors[i+2] / 255, SRGBColorSpace).toArray(linear, i);
      if (size === 4) linear[i+3] = colors[i+3] / 255;
    }
    geometry.setAttribute('color', new BufferAttribute(linear, size));
  } else if (colors !== undefined) {
    if (colors?.length === count) fail('colors expects linear RGB or RGBA. For one sRGB 0xRRGGBB per vertex use hexColors');
    attribute('color', colors, colors?.length === count * 4 ? 4 : 3);
  }
  if (uvs !== undefined) attribute('uv', uvs, 2);
  if (data.attributes !== undefined) {
    if (!isOptions(data.attributes)) fail('attributes expects named Three BufferAttributes');
    for (const [name, attr] of Object.entries(data.attributes)) {
      if (!name || name in geometry.attributes || ['position','color','normal','uv','index'].includes(name))
        fail('reserved attribute ' + name + ' must use its own input field');
      if (!(attr?.isBufferAttribute || attr?.isInterleavedBufferAttribute) || attr.isInstancedBufferAttribute ||
          attr.data?.isInstancedInterleavedBuffer || attr.count !== count || !Number.isInteger(attr.itemSize) || attr.itemSize < 1)
        fail('attributes.' + name + ' must be a per-vertex Three BufferAttribute matching positions');
      geometry.setAttribute(name, attr);
    }
  }
  if (indices !== undefined) {
    if (!Array.isArray(indices) && !indexFormat(indices))
      fail('indices expects a flat number[], Uint8Array, Uint16Array or Uint32Array');
    // Validate before unsigned conversion can truncate fractional indices or wrap negative ones.
    checkIndices(count, indices.length, i => indices[i]);
    geometry.setIndex(Array.isArray(indices) ? indices : new BufferAttribute(indices, 1));
  }
  return geometry;
}

// Reuse the asset path's shadow and lighting policy. The mesh is unattached and no cache owns it.
export function makeMesh(engine, input, surface = {}) {
  const supplied = surface?.isMaterial === true;
  if (!supplied && !isOptions(surface)) fail('pass a Three material or standard node material parameters');
  const { effects, ...parameters } = supplied ? {} : surface;
  if (effects !== undefined && (!isOptions(effects) || 'engine' in effects))
    fail('surface.effects expects applyEffects options for this engine');
  const borrowed = input?.isBufferGeometry;
  const geometry = borrowed ? input : fromArrays(input);
  const { position, color, normal, uv } = geometry.attributes;
  if (position?.itemSize !== 3 || !Number.isInteger(position.count) || position.count < 3)
    fail('expected a triangle BufferGeometry with xyz positions');
  const count = position.count, index = geometry.index;
  if (!index && count % 3 !== 0) fail('supply a complete triangle list or triangle index');
  if (borrowed && index) {
    if (!validIndex(index)) fail('index must contain one value per entry in a plain, non-normalized Uint8Array, Uint16Array or Uint32Array');
    checkIndices(count, index.count, i => index.getX(i));
  }
  if (color && (![3, 4].includes(color.itemSize) || color.count !== count))
    fail('supply one linear RGB or RGBA color per position');
  if (normal && (normal.itemSize !== 3 || normal.count !== count))
    fail('supply one xyz normal per position or omit normal to generate it');
  if (uv && (uv.itemSize !== 2 || uv.count !== count)) fail('supply one uv pair per position');
  // A supplied material stays entirely caller-owned. No cloning, enrollment,
  // implicit edits to shared vertexColors or normal generation on borrowed data.
  if (supplied) {
    if (!borrowed && !normal && !surface.isMeshBasicMaterial) geometry.computeVertexNormals();
    return shadowDefaults(new Mesh(geometry, surface));
  }
  const material = new MeshStandardNodeMaterial();
  try {
    for (const key of Object.keys(parameters)) {
      if (!(key in material) || key.startsWith('_') || key in Object.prototype || typeof material[key] === 'function')
        fail('unknown surface property "' + key + '". Use standard node material parameters or effects');
    }
    material.setValues({ vertexColors: !!color, ...parameters });
    if (effects) engine.gfx.applyEffects(material, { clouds: false, ...effects });
    else trackModelMaterial(engine, material);
    if (!normal) geometry.computeVertexNormals();
    return shadowDefaults(new Mesh(geometry, material));
  } catch (error) {
    material.dispose();
    throw error;
  }
}
