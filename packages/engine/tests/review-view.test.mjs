import test from 'node:test';
import assert from 'node:assert/strict';
import {OrthographicCamera} from 'three/webgpu';
import {defineView} from '../core/scene/view.js';
import {askPixelSize,defineRatio} from '../core/scene/pixelRatio.js';
import {dropOwned} from '../core/ops/owned.js';
function setup(t) {
  const ctrl=new AbortController(), style={imageRendering:'auto',boxSizing:'content-box',paddingRight:'8px',paddingBottom:'4px'};
  const e={camera:new OrthographicCamera(-1,1,1,-1,0.1,40),signal:ctrl.signal,
    mod:{define(){return {point:{watch(){}}};},has:()=>false},_resize(){},
    renderer:{ratio:1,domElement:{style},getPixelRatio(){return this.ratio;},setPixelRatio(r){this.ratio=r;}},
    gfx:{post:{sceneScale:1,setSceneScale(){},_upscaleHow(){return 'off';}}},host:{canAdaptResolution:()=>true,surface:{media(){},ratio:()=>1}}};
  defineView(e);
  t.after(()=>dropOwned(e,[...e._owned.values()]));
  e.view.adaptive={max:2};
  return {e,ctrl,style};
}
test('without cameras an orthographic lens keeps its own range',t=>{
  const {e}=setup(t);
  e._oFar.drive(100);
  assert.equal(e.camera.far,40);
  e.cameras={isRigCamera:()=>true};e._oFar.drive(100);assert.equal(e.camera.far,100);
});
test('pixel mode releases all styles exactly once per activation',t=>{
  const {e,ctrl,style}=setup(t),before={...style};
  askPixelSize(e,2);
  style.paddingRight='1px';style.paddingBottom='';
  askPixelSize(e,null);
  assert.deepEqual(style,before);
  style.imageRendering='crisp-edges';
  ctrl.abort();
  assert.equal(style.imageRendering,'crisp-edges');
});
test('disposal while active restores the most recent pre-mode values',t=>{
  const {e,style,ctrl}=setup(t);
  askPixelSize(e,2);askPixelSize(e,null);
  style.paddingBottom='7px';askPixelSize(e,3);style.paddingBottom='1px';
  ctrl.abort();assert.equal(style.paddingBottom,'7px');
});
test('manual ratio survives adaptive changes and handback reads latest ceiling',t=>{
  const {e}=setup(t);
  e._oPixelRatio.manual(true);
  let change;
  e.mod.define=()=>({point:{watch(fn){change=fn;},value:()=>2}});
  e.mod.get=()=>({watch(){}});
  defineRatio(e);
  e.renderer.setPixelRatio(1.25);change();
  assert.equal(e.renderer.ratio,1.25);
  e._oPixelRatio.manual(false);
  assert.equal(e.renderer.ratio,2);
});
test('manual takeover releases active pixel CSS and reclaims it on handback',t=>{
  const {e,style}=setup(t), before={...style};
  askPixelSize(e,2);
  e._oPixelRatio.manual(true);assert.deepEqual(style,before);
  style.paddingRight='5px';
  e._oPixelRatio.manual(false);assert.equal(style.imageRendering,'pixelated');
  askPixelSize(e,null);assert.equal(style.paddingRight,'5px');
});
