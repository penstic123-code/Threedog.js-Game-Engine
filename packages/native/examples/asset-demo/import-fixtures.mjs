// Small FBX / OBJ / basisu-glTF files for the asset1d tests, written here so no private model is needed.
//   makeFbx: ASCII FBX 7.4 (a box with UVs and a texture; unit and up axis chosen)  makeObj: OBJ + MTL + png  makeBasisGltf: a glb whose texture is a Basis (UASTC) KTX2
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { writePng } from '../../src/png.js';

const req = createRequire(import.meta.url);

/** Acceptance-test helpers shared by hot-test.mjs and import-test.mjs */
export const assert = (c, m) => { if (!c) throw new Error(`ASSERT FAILED: ${m}`); };
/** Vertices of every mesh under root */
export const vertexCount = root => { let n = 0; root.traverse(o => { if (o.isMesh) n += o.geometry.attributes.position.count; }); return n; };

/** A noise png (w x h) at `path` */
export function noisePng(path, seed = 1, w = 128, h = 128) {
  const px = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { const v = Math.imul(i ^ seed, 2654435761) >>> 24; px[i * 4] = v; px[i * 4 + 1] = (v * 3 + seed) & 255; px[i * 4 + 2] = 255 - v; px[i * 4 + 3] = 255; }
  writePng(path, px, w, h);
}

/** Box of size sx x sy x sz (in file units) centered on the origin: 24 vertices, 6 quads */
function box(sx, sy, sz) {
  const P = [], UV = [], Q = [];
  for (const [axis, sign] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, half = [sx / 2, sy / 2, sz / 2], base = P.length / 3;
    for (const [a, b] of sign > 0 ? [[-1, -1], [1, -1], [1, 1], [-1, 1]] : [[-1, -1], [-1, 1], [1, 1], [1, -1]]) { const p = [0, 0, 0]; p[axis] = sign * half[axis]; p[u] = a * half[u]; p[v] = b * half[v]; P.push(...p); UV.push((a + 1) / 2, (b + 1) / 2); }
    Q.push([base, base + 1, base + 2, base + 3]);
  }
  return { P, UV, Q };
}

/** ASCII FBX: unit = UnitScaleFactor (1 = cm), upAxis 1 = Y, 2 = Z; the texture file is written beside it */
export function makeFbx(file, { size = [40, 180, 30], unit = 1, upAxis = 1, texture = 'fbx-tex.png', seed = 1, embed = false } = {}) {
  const dir = resolve(file, '..'); mkdirSync(dir, { recursive: true });
  if (texture) noisePng(resolve(dir, texture), seed);
  const win = ['C:', 'artist', 'somewhere', texture].join(String.fromCharCode(92));   // the path of the artist's machine: only the file name is used, the file is looked up beside the .fbx
  const { P, UV, Q } = box(...size);
  const idx = Q.flatMap(q => q.map((v, i) => i === 3 ? -v - 1 : v));   // the last index of a polygon is stored as ~i
  const uvIdx = Q.flatMap(q => q);
  const txt = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXHeaderVersion: 1003
	FBXVersion: 7400
}
GlobalSettings:  {
	Version: 1000
	Properties70:  {
		P: "UpAxis", "int", "Integer", "",${upAxis}
		P: "UpAxisSign", "int", "Integer", "",1
		P: "FrontAxis", "int", "Integer", "",${upAxis === 1 ? 2 : 1}
		P: "FrontAxisSign", "int", "Integer", "",1
		P: "CoordAxis", "int", "Integer", "",0
		P: "CoordAxisSign", "int", "Integer", "",1
		P: "UnitScaleFactor", "double", "Number", "",${unit}
	}
}
Objects:  {
	Geometry: 1001, "Geometry::Box", "Mesh" {
		Vertices: *${P.length} {
			a: ${P.join(',')}
		}
		PolygonVertexIndex: *${idx.length} {
			a: ${idx.join(',')}
		}
		GeometryVersion: 124
		LayerElementUV: 0 {
			Version: 101
			Name: "UVMap"
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "IndexToDirect"
			UV: *${UV.length} {
				a: ${UV.join(',')}
			}
			UVIndex: *${uvIdx.length} {
				a: ${uvIdx.join(',')}
			}
		}
		Layer: 0 {
			Version: 100
			LayerElement:  {
				Type: "LayerElementUV"
				TypedIndex: 0
			}
		}
	}
	Model: 2001, "Model::Box", "Mesh" {
		Version: 232
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,0,0
		}
	}
	Material: 3001, "Material::BoxMat", "" {
		Version: 102
		ShadingModel: "phong"
		Properties70:  {
			P: "DiffuseColor", "Color", "", "A",0.8,0.8,0.8
		}
	}
${texture ? `	Texture: 4001, "Texture::Tex", "" {
		Type: "TextureVideoClip"
		Version: 202
		TextureName: "Texture::Tex"
		FileName: "${win}"
		RelativeFilename: "${texture}"
	}
	Video: 5001, "Video::Tex", "Clip" {
		Type: "Clip"
		Filename: "${win}"
		RelativeFilename: "${texture}"${embed ? `
		Content: "${readFileSync(resolve(dir, texture)).toString('base64')}"` : ''}
	}
` : ''}}
Connections:  {
	C: "OO",2001,0
	C: "OO",1001,2001
	C: "OO",3001,2001
${texture ? '	C: "OP",4001,3001, "DiffuseColor"\n	C: "OO",5001,4001\n' : ''}}
`;
  writeFileSync(file, txt);
}

/** OBJ (+ MTL + png): a box in meters, Y up */
export function makeObj(file, { size = [0.4, 1.8, 0.3], texture = 'obj-tex.png', seed = 2 } = {}) {
  const dir = resolve(file, '..'); mkdirSync(dir, { recursive: true });
  const { P, UV, Q } = box(...size);
  let s = texture ? `mtllib box.mtl\n` : '';
  for (let i = 0; i < P.length; i += 3) s += `v ${P[i]} ${P[i + 1]} ${P[i + 2]}\n`;
  for (let i = 0; i < UV.length; i += 2) s += `vt ${UV[i]} ${UV[i + 1]}\n`;
  s += 'o box\n' + (texture ? 'usemtl boxmat\n' : '');
  for (const q of Q) s += 'f ' + q.map(v => `${v + 1}/${v + 1}`).join(' ') + '\n';
  writeFileSync(file, s);
  if (texture) { noisePng(resolve(dir, texture), seed); writeFileSync(resolve(dir, 'box.mtl'), `newmtl boxmat\nKd 0.8 0.8 0.8\nmap_Kd ${texture}\n`); }
}

/** A glb whose only texture is a Basis UASTC KTX2 (KHR_texture_basisu), made with the ktx2-encoder wasm that ships with glTF Transform */
export async function makeBasisGltf(file, { seed = 3, size = 128 } = {}) {
  const dir = resolve(file, '..'); mkdirSync(dir, { recursive: true });
  const png = resolve(dir, 'basis-src.png'); noisePng(png, seed, size, size);
  const { encodeToKTX2 } = await import('ktx2-encoder');
  const ktx2 = await encodeToKTX2(new Uint8Array(readFileSync(png)), { isUASTC: true, generateMipmap: true, isNormalMap: false, isSetKTX2SRGBTransferFunc: true, qualityLevel: 128, imageDecoder: async b => { const { data, info } = await req('sharp')(Buffer.from(b)).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); return { width: info.width, height: info.height, data: new Uint8Array(data) }; } });
  const core = req('@gltf-transform/core'), gx = req('@gltf-transform/extensions');
  const doc = new core.Document(), buf = doc.createBuffer(), { P, UV, Q } = box(1, 1, 1);
  const acc = (type, arr) => doc.createAccessor().setType(type).setArray(arr).setBuffer(buf);
  const I = Q.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]);
  const prim = doc.createPrimitive().setAttribute('POSITION', acc('VEC3', new Float32Array(P))).setAttribute('TEXCOORD_0', acc('VEC2', new Float32Array(UV))).setIndices(acc('SCALAR', new Uint16Array(I)));
  const tex = doc.createTexture('basis').setImage(new Uint8Array(ktx2)).setMimeType('image/ktx2');
  prim.setMaterial(doc.createMaterial('m').setBaseColorTexture(tex));
  doc.createExtension(gx.KHRTextureBasisu).setRequired(true);
  doc.createScene().addChild(doc.createNode('box').setMesh(doc.createMesh('box').addPrimitive(prim)));
  await new core.NodeIO().registerExtensions(gx.ALL_EXTENSIONS).write(file, doc);
}
