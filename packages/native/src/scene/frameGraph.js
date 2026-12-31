// Shared by surface and display programs. The Three builder owns expression
// semantics. A layout owns the resources actually referenced by emitted code.
import * as tsl from 'three/tsl';
import HLSLNodeBuilder from '../HLSLNodeBuilder.js';
import { native } from '../addon.js';

const widths={float:1,vec2:2,color:3,vec3:3,vec4:4};
const axes='xyzw';
const typeOf=n=>n===1?'float':'vec'+n;
const floatType=n=>n===1?'float':'float'+n;
const fields={
  position:['vec3','pos','v.local'], normal:['vec3','normal','v.normal'],
  uv:['vec2','uv','v.uv'], uv1:['vec2','o.uv1','v.uv1'], color:['vec4','color','v.color']
};

class StageBuilder extends HLSLNodeBuilder {
  constructor(graph,stage,aliases) {
    super(graph.object,graph.game.renderer);
    this.setShaderStage(stage);
    this.graph=graph;
    this.camera=graph.game.camera;
    this.scene=graph.game.scene;
    this.context.inlineVaryings=true;
    const inputs=new Map();
    this.context.getAttribute=name=>{
      if(!inputs.has(name)) inputs.set(name,graph.attribute(name,stage));
      return inputs.get(name);
    };
    this.aliases=new Map();
    for(const [node,value,type] of aliases) {
      if(node) this.aliases.set(node.getHash(this),tsl.expression(value,type));
    }
  }
  getNodeFromHash(hash) { return this.aliases.get(hash)??super.getNodeFromHash(hash); }
  getFragCoord() { return this.graph.display?'pixel.xy':'v.clipPos.xy'; }
  getVertexIndex() {
    if(this.shaderStage!=='vertex') throw Error('vertexIndex requires a vertex expression');
    return 'vertexID';
  }
  getPropertyName(node,stage) {
    if(node.isNodeUniform && node.type==='storageBuffer') {
      const source=node.node;
      if(source.isAtomic || source.structTypeNode) throw Error('expected read-only numeric storage');
      return this.graph.storageInput(source,this.storageLayout(source));
    }
    if(node.isNodeUniform) return this.graph.uniform(node);
    if(node.isNodeVarying) throw Error('unbound varying '+node.name);
    return super.getPropertyName(node,stage);
  }
}

class Layout {
  constructor(assets,object,display) {
    this.game=assets.game;
    this.object=object;
    this.display=display;
    this.assets=assets;
    this.constants=new Map();
    this.textures=new Map();
    this.attributes=new Map();
    this.storage=new Map();
    this.interpolated=new Map();
    this.stride=0;
    this.codes=new Set();
    this.resources=[];
    this.ids=[];
    this.handles=[];
    this.values=[];
    this.declarations=[];
    this.copyPrevious=false;
  }
  uniform({node,type}) {
    if(type==='texture') {
      const texture=node.value;
      if(!texture?.isTexture || texture.isCubeTexture || texture.isData3DTexture || texture.isDataArrayTexture)
        throw Error('expected a 2D texture');
      const base=node.getBase();
      if(!this.textures.has(base)) {
        const name='graphTex'+this.textures.size;
        const index=this.resources.length;
        const item={node:base,texture,name,index};
        this.resources.push(item,null);
        this.textures.set(base,item);
      }
      const item=this.textures.get(base);
      if(this.depth) item.depth=true;
      return item.name;
    }
    const n=widths[type], dim=({mat2:2,mat3:3,mat4:4})[type];
    if(!node || (!n && !dim)) throw Error('unsupported graph uniform '+type);
    if(!this.constants.has(node)) {
      this.constants.set(node,{node,offset:this.stride,n,dim});
      this.stride+=dim??1;
    }
    const field=this.constants.get(node);
    if(this.depth) field.depth=true;
    if(this.position) field.position=true;
    const {offset}=field;
    const at=(i,w)=>'graphValues.data['+i+'].'+axes.slice(0,w);
    if(n) return at(offset,n);
    return 'float'+dim+'x'+dim+'('+Array.from({length:dim},(_,k)=>at(offset+k,dim)).join(',')+')';
  }
  storageInput(node,{elemType,elemStride}) {
    if(!this.storage.has(node)) {
      const index=this.resources.length;
      const name='graphStorage'+index;
      const storage={node,elemStride,name};
      this.storage.set(node,storage);
      this.resources.push({storage});
      this.declarations.push(`StructuredBuffer<${elemType}> ${name}() {
        StructuredBuffer<${elemType}> stream=ResourceDescriptorHeap[graphSlot(${index})];
        return stream;
      }`);
    }
    if(this.depth) this.storage.get(node).depth=true;
    return this.storage.get(node).name+'()';
  }
  attribute(name,stage) {
    if(this.display) {
      if(name==='uv') return tsl.expression('graphUV','vec2');
      throw Error('screen expression cannot read attribute '+name);
    }
    if(name==='uv1') this.uv1=true;
    const field=fields[name];
    if(field) return tsl.expression(field[stage==='vertex'?1:2],field[0]);
    const attr=this.object.geometry.getAttribute(name);
    if(!attr || attr.isInstancedBufferAttribute || attr.data?.isInstancedInterleavedBuffer ||
       attr.count!==this.object.geometry.attributes.position.count || attr.itemSize<1 || attr.itemSize>4)
      throw Error('unsupported vertex attribute '+name);
    const n=attr.itemSize;
    if(!this.attributes.has(attr)) {
      const i=this.resources.push({attr})-1;
      this.attributes.set(attr,{attr,i});
      this.declarations.push(`${floatType(n)} graphAttr${i}(uint id) {
        ByteAddressBuffer stream=ResourceDescriptorHeap[graphSlot(${i})];
        return asfloat(stream.Load${n===1?'':n}(id*${n*4}u));
      }`);
    }
    const value='graphAttr'+this.attributes.get(attr).i+'(vertexID)';
    if(stage==='vertex') return tsl.expression(value,typeOf(n));
    return this.vary(attr,value,n);
  }
  vary(key,value,n) {
    if(!this.interpolated.has(key)) {
      const i=this.interpolated.size;
      this.interpolated.set(key,{name:'user'+i,value,n,semantic:i+8});
    }
    return tsl.expression('v.'+this.interpolated.get(key).name,typeOf(n));
  }
  emit(node,stage,type,dest,aliases=[]) {
    if(!node?.isNode) throw Error('expected a TSL node for '+dest);
    const vertex=stage==='vertex';
    const b=new StageBuilder(this,stage,aliases);
    if(!this.display) {
      const map=(source,code,kind)=>b.aliases.set(source.getHash(b),tsl.expression(code,kind));
      map(tsl.positionLocal,vertex?'pos':'v.local','vec3');
      map(tsl.normalLocal,vertex?'normal':'v.normal','vec3');
      if(!vertex) map(tsl.normalView,'graphViewNormal(v.normal)','vec3');
      map(tsl.positionWorld,vertex?'mul(float4(pos,1),m).xyz':'v.world','vec3');
      map(tsl.normalWorld,vertex?'normalize(mul(normal,(float3x3)m))':'normalize(v.normal)','vec3');
      if(vertex) map(tsl.modelWorldMatrix,'m','mat4');
      else node.traverse(v=>{
        if(!v.isVaryingNode || b.aliases.has(v.getHash(b))) return;
        const kind=v.getNodeType(b), n=widths[kind];
        if(!n || v.interpolationType) throw Error('unsupported varying '+kind);
        const varying=this.vary(v,'',n);
        const entry=this.interpolated.get(v);
        if(!entry.code) entry.code=this.emit(v.node,'vertex',kind,'o.'+entry.name);
        b.aliases.set(v.getHash(b),varying);
      });
    } else {
      b.aliases.set(tsl.screenUV.getHash(b),tsl.expression('graphUV','vec2'));
      b.aliases.set(tsl.screenSize.getHash(b),tsl.expression('graphSize','vec2'));
    }
    const flow=b.flowStagesNode(node,type);
    if(!flow.result || b._dualThreeError) throw b._dualThreeError??Error('missing result for '+dest);
    const code=b.getCodes(stage);
    if(code) this.codes.add(code);
    return '{\n'+(flow.vars??'')+'\n'+flow.code+'\n'+dest+' = '+flow.result+';\n}\n';
  }
  finish() {
    const values=this.values=[...this.constants.keys()];
    if(this.stride>4096) throw Error('D3D12 uniform buffer exceeds 64 KiB');
    const matrices=new Set();
    for(const {texture} of this.textures.values()) {
      if(texture.matrixAutoUpdate) texture.updateMatrix();
      matrices.add(texture.matrix);
    }
    for(const v of values) if(v.updateType==='object' && !matrices.has(v.value))
      throw Error('per-object callback cannot be represented by a shared material');
    this.dynamic=values.some(v=>v.updateType==='frame'||v.updateType==='render'||
      (v.value?.elements && !matrices.has(v.value)));
    this.data=new Float32Array(this.stride*4);
    this.last=new Float32Array(this.data.length);
    const base=this.resources.length;
    this.history=!!this.assets.motion && [...this.constants.values()].some(v=>v.position);
    const total=base+(this.stride?1:0)+Number(this.history);
    if(total>65498) throw Error('resource table exceeds native draw argument range');
    const start=this.display?'6u':'((_args1.z>>16)-'+total+'u)';
    const defs=[`uint graphSlot(uint i) { return _bidx(${start}+i); }`,...this.declarations];
    for(const {name,index} of this.textures.values()) {
      defs.push(`Texture2D<float4> _tex_${name}() { Texture2D<float4> t=ResourceDescriptorHeap[graphSlot(${index})]; return t; }
SamplerState _smp_${name}() { SamplerState s=SamplerDescriptorHeap[graphSlot(${index+1})]; return s; }`);
    }
    this.load='';
    this.loadPrevious='';
    if(this.stride) {
      defs.push(`struct GraphValues { float4 data[${this.stride}]; };`);
      const load=i=>`ConstantBuffer<GraphValues> graphValues=ResourceDescriptorHeap[graphSlot(${i})];`;
      this.load=load(base);
      this.loadPrevious=load(base+Number(this.history));
    }
    if(!this.display) defs.push(`float3 graphViewNormal(float3 n) {
        ConstantBuffer<SceneInputs> viewParams=ResourceDescriptorHeap[_bidx(0)];
        float3 x=normalize(float3(viewParams.camera[0].x,viewParams.camera[1].x,viewParams.camera[2].x));
        float3 y=normalize(float3(viewParams.camera[0].y,viewParams.camera[1].y,viewParams.camera[2].y));
        return normalize(mul(float3x3(x,y,cross(x,y)),n));
    }`);
    this.header=[...defs,...this.codes].join('\n');
    return this;
  }
  bind() {
    const allocate=(bytes,type)=>{
      const handle=native.createBuffer(bytes,type);
      this.ids.push(handle);
      this.handles.push(handle);
      return handle;
    };
    try {
      for(const item of this.resources) {
        if(!item) continue;
        if(item.storage) {
          const {node,elemStride}=item.storage;
          this.handles.push(this.game.renderer.backend._storageReadView(node.value,elemStride));
        } else if(item.attr) {
          const a=item.attr, data=new Float32Array(a.count*a.itemSize);
          for(let i=0;i<a.count;i++) for(let j=0;j<a.itemSize;j++) data[i*a.itemSize+j]=a.getComponent(i,j);
          native.writeBuffer(allocate(data.byteLength,'vertex'),0,data);
        } else {
          const pair=this.display?.texture(item.node)??this.assets.image(item.texture);
          this.handles.push(...pair);
        }
      }
      if(this.data.length) {
        this.id=allocate(this.data.byteLength,'uniform');
        if(this.history) this.previous=allocate(this.data.byteLength,'uniform');
        this.update(false);
      }
      return this;
    } catch(e) { this.dispose(); throw e; }
  }
  // A replacement of the same shader type changes just the texture/sampler
  // pair. The material layout and all users of the binding group stay live.
  patchTextures(packet) {
    for(const item of this.textures.values()) {
      const {node,index}=item, tex=node.value;
      if(tex.matrixAutoUpdate) tex.updateMatrix();
      if(tex!==item.texture) {
        const matrix=tsl.textureMatrix(node);
        if(this.constants.has(matrix)) matrix.value=tex.matrix;
        item.texture=tex;
      }
      const [image,sampler]=this.assets.image(tex);
      if(image!==this.handles[index] || sampler!==this.handles[index+1]) {
        packet.push(this.bindingIndex,index,image,sampler);
        this.handles[index]=image;
        this.handles[index+1]=sampler;
      }
    }
  }
  update(tick) {
    let impact=this.pendingImpact??0;
    this.pendingImpact=0;
    const storageDirty=!!this.storageDirty;
    if(storageDirty) {
      for(const {node,elemStride} of this.storage.values())
        this.game.renderer.backend._storageReadView(node.value,elemStride);
      this.storageDirty=false;
    }
    if(!this.id) return impact;
    const frame=this.game.renderer._nodes.nodeFrame;
    if(tick && this.previous && this.copyPrevious) {
      native.writeBuffer(this.previous,0,this.data);
      this.copyPrevious=false;
    }
    let changed=false,moved=false;
    for(const {node,offset,n,dim,depth,position} of this.constants.values()) {
      if(tick && (node.updateType==='frame'||node.updateType==='render')) {
        const {camera,scene,renderer}=frame;
        frame.camera=this.game.camera;
        frame.scene=this.game.scene;
        frame.renderer=this.game.renderer;
        try { frame.updateNode(node); }
        finally { frame.camera=camera; frame.scene=scene; frame.renderer=renderer; }
      }
      const v=node.value, start=4*offset;
      if(dim) {
        if(!v?.elements || v.elements.length!==dim*dim) throw Error('expected graph matrix');
        for(let k=0;k<dim;k++) for(let j=0;j<dim;j++) this.data[start+4*k+j]=v.elements[k*dim+j];
      } else if(n===1) this.data[start]=v;
      else v.toArray(this.data,start);
      for(let i=start,end=start+(dim?dim*4:n);i<end;i++) {
        if(!Number.isFinite(this.data[i])) throw Error('Nonfinite TSL parameter');
        if(this.last[i]===this.data[i]) continue;
        changed=true;
        if(position) moved=true;
        impact=Math.max(impact,depth?2:1);
      }
    }
    if(tick && !changed) return impact;
    this.last.set(this.data);
    native.writeBuffer(this.id,0,this.data);
    if(this.previous) {
      if(!tick) native.writeBuffer(this.previous,0,this.data);
      this.copyPrevious=tick && moved;
    }
    return impact;
  }
  dispose() {
    while(this.ids.length) native.release(this.ids.pop());
    this.id=this.previous=0;
  }
}

const slots={
  positionNode:['vertex','vec3','pos'],
  vertexNode:['vertex','vec4','o.clipPos'],
  colorNode:['fragment','vec4','base'],
  opacityNode:['fragment','float','opacity'],
  alphaTestNode:['fragment','float','cutoff'],
  normalNode:['fragment','vec3','mappedNormal'],
  roughnessNode:['fragment','float','rough'],
  metalnessNode:['fragment','float','metal'],
  emissiveNode:['fragment','vec3','emission'],
  fragmentNode:['fragment','vec4','result']
};

export function surfaceGraph(assets,o,m) {
  if(!m.isNodeMaterial) return null;
  const fields=Object.keys(m).filter(k=>k.endsWith('Node') && m[k]?.isNode);
  if(!fields.length) return null;
  const g=new Layout(assets,o,null);
  g.displaced=!!(m.positionNode || m.vertexNode);
  const masked=!!m.alphaTestNode || m.alphaTest>0;
  if(m.vertexNode && m.positionNode) throw Error('vertexNode replaces positionNode');
  // Emit depth producers first so a varying shared with shading keeps
  // its depth dependency even when the author assigned color first.
  const depth=k=>k==='positionNode'||k==='vertexNode'||(masked && ['alphaTestNode','colorNode','opacityNode'].includes(k));
  for(const k of fields.sort((a,b)=>Number(depth(b))-Number(depth(a)))) {
    g.depth=depth(k);
    g.position=k==='positionNode';
    if(!Object.hasOwn(slots,k)) throw Error('unsupported material node '+k);
    if(m.fragmentNode && !['positionNode','vertexNode','fragmentNode'].includes(k))
      throw Error('fragmentNode replaces '+k);
    try { g[k]=g.emit(m[k],...slots[k]); }
    catch(e) { throw Error(k+': '+e.message,{cause:e}); }
  }
  const members=[...g.interpolated.values()];
  g.fields=members.map(v=>`${floatType(v.n)} ${v.name}:TEXCOORD${v.semantic};`).join('\n');
  g.write=members.map(v=>v.code??`o.${v.name}=${v.value};`).join('\n');
  return g.finish();
}

export function displayExpression(assets,display,hdr,ldr,output,input) {
  const g=new Layout(assets,null,display);
  if(hdr && hdr!==input)
    g.hdr=g.emit(hdr,'fragment','vec4','linearColor',[[input,'linearColor','vec4']]);
  if(ldr && ldr!==output)
    g.ldr=g.emit(ldr,'fragment','vec4','encoded',[[output,'encoded','vec4'],[input,'linearColor','vec4']]);
  return g.finish();
}
