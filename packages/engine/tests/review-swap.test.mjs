import test from 'node:test';
import assert from 'node:assert/strict';
import {Engine} from '../core/engine/Engine.js';
import {createViewSwapBus} from '../core/engine/viewSwap.js';
import {Mesh, Scene, PerspectiveCamera} from 'three/webgpu';
function fixture(){
  const e=Object.create(Engine.prototype);
  const log=[];
  Object.assign(e,{_scene:new Scene(),_camera:new PerspectiveCamera(),_ownsScene:true,
    host:{reportSoft(err){log.push(err.message);}},_hookErrors:new Set(),_runtime:{beforeSceneChange(){log.push('release');}},
    gfx:{batching:{enabled:true}},renderer:{domElement:{width:0,height:0}}});
  e._viewSwap=createViewSwapBus(e);
  return {e,log};
}
for(const kind of ['scene','camera']) test(kind+' failing commit leaves original owner intact',()=>{
  const {e,log}=fixture(), prev=e[kind], next=prev.clone();
  const listen=kind==='scene'?e._viewSwap.onSceneSwap:e._viewSwap.onCameraSwap;
  for(const i of [1,2,3]) listen(()=>({
    commit(){log.push('commit'+i);if(i===2) throw new Error('abort');},
    rollback(){log.push('undo'+i);},retire(){log.push('retire');}
  }));
  assert.throws(()=>{e[kind]=next;},/abort/);
  assert.deepEqual(log,['commit1','commit2','undo3','undo2','undo1']);
  assert.equal(e[kind],prev);assert.equal(e._ownsScene,true);
  assert.equal(e.gfx.batching.enabled,true);assert.equal(e._viewSwap.activeKind,null);
});
test('promise from a prepare hook cannot silently publish',()=>{
  const {e}=fixture(),prev=e.scene;
  e._viewSwap.onSceneSwap(()=>Promise.resolve({}));
  assert.throws(()=>{e.scene=new Scene();},/synchronous/);
  assert.equal(e.scene,prev);
});
test('successful swap isolates notify errors, retires and resumes batching',()=>{
  const {e,log}=fixture(),next=new Scene();
  e._viewSwap.onSceneSwap(()=>({notify(){throw new Error('observer');},retire(){log.push('retire');}}));
  e._viewSwap.onSceneSwap({notify(){log.push('notify');}});
  e.scene=next;
  assert.equal(e.scene,next);assert.equal(e.gfx.batching.enabled,true);
  assert.deepEqual(log,['release','observer','notify','retire']);
});
test('a host failure after publication must reach the caller after cleanup',()=>{
  const {e,log}=fixture(), next=new Scene();
  e.host.prepareSceneSwap=()=>({commit(){throw new Error('history failed');},retire(){log.push('host retired');}});
  e.gfx.post={_prepareSceneSwap:()=>({commit(){log.push('post');}})};
  assert.throws(()=>{e.scene=next;},/history failed/);
  assert.equal(e.scene,next);
  assert.deepEqual(log,['release','post','host retired']);
  assert.equal(e.gfx.batching.enabled,true);
});
test('before-publish failure restores stages, unlocks and accepts retries',()=>{
  const {e,log}=fixture(), old=e.scene;
  e._viewSwap.onSceneSwap(()=>({rollback(){log.push('undo');}}));
  e._runtime.beforeSceneChange=()=>{throw new Error('stream');};
  assert.throws(()=>{e.scene=new Scene();},/stream/);
  assert.equal(e.scene,old);assert.deepEqual(log,['undo']);
  e._runtime.beforeSceneChange=null;
  const next=new Scene();e.scene=next;
  assert.equal(e.scene,next);
});
test('compatibility checks follow publication, ignoring rejected and retired scenes', t => {
  const { e, log } = fixture(), old = e.scene;
  const life = new AbortController();
  e.signal = life.signal;
  const unsupported = name => {
    const mesh = new Mesh();
    mesh.name = name;
    mesh.material.onBeforeCompile = () => {};
    return mesh;
  };
  e._checkBackendScene();
  t.after(() => e._webglOnlyView.remove());
  const rejected = new Scene().add(unsupported('never-active'));
  const fail = e._viewSwap.onSceneSwap(() => { throw Error('rejected'); });
  assert.throws(() => { e.scene = rejected; }, /rejected/);
  fail.remove();
  old.add(unsupported('still-active'));
  e._checkBackendAdds();
  const next = new Scene().add(unsupported('new-existing'));
  e.scene = next;
  old.add(unsupported('retired'));
  e._checkBackendAdds();
  next.add(unsupported('new-added'));
  e._checkBackendAdds();
  e._checkBackendAdds();
  assert.deepEqual(log.filter(msg => msg.includes('onBeforeCompile')).map(msg => msg.match(/Mesh '([^']+)'/)[1]),
    ['still-active', 'new-existing', 'new-added']);
  const lastView = e._webglOnlyView;
  life.abort();
  e.scene = old;
  assert.equal(e._webglOnlyView, lastView);
});
