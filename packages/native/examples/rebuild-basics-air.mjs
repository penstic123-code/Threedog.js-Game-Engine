import assert from 'node:assert/strict';
import { runFrames } from 'threedog-native/core';

const width = 480, height = 270;
const profile = { exposure: 'fixed', toneMapping: 'none' };
const luma = ([r, g, b]) => .2126 * r + .7152 * g + .0722 * b;
const difference = (a, b) => Math.max(...a.map((value, i) => Math.abs(value - b[i])));

function probe(T, pixels, camera, point) {
  assert.equal(pixels.length, width * height * 4);
  camera.updateMatrixWorld();
  const ndc = new T.Vector3(...point).project(camera);
  const x = Math.floor((.5 + ndc.x / 2) * width);
  const y = Math.floor((.5 - ndc.y / 2) * height);
  assert.ok(x >= 3 && x < width - 3 && y >= 3 && y < height - 3);
  const rgb = [0, 0, 0];
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    const offset = 4 * ((y + dy) * width + x + dx);
    for (let channel = 0; channel < 3; channel++) rgb[channel] += pixels[offset + channel] / 49;
  }
  return rgb;
}

export function room(T, path, { blocked = false, direct = true, exterior = false, sides = null, shift = 0 } = {}) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(55, width / height, .1, 100);
  scene.background = new T.Color(0x16181c);
  camera.position.set(shift, 1.65, exterior ? 4 : -.7);
  camera.lookAt(0, 1.65, -6);
  const geometry = new T.BoxGeometry(), material = new T.MeshStandardMaterial({ color: 0xa2a2a2, roughness: 1, shadowSide:sides });
  const back = material.clone();
  const box = (position, size, mat = material) => {
    const mesh = new T.Mesh(geometry, mat);
    mesh.position.set(...position);
    mesh.scale.set(...size);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
  };
  box([0, 1.75, -6.1], [6.8, 3.5, .2], back);
  box([0, -.1, -3], [7, .2, 6.4]);
  box([0, 3.6, -3], [7, .2, 6.4]);
  for (const side of [-1, 1]) {
    box([side * 3.5, 1.75, -3], [.2, 3.5, 6.4]);
    box([side * 2.4, 1.75, 0], [2.2, 3.5, .24]);
  }
  box([0, .35, 0], [2.6, .7, .24]);
  box([0, 3.1, 0], [2.6, .8, .24]);
  if (blocked) box([0, 1.7, .2], [2.7, 2.1, .2]);

  const sun = { direction: [.15, .06, 1], color: 0xffffff, intensity: direct ? 2.5 : 0 };
  const ambient = { sky: 0xffffff, ground: 0xffffff, intensity: .3 };
  const options = { brickGi: path === 'bounce', renderProfile: { ...profile, shadows: true } };
  let light;
  if (path === 'engine') {
    options.lights = true;
    Object.assign(options.renderProfile, { sun, ambient });
  } else {
    light = new T.DirectionalLight(sun.color, sun.intensity);
    light.position.set(...sun.direction).multiplyScalar(15);
    light.target.position.z = -3;
    light.position.z -= 3;
    light.castShadow = true;
    Object.assign(light.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5, near: .1, far: 35 });
    light.shadow.camera.updateProjectionMatrix();
    light.shadow.mapSize.set(2048, 2048);
    scene.add(light, light.target);
    if (path === 'ordinary') scene.add(new T.AmbientLight(ambient.sky, ambient.intensity));
    // A fixed, authored room can carry its own bounce approximation.
    if (path === 'project') back.emissive.setScalar(blocked ? .006 : .036);
  }
  return {
    scene, camera, options,
    async after(e) {
      if (path !== 'bounce') return;
      const vol=e.gfx.gi.add({kind:'volume',name:'interior',box:{min:[-3.4,0,-6],max:[3.4,3.5,0]}});
      for(let f=0;f<1200 && vol.info().state!=='ready';f+=8) await runFrames(e,8);
      const info=vol.info();
      assert.equal(info.state,'ready',JSON.stringify(info));
      console.log('room volume',blocked,info.bakes);
    },
    clean() { light?.shadow.dispose(); geometry.dispose(); material.dispose(); back.dispose(); },
  };
}

async function roomChecks(T, shot, report) {
  const read = async (path, label, state = {}) => {
    const model = room(T, path, state);
    if (state.ev100 != null) model.options.quality = { exposure: { ev100: state.ev100 } };
    try {
      const pixels = await shot(`room-${path}-${label}`, model);
      const at = (x, y, z) => luma(probe(T, pixels, model.camera, [x, y, z]));
      return state.exterior ? { facade: at(2.1, 1.6, .12) }
        : { windowPatch: at(-.9, 1.5, -6), behindWall: at(2.1, 1.5, -6), floor:at(-.9,0,-4) };
    } finally { model.clean(); }
  };
  const metrics = {};
  for (const path of ['ordinary', 'engine', 'project']) {
    const open = await read(path, 'open');
    const shut = await read(path, 'shut', { blocked: true });
    const indirectOnly = await read(path, 'indirect-only', { direct: false });
    const shutIndirectOnly = await read(path, 'shut-indirect-only', { direct: false, blocked: true });
    metrics[path] = {
      open, shut, indirectOnly, shutIndirectOnly,
      directLeak: shut.windowPatch - shutIndirectOnly.windowPatch,
      wallLeak: open.behindWall - indirectOnly.behindWall,
      indirectBlockerResponse: indirectOnly.windowPatch - shutIndirectOnly.windowPatch,
    };
  }
  metrics.exposure = {
    interiorEV10: await read('engine', 'inside-ev10', { ev100: 10 }),
    interiorEV12: await read('engine', 'inside-ev12', { ev100: 12 }),
    exteriorEV10: await read('engine', 'outside-ev10', { ev100: 10, exterior: true }),
    exteriorEV12: await read('engine', 'outside-ev12', { ev100: 12, exterior: true }),
  };
  // Exhaustive closed-room residual, including every seam. Floor and wall centers alone missed the leaks.
  metrics.probes=[];
  // A diffuse receiver at the centre of the back wall sees a 2.6 x 2 m
  // aperture at 6 m. Integrate cosines over its solid angle, independent
  // of the probe implementation. Side walls do not have this normal.
  let projected=0;
  for(let i=0;i<32;i++) for(let j=0;j<32;j++){
    const x=2.6*((i+.5)/32-.5),y=2*((j+.5)/32-.5);
    projected+=36/(36+x*x+y*y)**2*5.2/1024;
  }
  const linear=.3*new T.Color(0xa2a2a2).r*projected/(Math.PI*Math.PI);
  const skyOnly=new T.Color(linear,linear,linear).convertLinearToSRGB().r*255;
  for (const shift of [0,.05,.72,-.55]) {
    const readings=[];
    for(const blocked of [true,false]){
      const model=room(T,'ordinary',{blocked,direct:false,shift});
      // One sky signal, no direct sun or authored bounce. Check the entire image.
      model.options.quality={ddgi:true};
      model.frames=64;
      model.after=e=>assert.ok(e.quality.ddgiOn && e.quality.caps.path==='raster','RayQuery DDGI required for this test');
      try {
        const p=await shot('room-probes-'+shift+(blocked?'-closed':'-open'),model);
        let peak=0,sum=0,bright=0;
        for(let k=0;k<p.length;k+=4){
          const v=Math.max(p[k],p[k+1],p[k+2]);
          peak=Math.max(peak,v);sum+=v;bright+=v>12;
        }
        const receiver=probe(T,p,model.camera,[0,1.7,-6])[0];
        readings.push({peak,mean:sum/(width*height),bright,receiver});
      }finally{model.clean();}
    }
    const [closed,open]=readings;
    console.log('probe room',JSON.stringify({shift,closed,open}));
    metrics.probes.push({shift,closed,open});
    assert.ok(closed.peak<=12 && closed.mean<1 && closed.bright===0,'no bright leaks anywhere in the closed shell');
    assert.ok(open.mean>closed.mean && open.receiver>closed.receiver+5,'window lights the facing wall');
    assert.ok(open.receiver>=skyOnly-1 && open.receiver<=2*skyOnly+1,'sky plus bounce at the receiver');
    const first=metrics.probes[0].open;
    assert.ok(Math.abs(open.receiver-first.receiver)<=1 && Math.abs(open.mean-first.mean)<.5,
      'AO off must not rotate the apparent sky when the camera turns');
  }
  metrics.seams=[];
  for (const path of ['ordinary','engine']) for(const shift of [0,.72,-.55]) {
    async function closed(label,direct,sides){
      const model=room(T,path,{blocked:true,direct,sides,shift});
      try{return await shot('seam-'+path+'-'+shift+'-'+label,model);}finally{model.clean();}
    }
    const off=await closed('off',false,T.DoubleSide);
    const diff=p=>{
      let pixels=0,max=0;
      for(let k=0;k<p.length;k+=4) {
        const delta=Math.max(...[0,1,2].map(i=>p[k+i]-off[k+i]));
        max=Math.max(max,delta);if(delta>5)pixels++;
      }
      return {pixels,max,top:p[4*(44*width+300)],right:p[4*(140*width+405)]};
    };
    const raw=diff(await closed('exit-side',true,T.BackSide));
    const shell=diff(await closed('closed-shell',true,null));
    metrics.seams.push({path,shift,raw,shell});
    assert.equal(shell.pixels,0,JSON.stringify(metrics.seams.at(-1)));
  }
  metrics.bounce={open:await read('bounce','open'),shut:await read('bounce','shut',{blocked:true})};
  report('room', metrics);
  assert.ok(metrics.bounce.open.floor > metrics.bounce.shut.floor+2,
    'indirect illumination reaches the shaded floor through the opening');
  for (const path of ['ordinary', 'engine', 'project']) {
    const { open, shut, indirectOnly, directLeak, wallLeak } = metrics[path];
    assert.ok(open.windowPatch > open.behindWall + 18, path + ' window projects a direct light patch');
    assert.ok(open.windowPatch > shut.windowPatch + 18, path + ' shutter removes direct light');
    assert.ok(indirectOnly.windowPatch > 8, path + ' indirect control remains visible');
    assert.ok(Math.abs(wallLeak)<=5, path+' no direct light behind a solid wall');
    assert.ok(Math.abs(directLeak) <= 5, path + ' no direct light through the closed shutter');
    assert.ok(Math.abs(wallLeak) <= 5, path + ' no direct light through the wall beside the open window');
  }
  assert.ok(metrics.project.indirectBlockerResponse > 8, 'the authored reference reduces fill with the shutter');
  const { interiorEV10, interiorEV12, exteriorEV10, exteriorEV12 } = metrics.exposure;
  assert.ok(interiorEV10.behindWall > interiorEV12.behindWall + 8, 'interior responds to fixed exposure');
  assert.ok(exteriorEV10.facade > exteriorEV12.facade + 20, 'exterior responds to fixed exposure');
  assert.ok(exteriorEV10.facade > interiorEV10.behindWall + 25, 'facade and shaded interior are distinct at the same exposure');
}

async function hillsChecks(T, shot, report) {
  const fog = { near: 10, far: 120, color: 0xb8cbd2 };
  const distances = [25, 60, 91], colors = [0x374b50, 0x465661, 0x4e566d];
  const camera = new T.PerspectiveCamera(50, width / height, .1, 150);
  const background = new T.Color(fog.color);
  const focalHeight = d => Math.tan(T.MathUtils.degToRad(camera.fov / 2)) * d;
  const profiles = [
    [[-1.8, -.42], [-1.2, -.02], [-.75, -.15], [-.3, -.23], [0, -.19], [.55, -.47], [1.8, -.34]],
    [[-1.8, -.17], [-1.2, .09], [-.55, .26], [-.12, .21], [.42, .39], [.95, .19], [1.8, .03]],
    [[-1.8, .17], [-1.18, .4], [-.6, .57], [-.28, .42], [.47, .67], [1.08, .47], [1.8, .26]],
  ];
  const probeHeight = [-.42, .07, .33];
  async function draw(path) {
    const scene = new T.Scene(), options = { renderProfile: { ...profile } }, meshes = [];
    scene.background = background;
    if (path === 'engine') options.renderProfile.fog = fog;
    if (path !== 'engine' && path !== 'clear') scene.fog = new T.Fog(fog.color, fog.near, fog.far);
    distances.forEach((d, i) => {
      const k = focalHeight(d), shape = new T.Shape();
      shape.moveTo(-1.8 * k, -1.05 * k);
      for (const [x, y] of profiles[i]) shape.lineTo(x * k, y * k);
      shape.lineTo(1.8 * k, -1.05 * k);
      shape.closePath();
      const color = new T.Color(colors[i]);
      if (path === 'project' || path === 'double') {
        color.lerp(background, T.MathUtils.smoothstep(d, fog.near, fog.far));
      }
      const mesh = new T.Mesh(new T.ShapeGeometry(shape), new T.MeshBasicMaterial({
        color, fog: path !== 'project',
      }));
      mesh.position.z = -d;
      scene.add(mesh);
      meshes.push(mesh);
    });
    try {
      const pixels = await shot('hills-' + path, { scene, camera, options });
      return {
        sky: probe(T, pixels, camera, [0, .86 * focalHeight(10), -10]),
        bands: distances.map((d, i) => probe(T, pixels, camera, [0, probeHeight[i] * focalHeight(d), -d])),
      };
    } finally {
      for (const { geometry, material } of meshes) { geometry.dispose(); material.dispose(); }
    }
  }
  const metrics = {};
  for (const path of ['clear', 'ordinary', 'engine', 'project', 'double']) metrics[path] = await draw(path);
  report('hills', metrics);
  const { clear, ordinary, engine, project, double } = metrics;
  distances.forEach((_, i) => {
    assert.ok(difference(engine.bands[i], ordinary.bands[i]) <= 3, 'engine and scene fog share one range term');
    assert.ok(difference(engine.bands[i], project.bands[i]) <= 4, 'one fog application agrees with project-owned color');
    // Compare the contrast to the authored single-scatter reference. A distant layer may approach sky color.
    const expected = difference(project.bands[i], project.sky);
    assert.ok(expected > 10 && Math.abs(difference(engine.bands[i], engine.sky) - expected) <= 2,
      'distance fade preserves the authored silhouette contrast');
    if (i > 0) {
      assert.ok(difference(engine.bands[i], engine.bands[i - 1]) > 12, 'adjacent silhouettes separate');
      assert.ok(difference(engine.bands[i], clear.bands[i]) > 25, 'fog reaches the distant band');
      assert.ok(difference(double.bands[i], engine.bands[i]) > 10, 'control detects a second fog application');
    }
  });
}

export async function air({ T, shot, report }) {
  const failures = [];
  for (const check of [roomChecks, hillsChecks]) {
    try { await check(T, shot, report); }
    catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Air checks failed');
}
