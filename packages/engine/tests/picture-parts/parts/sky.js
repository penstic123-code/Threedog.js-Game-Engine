// Written as if from a shader library: a class, a TSL node material (WebGPURenderer runs no GLSL), an update method, one tracked hook. Holds the sky and the main light, and owns the sun's strength:
// others dim it through the shared value 'sun.level', never by writing the light.
import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { uniform, mix, clamp, normalize, positionLocal } from 'three/tsl';

export class GradientSky {
  name = 'gradientSky';
  type = 'picture';
  provides = ['sky', 'sun'];

  install(e, ctx) {
    this.e = e;
    this.dome = new THREE.Mesh(new THREE.SphereGeometry(400, 16, 12), (() => {
      const uTop = uniform(new THREE.Color()), uBottom = uniform(new THREE.Color());
      const m = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false });
      m.colorNode = mix(uBottom, uTop, clamp(normalize(positionLocal).y.mul(0.5).add(0.5), 0, 1));
      m.uniforms = { uTop, uBottom };   // the guard reads the top color here
      return m;
    })());
    this.dome.name = 'skyDome';
    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.sun.name = 'sun';
    e.scene.add(this.dome, this.sun);
    this.level = e.mod.has('sun.level') ? e.mod.get('sun.level') : e.mod.define('sun.level', { base: 1, min: 0, save: false }).point;
    ctx.track(e.onRender(() => this.update()));
    ctx.track({ remove: () => this.teardown() });
    return this;
  }

  update() {
    const day = this.e.gfx.uniforms.uDaylight.value;
    this.sun.intensity = 2.5 * day * this.level.value();
    this.dome.material.uniforms.uTop.value.setRGB(0.1 + 0.3 * day, 0.15 + 0.4 * day, 0.3 + 0.6 * day);
  }

  teardown() {
    this.e.scene.remove(this.dome, this.sun);
    this.dome.geometry.dispose();
    this.dome.material.dispose();
    this.sun.dispose();
  }
}
