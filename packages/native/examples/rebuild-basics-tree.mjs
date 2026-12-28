import assert from 'node:assert/strict';
import { diffuseColor, dot, normalView, positionLocal, positionViewDirection, uniform, vec3 } from 'three/tsl';

const width = 480, height = 270;
const leafColor = 0x719544, grassColor = 0x729055;
const tint = 0xc7ff79, strength = 1.1, power = 2;
const crownWind = 0.17, grassWind = 0.48;

// Project-owned alternative. The directional light's color already carries its shadow.
function projectMaterials(T, phase) {
  class LeafMaterial extends T.MeshLambertNodeMaterial {
    setupLightingModel(builder) {
      const model = super.setupLightingModel(builder);
      const direct = model.direct;
      model.direct = function (data, b) {
        direct.call(this, data, b);
        if (!data.lightNode?.light?.isDirectionalLight) return;
        const l = data.lightDirection;
        const back = dot(positionViewDirection, l.negate()).clamp(0, 1).pow(power);
        const thin = dot(normalView, l).clamp(0, 1).mul(-0.5).add(1);
        data.reflectedLight.directDiffuse.addAssign(
          diffuseColor.rgb.mul(vec3(...new T.Color(tint).toArray())).mul(data.lightColor)
            .mul(back.mul(thin).mul(strength / Math.PI)));
      };
      return model;
    }
  }
  function sway(material, amplitude) {
    const offset = phase.sin().mul(positionLocal.y.max(0)).mul(amplitude);
    material.positionNode = positionLocal.add(vec3(offset, 0, offset.mul(0.6)));
    material.castShadowPositionNode = material.positionNode;
    return material;
  }
  return [
    sway(new LeafMaterial({ color: leafColor, side: T.DoubleSide }), crownWind),
    sway(new T.MeshLambertNodeMaterial({ color: grassColor, side: T.DoubleSide }), grassWind),
  ];
}

export async function tree({ T, shot, report }) {
  const scene = new T.Scene();
  scene.background = new T.Color(0xb6c7d6);
  const camera = new T.PerspectiveCamera(43, width / height, 0.1, 80);
  camera.position.set(2.8, 3.8, 8.4);
  camera.lookAt(0, 2.1, 0.7);
  camera.updateMatrixWorld();
  const sun = new T.DirectionalLight(0xffedd0, 2.8);
  sun.position.set(-2, 7, -6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  Object.assign(sun.shadow.camera, { left: -7, right: 7, top: 7, bottom: -7, far: 25 });
  sun.shadow.normalBias = 0.018;
  sun.shadow.bias = -0.00015;
  scene.add(sun, new T.HemisphereLight(0xc5d8ed, 0x746e58, 0.48));
  const geometries = [], materials = [];
  const material = (color, opts) => {
    const mat = new T.MeshLambertMaterial({ color, ...opts });
    materials.push(mat);
    return mat;
  };
  function add(geometry, mat, castShadow = true) {
    geometries.push(geometry);
    const mesh = new T.Mesh(geometry, mat);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  }
  add(new T.PlaneGeometry(28, 28).rotateX(-Math.PI / 2), material(0x78805b), false);
  const bark = material(0x6d513c);
  const trunk = add(new T.CylinderGeometry(0.1, 0.22, 3.3, 8), bark);
  trunk.position.y = 1.65;
  for (const x of [-0.8, 0.72]) {
    const branch = add(new T.CylinderGeometry(0.045, 0.09, 1.5, 6), bark);
    branch.position.set(x * 0.49, 2.9, 0.07);
    branch.rotation.z = -x;
  }

  let seed = 20261224;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const geometryFrom = vertices => {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
    g.computeVertexNormals();
    return g;
  };
  const leaves = [], blades = [];
  for (let i = 0; i < 140; i++) {
    const a = random() * Math.PI * 2, b = random() * 2 - 1;
    const ring = Math.sqrt(1 - b * b), radius = 0.6 + 0.55 * random();
    const center = new T.Vector3(1.45 * ring * Math.cos(a), 3.2 + b * 1.23, ring * Math.sin(a));
    const right = new T.Vector3(Math.cos(a), 0, Math.sin(a)).multiplyScalar(0.28 * radius);
    const up = new T.Vector3(-0.11 * Math.sin(a), 0.32, 0.18 * Math.cos(a)).multiplyScalar(radius);
    const bottom = center.clone().sub(up), left = center.clone().sub(right);
    const top = center.clone().add(up), east = center.clone().add(right);
    const ridge = center.clone().add(new T.Vector3(0.045 * Math.sin(a), 0, -0.045 * Math.cos(a)));
    for (const p of [bottom, east, ridge, east, top, ridge, top, left, ridge, left, bottom, ridge])
      leaves.push(p.x, p.y, p.z);
  }
  for (let i = 0; i < 1200; i++) {
    const x = (random() - 0.5) * 10, z = (random() - 0.44) * 9;
    const a = random() * Math.PI * 2, size = 0.12 + random() * 0.24;
    const dx = Math.cos(a) * 0.025, dz = Math.sin(a) * 0.025;
    blades.push(x - dx, 0, z - dz, x + dx, 0, z + dz, x + dx * 3, size, z + dz * 3);
  }
  const plain = [
    material(leafColor, { side: T.DoubleSide }),
    material(grassColor, { side: T.DoubleSide }),
  ];
  const crown = add(geometryFrom(leaves), plain[0]);
  const grass = add(geometryFrom(blades), plain[1]);
  // Three's static bounds exclude the optional vertex animation.
  crown.frustumCulled = grass.frustumCulled = false;
  const patched = plain.map(mat => mat.clone());
  const phase = uniform(0);
  const custom = projectMaterials(T, phase);
  const use = ([leaf, blade]) => { crown.material = leaf; grass.material = blade; };

  function capture(label, { shadows = true, after, before, frames = 8 } = {}) {
    return shot('tree-' + label, {
      scene, camera, frames, before,
      after(e) {
        e.gfx.shadows.enabled = shadows;
        after?.(e);
      },
    });
  }
  function freeze(e, radians) {
    e.gfx.uniforms.uWindFreq.value = 0;
    e.gfx.uniforms.uWindPhase.value.set(radians, radians);
  }
  function projected(x, y, z) {
    const p = new T.Vector3(x, y, z).project(camera);
    return [(p.x + 1) * width / 2, (1 - p.y) * height / 2];
  }
  function region(center, rx, ry) {
    const [x, y] = center;
    return [Math.max(0, Math.round(x) - rx), Math.max(0, Math.round(y) - ry),
      Math.min(width, Math.round(x) + rx), Math.min(height, Math.round(y) + ry)];
  }
  const crownArea = region(projected(0, 3.2, 0), 39, 35);
  const soilArea = region(projected(0.92, 0, 2.75), 36, 19);
  function difference(a, b, [x0, y0, x1, y1]) {
    let sum = 0, changed = 0, raised = 0, lowered = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = 4 * (y * width + x);
      const r = a[i] - b[i], g = a[i + 1] - b[i + 1], bDelta = a[i + 2] - b[i + 2];
      sum += Math.abs(r) + Math.abs(g) + Math.abs(bDelta);
      changed += Number(Math.max(Math.abs(r), Math.abs(g), Math.abs(bDelta)) > 8);
      raised += Number(g > 8);
      lowered += Number(g < -8);
    }
    return { mae: sum / (3 * (y1 - y0) * (x1 - x0)), changed, raised, lowered };
  }
  function shiftedShadow(staticLit, staticShadow, movedLit, movedShadow, [x0, y0, x1, y1]) {
    let gained = 0, lost = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const green = 4 * (y * width + x) + 1;
      const previous = staticLit[green] - staticShadow[green] > 12;
      const current = movedLit[green] - movedShadow[green] > 12;
      gained += Number(!previous && current);
      lost += Number(previous && !current);
    }
    return { gained, lost };
  }
  try {
    const bare = await capture('plain');
    const enable = e => {
      e.gfx.applyEffects(patched[0], { clouds: false, wind: crownWind, lighting: {
        translucency: { color: tint, strength, power },
      } });
      e.gfx.applyEffects(patched[1], { clouds: false, wind: grassWind });
    };
    const at = radians => ({ before: enable, after: e => freeze(e, radians) });
    use(patched);
    const base = await capture('mechanism', at(0));
    const open = await capture('mechanism-unshadowed', { ...at(0), shadows: false });
    const nearby = await capture('mechanism-nearby', at(0.08));
    const windy = await capture('mechanism-swayed', at(Math.PI / 2));
    const windyOpen = await capture('mechanism-swayed-unshadowed', { ...at(Math.PI / 2), shadows: false });
    const repeat = await capture('mechanism-swayed-repeat', { ...at(Math.PI / 2), frames: 16 });
    use(custom);
    const own = await capture('owned');
    phase.value = Math.PI / 2;
    const ownWind = await capture('owned-swayed');
    use(plain);
    const restored = await capture('restored');

    const metrics = {
      dimensions: [width, height],
      regions: { crown: crownArea, projectedGroundShadow: soilArea },
      translucency: difference(base, bare, crownArea),
      canopyOcclusion: difference(open, base, crownArea),
      contactShadows: difference(open, base, soilArea),
      nearPose: difference(nearby, base, crownArea),
      crownMotion: difference(windy, base, crownArea),
      grassMotion: difference(windyOpen, open, soilArea),
      shadowMovement: shiftedShadow(open, base, windyOpen, windy, soilArea),
      fixedPoseRepeat: difference(repeat, windy, crownArea),
      projectTranslucency: difference(own, bare, crownArea),
      projectMotion: difference(ownWind, own, crownArea),
      materialRestored: difference(restored, bare, crownArea),
      inputs: { leafCards: 140, grassBlades: 1200, shadowMap: 1024 },
      paths: {
        plain: ['MeshLambertMaterial', 'mesh castShadow/receiveShadow', 'directional shadow camera'],
        mechanism: ['clone per adopted material', 'gfx.applyEffects with wind and translucency',
          'engine advances wind phase and displaces caster', 'swap original material back and dispose copies'],
        projectOwned: ['custom Three TSL Lambert direct-light hook', 'project-controlled phase uniform',
          'bind identical vertex and shadow position nodes', 'swap original material back and dispose copies'],
      },
      limits: 'Scripted fixed phases compare nearby poses and repeated settled output. No frame pacing, indirect canopy transport or forest LOD is measured.',
    };
    report('tree', metrics);
    assert.ok(metrics.translucency.raised > 30, 'leaf transmission adds light within the fixed crown');
    assert.ok(metrics.canopyOcclusion.raised > 30, 'removing shadow lights occluded canopy surfaces');
    assert.ok(metrics.contactShadows.raised > 30, 'removing shadow lights ground below the projected crown');
    assert.ok(metrics.crownMotion.changed > 60 && metrics.grassMotion.changed > 25, 'wind moves both crown and grass coverage');
    assert.ok(metrics.shadowMovement.gained > 10 && metrics.shadowMovement.lost > 10, 'wind shifts the projected shadow mask');
    assert.ok(metrics.nearPose.mae < metrics.crownMotion.mae, 'nearby wind phase makes a smaller image change');
    assert.ok(metrics.fixedPoseRepeat.mae < 2, 'identical wind pose settles to the same picture');
    assert.ok(metrics.projectTranslucency.raised > 30 && metrics.projectMotion.changed > 60, 'project material controls light and motion');
    assert.ok(metrics.materialRestored.mae < 2, 'restoring plain materials restores the crown');
  } finally {
    for (const g of geometries) g.dispose();
    for (const m of [...materials, ...patched, ...custom]) m.dispose();
    sun.dispose();
  }
}
