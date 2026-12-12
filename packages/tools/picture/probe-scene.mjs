// Page side of the picture check (probe.mjs says how these files run): the budget, a black frame, fog, key against fill, how much of the view is roofed, a camera inside a mesh.

/** Budget: real lights and shadow maps against engine.dev.budget, the same values and limits budget.report() reads, so a game's own lights count too */
export function probeBudget({ e, scene, out }) {
  if (e.dev.budget?.values) {
    const B = e.dev.budget, v = B.values(), over = [];
    for (const category of ['lights', 'shadowLights', 'shadowMaps', 'shadowMapSize']) {
      const limit = B.limitOf(category);
      if (limit != null && v[category] > limit) over.push({ category, value: v[category], limit, own: B.limits[category] != null });
    }
    if (over.length) {
      const cast = [];
      scene.traverse(o => { if (o.isLight && o.castShadow && o.visible && o.shadow) cast.push({ name: o.name || o.uuid.slice(0, 8), type: o.type, size: o.shadow.mapSize.x }); });
      out.budget = { preset: e.gfx.quality.preset, pool: e.has('lightPool'), triangles: v.triangles, over, casters: cast.sort((a, b) => b.size - a.size).slice(0, 3) };
    }
  }
}

export function darkShare({ raw }) { let n = 0; for (let i = 0; i < raw.length; i += 4) if (Math.max(raw[i], raw[i + 1], raw[i + 2]) <= 20) n++; return n / (raw.length / 4); }

/**
 * A black frame: which material, hidden alone, brings the picture back. Why: a game's ShaderMaterial that outputs NaN / Inf turned the whole frame black
 * through the post chain (bloom spreads it) with no error anywhere. Newest materials first (material.id grows), visibility only.
 */
export function probeBlack(c) {
  const { R, e, scene, base, mean, grab, out } = c;
  if (mean(base) < 0.02 && darkShare(c) >= 0.95) {
    const byMat = new Map();
    scene.traverse(o => { if (o.isMesh && o.visible) for (const m of [].concat(o.material)) if (m) (byMat.get(m) ?? byMat.set(m, []).get(m)).push(o); });
    // the shader compile state: a program that failed to link draws nothing and logs once, long before anyone looks at a black picture
    const broken = (R.info?.programs ?? []).filter(p => p.diagnostics && p.diagnostics.runnable === false).map(p => p.name || p.cacheKey?.slice(0, 40));
    const black = { post: !!e.gfx.post?.active, tried: 0, culprit: null, broken };
    // Cap: the 12 newest materials only (one render each); a scene with more names none and says how many it tried
    for (const [m, meshes] of [...byMat].sort((a, b) => b[0].id - a[0].id).slice(0, 12)) {
      black.tried++;
      meshes.forEach(o => { o.visible = false; });
      let L; try { L = grab(); } finally { meshes.forEach(o => { o.visible = true; }); }
      if (mean(L) >= 0.05 && darkShare(c) < 0.9) { black.culprit = { name: m.name || `${m.type} ${m.uuid.slice(0, 8)}`, type: m.type, meshes: meshes.length, luminance: mean(L) }; break; }
    }
    black.materials = byMat.size;
    out.black = black;
    grab();   // raw back to the shot's own frame for the probes below
  }
}

/**
 * The scene's fog as the probes move it: { color: a THREE.Color whose black and white show the fog's share, setting: words for the report, total: () => the way back after
 * making the fog total }, or null. scene.fog is a game's own; with the fog module the fog is its albedo and density (scene.fogNode is a shader, not data)
 */
export function fogLever(e, scene) {
  const f = scene.fog;
  if (f?.color) {
    return { color: f.color, setting: f.isFogExp2 ? `density ${f.density}` : `near ${f.near} far ${f.far}`,
      total() { const n = f.near, far = f.far, d = f.density; if (f.isFogExp2) f.density = 1e3; else { f.near = 0; f.far = 1e-3; } return () => { f.density = d; f.near = n; f.far = far; }; } };
  }
  const m = e.has('fog') ? e.gfx.fog : null;
  return m ? { color: m.albedo, setting: `fog module density ${m.density}`, total() { const d = m.density; m.density = 1e3; return () => { m.density = d; }; } } : null;
}

/**
 * Fog: how much of the picture the fog color makes up. Two renders with the fog color black and white (a uniform, no recompile): where they differ by
 * more than half of the most-fogged pixel's difference, the fog is most of that pixel. Why: a dark fog from 14 m swallowed most of a night street and
 * three rounds of color changes went nowhere; the other facts never named it.
 */
export function probeFog({ e, scene, grab, out }) {
  const lever = fogLever(e, scene);
  if (lever) {
    const fc = lever.color.clone();
    let Lb, Lw;
    try { lever.color.setRGB(0, 0, 0); Lb = grab(); lever.color.setRGB(1, 1, 1); Lw = grab(); } finally { lever.color.copy(fc); }
    let top = 0; for (let i = 0; i < Lb.length; i++) top = Math.max(top, Lw[i] - Lb[i]);
    let n = 0; if (top > 0.05) for (let i = 0; i < Lb.length; i++) if (Lw[i] - Lb[i] >= 0.5 * top) n++;
    out.fog = { share: n / Lb.length, color: '#' + fc.getHexString(), setting: lever.setting };
    grab();
  }
}

/**
 * Key against fill: the sun / key light off once, then the fill (hemisphere, ambient, environment) off once. Why: a flat daytime picture with "no sense
 * of light" had no hint at all; how much of the brightness comes from the direct light and how much from the fill is the fact behind it (the hint
 * 'light-balance'). Two renders, intensities only.
 */
export function probeKey({ scene, sun, hemi, base, mean, grab, out }) {
  if (sun && sun.visible && sun.intensity > 0) {
    const B = mean(base), kw = sun.intensity;
    sun.intensity = 0;
    let noKey; try { noKey = mean(grab()); } finally { sun.intensity = kw; }
    const fill = []; scene.traverse(o => { if (o.isLight && (o === hemi || o.isAmbientLight || o.isHemisphereLight)) fill.push([o, o.intensity]); });
    const envWas = scene.environmentIntensity;
    fill.forEach(([o]) => { o.intensity = 0; }); scene.environmentIntensity = 0;
    let noFill; try { noFill = mean(grab()); } finally { fill.forEach(([o, v]) => { o.intensity = v; }); scene.environmentIntensity = envWas; }
    out.key = { base: B, noKey, noFill };
  }
}

/**
 * Roofed share of the picture: a grid of screen points is ray-cast to the surface it shows, and from each surface point a ray goes straight up. Covered = something
 * (not glass, not a sky dome) lies within 40 m overhead, the same reach as the GI cover test (render/giCover.js H_GUARD). Why rays and not the GI cover maps: those
 * are drawn only while GI runs, and this probe is for the case where it does not. Also reads who lights the covered points: auto GI running (gi.autoLive), or the
 * share of them inside a GI volume's box. Hint 'sky-fill-indoors' reads it. Materials are set to DoubleSide for the up rays (a one-sided roof seen from below
 * is a back face the ray would pass) and put back right after; no render.
 */
export function probeRoof({ e, T, scene, cam, out }) {
  const meshes = [];
  scene.traverseVisible(o => {
    if (!o.isMesh || !o.geometry || o.isSkinnedMesh) return;
    const mats = [].concat(o.material);
    if (mats.some(m => !m || m.side === T.BackSide || m.transparent)) return;
    meshes.push([o, mats]);
  });
  const rc = new T.Raycaster(), n = new T.Vector3(), p = new T.Vector3(), up = new T.Vector3(0, 1, 0), gi = e.gfx?.gi;
  const boxes = (gi?.list ?? []).map(v => v.box).filter(b => b?.containsPoint);
  const objs = meshes.map(m => m[0]), sides = meshes.map(([, mats]) => mats.map(m => m.side));
  let seen = 0, covered = 0, inVolume = 0;
  try {
    meshes.forEach(([, mats]) => mats.forEach(m => { m.side = T.DoubleSide; }));
    for (let iy = 0; iy < 6; iy++) for (let ix = 0; ix < 10; ix++) {
      rc.setFromCamera({ x: (ix + 0.5) / 5 - 1, y: 1 - (iy + 0.5) / 3 }, cam);
      rc.far = Infinity;
      const h = rc.intersectObjects(objs, false)[0];
      if (!h?.face) continue;
      seen++;
      n.copy(h.face.normal).transformDirection(h.object.matrixWorld);
      if (n.dot(rc.ray.direction) > 0) n.negate();
      p.copy(h.point).addScaledVector(n, 0.02);
      rc.set(p, up); rc.far = 40;
      if (!rc.intersectObjects(objs, false).length) continue;
      covered++;
      if (boxes.some(b => b.containsPoint(p))) inVolume++;
    }
  } finally { meshes.forEach(([, mats], i) => mats.forEach((m, j) => { m.side = sides[i][j]; })); }
  if (seen) out.roof = { covered: covered / seen, inVolume: covered ? inVolume / covered : 0, auto: !!gi?.autoLive, volumes: boxes.length };
}

/**
 * Beyond the far plane: a visible mesh whose whole bounding sphere is farther than camera.far from the camera is never drawn from here. Why: a flat world with
 * no terrain keeps the engine's default far plane, and distant buildings were cut off with no message anywhere. No render. BackSide meshes (a sky dome is meant to
 * be seen from inside) are skipped. The fog's far is reported beside it when it lies past the cut.
 */
export function probeFar({ T, scene, cam, out }) {
  const cp = cam.getWorldPosition(new T.Vector3()), s = new T.Sphere(), far = cam.far;
  let total = 0, beyond = 0, nearest = Infinity;
  scene.traverseVisible(o => {
    if (!o.isMesh || !o.geometry || [].concat(o.material).some(m => m?.side === T.BackSide)) return;
    total++;
    if (o.isInstancedMesh) { if (!o.boundingSphere) o.computeBoundingSphere(); s.copy(o.boundingSphere); }
    else { if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere(); s.copy(o.geometry.boundingSphere); }
    const d = cp.distanceTo(s.applyMatrix4(o.matrixWorld).center) - s.radius;
    if (d > far) { beyond++; nearest = Math.min(nearest, d); }
  });
  if (beyond) out.far = { far, beyond, total, nearest: Math.round(nearest), fogFar: scene.fog?.far > far ? scene.fog.far : null };
}

/**
 * Camera inside a mesh: the first shot of a demo stood inside a building and the output only gave the camera position. A mesh counts when the camera is
 * inside its world box AND rays along the six axes all leave it through a back face (closed around the camera). BackSide materials are skipped: a sky
 * dome is meant to be seen from inside. No render; material.side is put back right after the ray.
 */
export function probeCameraInside({ T, scene, cam, out }) {
  const cp = cam.getWorldPosition(new T.Vector3()), box = new T.Box3(), rc = new T.Raycaster(), n = new T.Vector3();
  const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(d => new T.Vector3(...d));
  const cands = [];
  scene.traverse(o => {
    if (!o.isMesh || !o.visible || !o.geometry || o.isInstancedMesh || o.isSkinnedMesh) return;
    const mats = [].concat(o.material);
    if (mats.some(m => m?.side === T.BackSide)) return;
    if (box.setFromObject(o).containsPoint(cp)) cands.push(o);
  });
  for (const o of cands.slice(0, 20)) {
    const mats = [].concat(o.material), sides = mats.map(m => m.side);
    let back = 0;
    mats.forEach(m => { m.side = T.DoubleSide; });
    try {
      for (const d of dirs) {
        rc.set(cp, d);
        const h = rc.intersectObject(o, false)[0];
        if (h?.face && n.copy(h.face.normal).transformDirection(o.matrixWorld).dot(d) > 0) back++;
      }
    } finally { mats.forEach((m, i) => { m.side = sides[i]; }); }
    if (back === 6) { out.cameraInside = { name: o.name || `${o.type} ${o.uuid.slice(0, 8)}`, camera: [cp.x, cp.y, cp.z] }; break; }
  }
}
