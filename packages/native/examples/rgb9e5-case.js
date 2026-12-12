// RGB9E5 贴图检查的共用场景（native 与浏览器页各 import 一份，同一份数据同一个画法）：
// 16×16 的 RGB9E5 HDR 贴图铺满 32×32 的渲染目标（放大 2 倍，线性过滤会插值），不做色调映射、不做色彩空间转换，读回线性浮点值。
import { encodeRgb9e5 } from '../../engine/render/rgb9e5.js';
export const TEX = 16, OUT = 32;

/** 数据：红沿 x 从 0 到 8、绿沿 y 平方到 4、蓝是小值 0.003–0.5（让不同指数、小数值都出现） */
export function texelData() {
  const d = new Uint32Array(TEX * TEX);
  for (let y = 0; y < TEX; y++) for (let x = 0; x < TEX; x++) {
    d[y * TEX + x] = encodeRgb9e5(x / (TEX - 1) * 8, (y / (TEX - 1)) ** 2 * 4, 0.003 + ((x * 7 + y * 3) % 16) / 16 * 0.5);
  }
  return d;
}

/** three 与 tsl 由调用方传入（native 与浏览器各自的那一份）；filter：THREE.NearestFilter 或 THREE.LinearFilter */
export function makeCase(THREE, tsl, filter, { mips = false, generateMipmaps = false } = {}) {
  const tex = new THREE.DataTexture(texelData(), TEX, TEX, THREE.RGBFormat, THREE.UnsignedInt5999Type);
  tex.minFilter = tex.magFilter = filter;
  tex.generateMipmaps = generateMipmaps;
  // mips：预先做好的第二级（8×8，取原图每 2×2 的左上角纹素），读第 1 级，证明逐级上传的 mip 能建、能采样
  if (mips) {
    const base = texelData(), half = new Uint32Array(TEX * TEX / 4);
    for (let y = 0; y < TEX / 2; y++) for (let x = 0; x < TEX / 2; x++) half[y * TEX / 2 + x] = base[y * 2 * TEX + x * 2];
    tex.mipmaps = [{ data: base, width: TEX, height: TEX }, { data: half, width: TEX / 2, height: TEX / 2 }];
  }
  tex.needsUpdate = true;
  const mat = new THREE.MeshBasicNodeMaterial();
  const sample = tsl.texture(tex, tsl.uv());
  mat.colorNode = mips ? sample.level(1) : sample;
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
  camera.position.z = 1;
  return { scene, camera, tex };
}
