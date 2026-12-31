// Subscribe at scene publication. Never change Three prototypes. Restore
// property descriptors, including the last authored values, on retirement.
import { rayObjectEligible } from '../raySceneRules.js';
const fields = new WeakMap();

function observe(owner,key,changed,undo,optional=false,repeat=false) {
  if (!owner) return;
  let table = fields.get(owner);
  let entry = table?.get(key);
  if (!entry) {
    let d = Object.getOwnPropertyDescriptor(owner,key);
    // The optional ray flag is typically assigned for the first time after
    // admission. Keep it out of JSON/keys until the game writes a value.
    const absent=!d && optional && Object.isExtensible(owner) && !(key in owner);
    if (absent) d={configurable:true,writable:true,enumerable:false,value:undefined};
    if (!d?.configurable || !d.writable) return; // opaque writes use edit(...).touch()
    if (!table) fields.set(owner,table=new Map());
    const listeners = new Set();
    const get = () => d.value;
    Object.defineProperty(owner,key,{
      enumerable:d.enumerable,configurable:true,get,
      set(value) {
        if (absent && !d.enumerable) {
          d.enumerable=true;
          Object.defineProperty(owner,key,{enumerable:true});
        }
        if (!repeat && Object.is(value,d.value)) return;
        d.value=value;
        for (const fn of listeners) fn();
      }
    });
    entry={listeners,get,d,absent};
    table.set(key,entry);
  }
  if (entry.listeners.has(changed)) return;
  entry.listeners.add(changed);
  undo.push(()=>{
    entry.listeners.delete(changed);
    if (entry.listeners.size) return;
    table.delete(key);
    if (Object.getOwnPropertyDescriptor(owner,key)?.get!==entry.get) return;
    if (entry.absent && !entry.d.enumerable) delete owner[key];
    else Object.defineProperty(owner,key,entry.d);
  });
}

// The same subscriptions guard material, history and post resources.
export function observeGraph(graph,changed,rebuild,undo,rebind) {
  const watch=(o,keys,fn)=>{for(const k of keys) observe(o,k,fn,undo);};
  for(const node of graph.values) {
    if(node.updateType!=='none') continue;
    watch(node,['value'],()=>typeof node.value==='number'?changed():rebuild());
    if(typeof node.value==='object') watch(node.value,['r','g','b','x','y','z','w'],changed);
  }
  for(const {node,depth} of graph.storage.values()) {
    const attr=node.value;
    watch(node,['value'],()=>rebuild());
    watch(attr,['version'],()=>{
      graph.storageDirty=true;
      graph.pendingImpact=Math.max(graph.pendingImpact??0,depth?2:1);
      changed();
    });
    const disposed=()=>rebuild();
    attr.addEventListener?.('dispose',disposed);
    undo.push(()=>attr.removeEventListener?.('dispose',disposed));
  }
  for(const item of graph.textures.values()) {
    const {node}=item, tex=node.value;
    if(rebind) {
      watch(node,['_value'],()=>{
        const next=node.value, prior=item.texture;
        if(!next?.isTexture || next.isCubeTexture || next.isData3DTexture || next.isDataArrayTexture ||
          next.channel!==prior.channel || next.colorSpace!==prior.colorSpace ||
          next.type!==prior.type || next.format!==prior.format) rebuild();
        else rebind(item);
      });
      continue;
    }
    const refresh=()=>rebuild(tex);
    watch(node.getBase(),['_value'],refresh);
    watch(tex,['version','channel','colorSpace'],refresh);
    tex.addEventListener('dispose',refresh);
    undo.push(()=>tex.removeEventListener('dispose',refresh));
    const transform=()=>{ if(tex.matrixAutoUpdate) tex.updateMatrix(); changed(); };
    for(const p of [tex.offset,tex.repeat,tex.center]) watch(p,['x','y'],transform);
    watch(tex,['rotation'],transform);
  }
}

export const surfaceMaps=['map','normalMap','roughnessMap','metalnessMap','emissiveMap','alphaMap','aoMap','lightMap'];

export function watchFrameInputs(nodes,world,inputs,rebuild,geometryChanged) {
  const undo = [], dirty = new Set(), seen = new Set(), materials = new Set();
  // Per-material reverse references. A map may be shared, replaced or
  // re-uploaded without rebuilding the object tree or recycling live handles.
  const textures=new Map(), mapped=new Map(), bindings=new Set();
  const unwatch=entry=>{ for(const fn of entry.undo) fn(); };
  const dirtyTexture=(owner,tex)=>{
    bindings.add(owner);
    if(owner.isMaterial) { materials.add(owner); return; }
    for(const item of owner.textures.values()) if(item.node.value===tex)
      owner.pendingImpact=Math.max(owner.pendingImpact??0,item.depth?2:1);
    graphs.add(owner);
  };
  function bind(m) {
    const next=m.isMaterial?new Set(surfaceMaps.map(k=>m[k]).filter(Boolean)):
      new Set(Array.from(m.textures.values(),item=>item.node.value));
    for(const tex of mapped.get(m)??[]) if(!next.has(tex)) {
      const entry=textures.get(tex);
      entry.users.delete(m);
      if(!entry.users.size) {
        unwatch(entry);
        textures.delete(tex);
        inputs.retireImage(tex);
      }
    }
    for(const tex of next) {
      let entry=textures.get(tex);
      if(!entry) {
        entry={users:new Set(),undo:[]};
        textures.set(tex,entry);
        const change=()=>{
          inputs.images.delete(tex);
          for(const owner of entry.users) dirtyTexture(owner,tex);
        };
        observe(tex,'version',change,entry.undo);
        const transform=()=>{
          if(tex.matrixAutoUpdate) tex.updateMatrix();
          for(const owner of entry.users) {
            if(owner.isMaterial) materials.add(owner);
            else graphs.add(owner);
          }
        };
        for(const p of [tex.offset,tex.repeat,tex.center]) for(const key of ['x','y']) observe(p,key,transform,entry.undo);
        observe(tex,'rotation',transform,entry.undo);
        const layout=()=>{
          if(Array.from(entry.users).some(owner=>!owner.isMaterial)) rebuild();
          else change();
        };
        for(const key of ['channel','colorSpace','type','format']) observe(tex,key,layout,entry.undo);
        tex.addEventListener('dispose',change);
        entry.undo.push(()=>tex.removeEventListener('dispose',change));
      }
      entry.users.add(m);
    }
    mapped.set(m,next);
  }
  const dispose = () => {
    for(const entry of textures.values()) unwatch(entry);
    textures.clear();
    mapped.clear();
    bindings.clear();
    for (let i=undo.length-1;i>=0;--i) undo[i]();
    undo.length=0;
    dirty.clear();
    materials.clear();
  };
  const watch = (o,keys,fn) => {
    for (const k of keys) observe(o,k,fn,undo);
  };
  const resource = (obj,fn) => {
    if (!obj || seen.has(obj)) return false;
    seen.add(obj);
    observe(obj,'version',fn,undo);
    obj.addEventListener?.('dispose',fn);
    undo.push(()=>obj.removeEventListener?.('dispose',fn));
    return true;
  };
  // BufferAttribute.updateRanges are in components. Accumulate before
  // needsUpdate can be raised again and consume only after native acceptance.
  const intervals=new Map(), consumed=new Set();
  function instanceChange(o,attribute) {
    dirty.add(o);
    const ranges=attribute?.updateRanges;
    if (ranges?.length) consumed.add(attribute);
    if (!ranges?.length || intervals.get(o)===null) {
      intervals.set(o,null);
      return;
    }
    const span=intervals.get(o) ?? {first:o.count,end:0};
    for (const {start,count} of ranges) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start<0 || count<0) {
        intervals.set(o,null);
        return;
      }
      span.first=Math.min(span.first,Math.floor(start/attribute.itemSize));
      span.end=Math.max(span.end,Math.min(o.count,Math.ceil((start+count)/attribute.itemSize)));
    }
    intervals.set(o,span);
  }
  const graphs=new Set();
  const lightsChanged = () => { inputs.lighting=null; };
  try {
    // A camera-only frame must not rediscover the light list. Subscribe to
    // light values and every parent from which a world direction is derived.
    const sources = new Set();
    for (const light of inputs.lights) {
      watch(light,['intensity','distance','decay','castShadow','angle','penumbra'],lightsChanged);
      watch(light,['target','color','groundColor'],rebuild);
      for (const c of [light.color,light.groundColor]) watch(c,['r','g','b'],lightsChanged);
      for (const source of [light,light.target]) {
        for (let o=source;o&&!sources.has(o);o=o.parent) {
          sources.add(o);
          watch(o,['visible','matrixAutoUpdate','matrixWorldNeedsUpdate'],lightsChanged);
          watch(o.layers,['mask'],lightsChanged);
          watch(o.position,['x','y','z'],lightsChanged);
          watch(o.scale,['x','y','z'],lightsChanged);
          watch(o.quaternion,['_x','_y','_z','_w'],lightsChanged);
        }
      }
    }
    for (const view of inputs.mirrors.values()) {
      resource(view.key,rebuild);
      watch(view.key,['target','resolutionScale'],rebuild);
      watch(view.layers,['mask'],rebuild);
    }
    for (const o of nodes) {
      const pose = () => {
        if (!world.next.has(o)) { world.next.add(o); ++world.edits; }
        world.pending=true;
      };
      const state = () => dirty.add(o);
      watch(o.position,['x','y','z'],pose);
      watch(o.scale,['x','y','z'],pose);
      watch(o.quaternion,['_x','_y','_z','_w'],pose);
      watch(o,['matrixWorldAutoUpdate'],pose);
      watch(o,['matrixWorldNeedsUpdate'],()=>{ if (!o.matrixAutoUpdate && o.matrixWorldNeedsUpdate) pose(); });
      watch(o,['matrixAutoUpdate'],()=>{
        // StepPoses undraw restores this bit after submission. StepInputs
        // already synchronizes the held slots, including the final restore.
        if (!(o.matrixAutoUpdate && world.engine?._poses?.held.includes(o))) pose();
      });
      watch(o,['visible'],state);
      watch(o.layers,['mask'],state);
      if (o.isLOD) {
        watch(o,['autoUpdate','transition'],rebuild);
        for (const level of o.levels) watch(level,['distance','hysteresis','object'],rebuild);
      }
      if (inputs.paired.has(o)) {
        // Moving the wrapper is free. Editing an authored child can invalidate
        // its low proxy, so evaluate the original layout on the next publish.
        watch(o.position,['x','y','z'],rebuild);
        watch(o.scale,['x','y','z'],rebuild);
        watch(o.quaternion,['_x','_y','_z','_w'],rebuild);
        watch(o.layers,['mask'],rebuild);
        if (o.isMesh || !o.parent?.isLOD) watch(o,['visible'],rebuild);
      }
      if (!o.isMesh && !o.isLine && !o.isPoints && !o.isSprite) continue;
      watch(o,['renderOrder'],rebuild);
      if(o.isSprite) watch(o.center,['x','y'],rebuild);
      if(o.isBatchedMesh) {
        watch(o,['_matricesTexture','_colorsTexture'],rebuild);
        observe(o,'_visibilityChanged',rebuild,undo,false,true);
        for(const t of [o._matricesTexture,o._colorsTexture]) watch(t,['version'],state);
      }
      watch(o,['geometry','material','castShadow','receiveShadow','frustumCulled','instanceMatrix','instanceColor'],rebuild);
      if (o.isInstancedMesh) {
        watch(o,['count'],()=>instanceChange(o,null));
        for (const a of [o.instanceMatrix,o.instanceColor]) if (a) {
          watch(a,['version'],()=>instanceChange(o,a));
          if (a.updateRanges.length) consumed.add(a);
        }
      }
      if (world.engine?.quality?.usesRays) {
        watch(o,['userData'],rebuild);
        observe(o.userData,'raytrace',rebuild,undo,true);
        // A count or layer edit only changes BLAS membership at the
        // batch/scatter boundary. Ordinary instance writes stay local.
        if(o.userData.raytrace!==false) {
          const eligible=rayObjectEligible(o);
          const membership=()=>{if (eligible!==rayObjectEligible(o)) rebuild();};
          watch(o.layers,['mask'],membership);
          if(o.isInstancedMesh) watch(o,['count'],membership);
        }
      }
      if(inputs.deformations.jobs.has(o)) {
        const animate=()=>inputs.deformations.changed(o);
        watch(o,['skeleton','bindMode','bindMatrix','morphTargetInfluences'],rebuild);
        if(o.morphTargetInfluences) watch(o.morphTargetInfluences,Object.keys(o.morphTargetInfluences),animate);
        for(const list of Object.values(o.geometry.morphAttributes)) for(const a of list) watch(a.data??a,['version'],rebuild);
      }
      const g = o.geometry;
      const changed = () => geometryChanged(g);
      if (resource(g,changed)) {
        watch(g.drawRange,['start','count'],rebuild);
        watch(g,['index','attributes'],changed);
        watch(g.attributes,Object.keys(g.attributes),changed);
        for (const a of [g.index,...Object.values(g.attributes)]) {
          if (a) watch(a.data??a,['version'],()=>geometryChanged(g,true));
        }
      }
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        const update = () => materials.add(m);
        if (!resource(m,m.isNodeMaterial?rebuild:update)) continue;
        for(const graph of inputs.graphs.get(m)?.values()??[]) if(graph) {
          if(graph.textures.size) bind(graph);
          observeGraph(graph,()=>graphs.add(graph),()=>rebuild(),undo,item=>dirtyTexture(graph,item.node.value));
        }
        if(world.engine?.quality?.usesRays) {
          watch(m,['userData','transmission'],rebuild);
          observe(m.userData,'raytrace',rebuild,undo,true);
        }
        bind(m);
        watch(m,surfaceMaps,()=>{bindings.add(m); update();});
        if(m.isNodeMaterial) watch(m,Object.keys(m).filter(k=>k.endsWith('Node')),rebuild);
        watch(m,['visible',
          'color','emissive','transparent','depthWrite','depthTest','depthFunc','colorWrite','alphaHash','wireframe','normalScale','colorNode','_alphaTest'],rebuild);
        watch(m,['aoMapIntensity','lightMapIntensity','rotation','roughness','metalness','emissiveIntensity','opacity','side','shadowSide','fog','vertexColors'],update);
        watch(m.normalScale,['x','y'],update);
        for (const c of [m.color,m.emissive]) watch(c,['r','g','b'],update);

      }
    }
    watch(world.scene,['environment'],rebuild);
    resource(world.scene.environment,rebuild);
    return {dirty,materials,graphs,bindings,bind,dispose,intervals,
      samplersChanged() {
        for (const [map,entry] of textures) {
          inputs.images.delete(map);
          for (const owner of entry.users) dirtyTexture(owner,map);
        }
      },
      commit() {
        for (const a of consumed) a.clearUpdateRanges();
        consumed.clear();
        intervals.clear();
        dirty.clear();
        materials.clear();
        bindings.clear();
        for(const g of graphs) if(!g.copyPrevious) graphs.delete(g);
      }
    };
  } catch (error) { dispose(); throw error; }
}
