// Inspect real output, not just the virtual camera transform. The mirrored part of
// the pillar should share its foot and follow it in X. Submerged geometry must be clipped.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createEngine, THREE as T, TSL, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';
const width=432,height=270;
mkdirSync('out/R12',{recursive:true});
for (const ortho of [false,true]) {
  const e=createEngine({headless:true,width,height,argv:[],[managedScene]:true,
    renderProfile:{exposure:'fixed'},quality:{rt:false,ddgi:false,upscaler:'off',log:false}});
  if (ortho) e.camera=new T.OrthographicCamera(-4,4,2.5,-2.5,.1,100);
  const mirror=TSL.reflector({resolutionScale:ortho?1:.5});
  const m=new T.MeshBasicNodeMaterial();
  m.colorNode=TSL.mix(TSL.color(0x2a5a7a),mirror,.8);
  const plane=new T.Mesh(new T.PlaneGeometry(24,20),m);
  mirror.target.rotation.x=plane.rotation.x=-Math.PI/2;
  const pillar=new T.Mesh(new T.BoxGeometry(.8,1.5,.35),new T.MeshBasicMaterial({color:0xff1800}));
  const submerged=new T.Mesh(pillar.geometry,new T.MeshBasicMaterial({color:0x00ff00}));
  e.scene.add(mirror.target,plane,pillar,submerged);
  settleDaylight(e);
  try {
    await e.start();
    for(const x of [-1,1]){
      const level=x*.17;
      mirror.target.position.y=plane.position.y=level;
      pillar.position.set(x,level+.75,0);
      submerged.position.set(-x,level-.82,0);
      e.camera.position.set(0,2+x*.25,6);e.camera.lookAt(0,level,0);
      await runFrames(e,5);
      const pixels=e.renderer.readPixels();
      const id=(ortho?'ortho':'perspective')+x;
      e.writePng('out/R12/'+id+'.png');
      let green=0;
      const rows=[[],[]];
      for(let y=0;y<height;y++) for(let u=0;u<width;u++){
        const i=4*(y*width+u),r=pixels[i],g=pixels[i+1],b=pixels[i+2];
        if(g>90&&g>r*2&&g>b*2) green++;
        if(r>90&&r>g*2&&r>b*2&&Math.abs(y-height/2)>4) rows[Number(y>=height/2)].push(u);
      }
      const [upper,lower]=rows.map(a=>a.reduce((s,u)=>s+u,0)/a.length);
      console.log(id,{upper,lower,green});
      assert.ok(rows.every(a=>a.length>160)&&Math.abs(upper-lower)<8&&x*(upper-width/2)>25);
      assert.equal(green,0);
    }
    // A second scene and shared object exclusions must never alter the main image.
    const counts = async () => {
      await runFrames(e, 4);
      const pixels = e.renderer.readPixels(), red = [0, 0];
      for (let i = 0; i < pixels.length; i += 4) {
        const y = Math.floor(i / (4 * width));
        if (Math.abs(y - height / 2) > 4 && pixels[i] > 90 && pixels[i] > 2 * Math.max(pixels[i + 1], pixels[i + 2])) red[Number(y >= height / 2)]++;
      }
      return red.map(n => n > 160);
    };
    pillar.layers.set(1);
    assert.deepEqual(await counts(), [false, false]);
    e.camera.layers.enable(1);
    assert.deepEqual(await counts(), [true, true], 'cached mirror follows the current source layers');
    const { setReflectionView } = await import('threedog-native/core');
    const layers = new T.Layers();
    setReflectionView(mirror, { layers });
    assert.deepEqual(await counts(), [true, false]);
    layers.enable(1);
    e.camera.layers.disable(1);
    assert.deepEqual(await counts(), [false, true]);
    const echo = new T.Scene(), group = new T.Group(), copy = pillar.clone();
    group.add(copy);
    echo.add(group);
    const exclude = new Set([group]);
    setReflectionView(mirror, { scene: echo, layers, exclude });
    assert.deepEqual(await counts(), [false, false]);
    exclude.clear();
    assert.deepEqual(await counts(), [false, true]);
    assert.ok(group.visible && copy.visible && copy.layers.mask === 2);
    setReflectionView(mirror);
    assert.deepEqual(await counts(), [false, false]);
    e.camera.layers.enable(1);
    const pipe = e.renderer.drawingPipeline;
    const cull = pipe._cull;
    let filtered = 0;
    pipe._cull = function (g, camera, ...rest) {
      if (e.renderer._reflectionViews.get(camera)?.exclude?.has(pillar)) filtered++;
      return cull.call(this, g, camera, ...rest);
    };
    setReflectionView(mirror, { exclude: new Set([pillar]) });
    assert.deepEqual(await counts(), [true, false]);
    pipe._cull = cull;
    assert.ok(filtered > 0, 'leaf exclusions reuse native projection');
    setReflectionView(mirror);
    assert.deepEqual(await counts(), [true, true]);
    // Isolate the reflector update so a thrown draw cannot be hidden by a later main pass.
    if (!ortho) {
      const r = e.renderer, frame = r._nodes.nodeFrame;
      const state = () => [r.getRenderTarget(), r._currentRenderContext, r._callDepth, r.lighting._cache.length,
        r.info._calls.length, r.backend._passDepth, frame.renderId];
      const camera = new T.PerspectiveCamera();
      camera.position.z = 5;
      camera.updateMatrixWorld();
      const old = { camera: frame.camera, renderer: frame.renderer, scene: frame.scene, material: frame.material };
      const marker = new Error('reflection callback failed');
      let calls = 0;
      try {
        for (const step of ['before', 'draw', 'after', 'recover']) {
          const probe = TSL.reflector({ bounces: false });
          const scene = new T.Scene(), mesh = pillar.clone();
          scene.name = 'probe';
          mesh.layers.set(0);
          mesh.position.set(0, 0, -2);
          scene.add(mesh);
          scene.onBeforeRender = () => { calls++; if (step === 'before') throw marker; };
          mesh.onBeforeRender = () => { if (step === 'draw') throw marker; };
          scene.onAfterRender = () => { if (step === 'after') throw marker; };
          setReflectionView(probe, { scene });
          Object.assign(frame, { camera, renderer: r, scene: e.scene, material: m });
          const before = state();
          try {
            const update = () => frame.updateBeforeNode(probe.reflector);
            if (step === 'recover') update();
            else assert.throws(update, err => err === marker);
            assert.ok(m.visible && scene.name === 'probe' && frame.scene === e.scene, step);
            state().forEach((value, i) => assert.equal(value, before[i], step + ' state ' + i));
          } finally { probe.dispose(); }
        }
        assert.equal(calls, 4);
      } finally { Object.assign(frame, old); }
      // Real nested draw: surface the error after the outer pass has closed.
      const prior = echo.onBeforeRender;
      setReflectionView(mirror, { scene: echo });
      echo.onBeforeRender = () => { throw marker; };
      try {
        r.beginFrame();
        const before = state();
        assert.throws(() => r.render(e.scene, e.camera), err => err === marker);
        state().forEach((value, i) => assert.equal(value, before[i], 'nested state ' + i));
        assert.ok(m.visible);
      } finally { echo.onBeforeRender = prior; }
      assert.deepEqual(await counts(), [true, true]);
    }
    // Draw two mirrors in one frame. Only the left one sees the other scene.
    const second = TSL.reflector({ resolutionScale: .5, bounces: false });
    const right = new T.MeshBasicNodeMaterial();
    right.colorNode = second;
    const other = new T.Mesh(plane.geometry, right);
    second.target.rotation.copy(mirror.target.rotation);
    second.target.position.copy(mirror.target.position);
    other.rotation.copy(plane.rotation);
    other.position.copy(plane.position);
    plane.position.x = -12;
    other.position.x = 12;
    e.scene.add(second.target, other);
    copy.position.x = -1;
    setReflectionView(mirror, { scene: echo });
    const halves = async () => {
      await runFrames(e, 4);
      const pixels = e.renderer.readPixels(), red = [0, 0];
      for (let i = (height / 2 + 5) * width * 4; i < pixels.length; i += 4) {
        if (pixels[i] > 90 && pixels[i] > 2 * Math.max(pixels[i + 1], pixels[i + 2])) red[Number(i / 4 % width >= width / 2)]++;
      }
      return red.map(n => n > 160);
    };
    try {
      assert.deepEqual(await halves(), [true, true]);
      setReflectionView(second, { exclude: new Set([pillar]) });
      assert.deepEqual(await halves(), [true, false]);
      setReflectionView(second);
      group.visible = false;
      assert.deepEqual(await halves(), [false, true]);
    } finally {
      e.scene.remove(second.target, other);
      second.dispose();
      right.dispose();
    }
    console.log('reflection isolation passed', ortho ? 'orthographic' : 'perspective');
  } finally {e.scene.remove(plane,mirror.target);mirror.dispose();m.dispose();plane.geometry.dispose();await e.dispose()}
}
