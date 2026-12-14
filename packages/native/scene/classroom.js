import * as THREE from 'three/webgpu';
import { skyGround } from './skyGround.js';

export const SIZE = { width: 1600, height: 900 };

// A west-facing classroom. Dimensions in metres, with the board on the -Z wall.
export function build() {
  const scene = new THREE.Scene();
  scene.background = scene.environment = skyGround(0xb9dbff, 0xffecd2, 1.4);
  const camera = new THREE.PerspectiveCamera(59, 16 / 9, 0.05, 100);
  camera.position.set(2.65, 1.57, 4.35);
  camera.lookAt(-0.52, 1.28, -3.4);
  const sun = new THREE.DirectionalLight(0xffe4b5, 13);
  sun.position.set(-12, 5, -6);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left:-8, right:8, bottom:-8, top:8, near:1, far:30 });
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun, sun.target);
  const cube = new THREE.BoxGeometry();
  const materials = new Map();
  function box(x,y,z,w,h,d,color,geometry = cube) {
    if (!materials.has(color)) materials.set(color, new THREE.MeshStandardMaterial({color, roughness:0.62}));
    const mesh = new THREE.Mesh(geometry, materials.get(color));
    mesh.position.set(x,y,z);
    mesh.scale.set(w,h,d);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  }
  const cream = 0xeee8d7, trim = 0x547e78, steel = 0x394448, oak = 0xc78649;
  box(0,3.7,0,8.3,0.2,10,cream);
  box(4.1,1.8,0,0.2,3.6,10,cream);
  for (const z of [-5,5]) {
    box(0,1.8,z,8,3.6,0.2,cream);
    box(0,0.54,z*0.977,8,1.08,0.04,trim);
  }
  const planks = [0xaf774d,0xad7044,0xbd8150,0xb67c48,0xb4754c];
  for (let i=0;i<40;i++) for (let j=-1;j<5;j++) {
    box(-3.9+i*0.2,-0.052,-4+j*2+(i%2)*0.65,0.199,0.1,1.998,planks[(i*17+j*13+i*j+15)%5]);
  }
  box(0,-0.12,0,8,0.15,10,0x845535);
  box(-4,0.44,0,0.3,0.88,10,trim);
  box(-4,3.42,0,0.3,0.36,10,cream);
  box(-3.93,0.9,0,0.49,0.06,10,oak);
  for (let z=-5;z<=5;z++) box(-4,2,z,z%2 ? 0.26:0.06,2.5,z%2 ? 0.22:0.05,cream);
  box(-4,2.6,0,0.1,0.06,10,cream);
  box(0,1.86,-4.8,5.15,1.72,0.14,oak);
  box(0,1.86,-4.71,5,1.58,0.05,0x194844);
  box(0,1.04,-4.64,5.18,0.07,0.25,oak);
  for (let i=0;i<3;i++) box(-1+i*0.15,1.09,-4.58,0.1,0.025,0.025,cream);
  // A geometry lesson and a scale drawing on the noticeboard.
  const chalk = 0xe2e8cd;
  box(-1.3,1.56,-4.67,1.28,0.016,0.01,chalk);
  box(-1.94,1.92,-4.67,0.016,0.72,0.01,chalk);
  box(-1.3,1.92,-4.67,Math.hypot(1.28,0.72),0.016,0.01,chalk).rotation.z=-Math.atan2(0.72,1.28);
  box(-1.83,1.67,-4.67,0.22,0.014,0.01,chalk);
  box(-1.72,1.615,-4.67,0.014,0.11,0.01,chalk);
  const ring = new THREE.TorusGeometry(0.43,0.008,6,64);
  box(1.15,1.97,-4.67,1,1,1,chalk,ring);
  box(1.15,1.97,-4.67,1.4,0.012,0.01,chalk);
  box(1.15,1.97,-4.67,0.012,1.13,0.01,chalk);
  box(1.15,1.97,-4.67,0.86,0.014,0.01,chalk).rotation.z=0.74;
  box(3.92,1.87,-1.5,0.1,1.4,3.6,oak);
  box(3.85,1.87,-1.5,0.045,1.28,3.48,0x745044);
  for (let i=0;i<5;i++) {
    box(3.816,2+0.12*Math.sin(i),-2.8+i*0.65,0.02,0.67,0.47,[cream,0xb4d9e3,0xe4bd77][i%3]).rotation.x=Math.cos(i)*0.12;
  }
  const crown = new THREE.IcosahedronGeometry(1,1);
  for (let i=0;i<24;i++) {
    const z=i*1.65-18;
    box(-12+Math.sin(i),0.4+Math.cos(3*i),z,2,2.2,2.4,[0x658043,0x899f48,0x506b46][i%3],crown);
  }
  const clock = new THREE.CylinderGeometry(0.5,0.5,1,48);
  for (const [z,r,c] of [[-4.8,0.49,steel],[-4.74,0.43,cream]]) {
    box(0,3.15,z,r,0.08,r,c,clock).rotation.x=Math.PI/2;
  }
  box(0.05,3.19,-4.68,0.16,0.018,0.01,steel).rotation.z=0.7;
  box(-0.07,3.19,-4.68,0.19,0.015,0.01,steel).rotation.z=-0.5;
  for (const x of [-2,0,2]) for (const z of [-3,0,3]) {
    box(x,3.28,z,1.55,0.09,0.24,steel);
    box(x,3.22,z,1.52,0.04,0.21,cream);
    for (const dx of [-0.6,0.6]) box(x+dx,3.46,z,0.012,0.3,0.012,steel);
  }
  box(-0.7,0.45,-3.67,1.85,0.9,0.68,0x865036);
  box(-0.7,0.93,-3.67,2,0.07,0.76,oak);
  for (let i=0;i<5;i++) for (let j=0;j<5;j++) {
    const x = (j-2)*1.39, z = i*1.46-2.18;
    const wood = i%2 ? oak : 0xd49956;
    box(x,0.77,z,1,0.055,0.59,wood);
    box(x,0.63,z,0.94,0.2,0.46,0x96613c);
    box(x,0.45,z+0.51,0.45,0.05,0.43,oak);
    box(x,0.81,z+0.72,0.48,0.2,0.042,wood);
    for (const s of [-1,1]) {
      box(x+s*0.42,0.36,z,0.043,0.72,0.06,steel);
      box(x+s*0.42,0.03,z,0.05,0.06,0.52,steel);
      for (const b of [-1,1]) {
        const h=b===1?0.87:0.45;
        box(x+s*0.18,h/2,z+0.5+b*0.17,0.032,h,0.032,steel);
      }
    }
    if ((i+j)%3) {
      const cover = [0x426c8b,0xa1412b,0x384c42][(2*i+j)%3];
      for (const [y,c] of [[0.81,cream],[0.824,cover]]) {
        box(x+0.13,y,z,0.22,y===0.81?0.023:0.006,0.29,c).rotation.y=Math.sin(i*3+j)*0.34;
      }
    }
  }
  camera.updateMatrixWorld();
  return {scene, camera, managed:true};
}
