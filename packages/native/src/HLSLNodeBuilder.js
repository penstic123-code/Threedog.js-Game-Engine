// Direct HLSL (SM 6.6, bindless) NodeBuilder for three.js 0.188.0.
// Modeled on three/src/renderers/webgpu/nodes/WGSLNodeBuilder.js, targeting DXC (-T vs_6_6 / ps_6_6 -HV 2021).
import NodeUniformsGroup from 'three/src/renderers/common/nodes/NodeUniformsGroup.js';
import NodeSampler from 'three/src/renderers/common/nodes/NodeSampler.js';
import { NodeSampledTexture } from 'three/src/renderers/common/nodes/NodeSampledTexture.js';
import NodeUniformBuffer from 'three/src/renderers/common/nodes/NodeUniformBuffer.js';
import NodeStorageBuffer from 'three/src/renderers/common/nodes/NodeStorageBuffer.js';
import { NodeBuilder, CodeNode } from 'three/src/nodes/Nodes.js';
import { getCurrentStack, setCurrentStack } from 'three/src/nodes/tsl/TSLBase.js';
import { getAlignmentFromType, getMemoryLengthFromType } from 'three/src/nodes/core/NodeUtils.js';
import ParameterNode from 'three/src/nodes/core/ParameterNode.js';
import ArrayElementNode from 'three/src/nodes/utils/ArrayElementNode.js';
import MemberNode from 'three/src/nodes/utils/MemberNode.js';
import GLSLNodeParser from 'three/src/nodes/parsers/GLSLNodeParser.js';
import { NodeAccess } from 'three/src/nodes/core/constants.js';
import { Compatibility, ShortType, UnsignedShortType } from 'three/src/constants.js';
import { GPUShaderStage } from 'three/src/renderers/webgpu/utils/WebGPUConstants.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { assertSingleThreeMaterial, assertSingleThreeNode, assertSingleThreeObject } from './singleThreeGuard.js';

const STAGE_FLAGS = { vertex: GPUShaderStage.VERTEX, fragment: GPUShaderStage.FRAGMENT, compute: GPUShaderStage.COMPUTE };

const uncov = what => { throw codedError('native-unimplemented', `HLSLNodeBuilder: ${what} not implemented`); };

const HLSL_TYPES = {
  void: 'void',
  float: 'float', int: 'int', uint: 'uint', bool: 'bool', color: 'float3',
  vec2: 'float2', ivec2: 'int2', uvec2: 'uint2', bvec2: 'bool2',
  vec3: 'float3', ivec3: 'int3', uvec3: 'uint3', bvec3: 'bool3',
  vec4: 'float4', ivec4: 'int4', uvec4: 'uint4', bvec4: 'bool4',
  mat2: 'float2x2', mat3: 'float3x3', mat4: 'float4x4',
};

const HLSL_NATIVE_TYPES = new Set(Object.values(HLSL_TYPES));
const HLSL_TO_GLSL = Object.fromEntries(Object.entries(HLSL_TYPES).filter(([k]) => k !== 'color').map(([k, v]) => [v, k]));

class HLSLNodeParser extends GLSLNodeParser {
  parseFunction(source) {
    if (typeof source === 'string' && /^\s*fn\s+/.test(source)) uncov('wgslFn');
    const fn = super.parseFunction(source);
    const nativeType = fn.type;
    if (HLSL_TO_GLSL[fn.type]) {
      fn.type = HLSL_TO_GLSL[fn.type];
      const origGetCode = fn.getCode.bind(fn);
      fn.getCode = (name = fn.name) => {
        const saved = fn.type;
        fn.type = nativeType;
        const out = origGetCode(name);
        fn.type = saved;
        return out;
      };
    }
    for (const inp of fn.inputs) {
      if (HLSL_TO_GLSL[inp.type]) inp.type = HLSL_TO_GLSL[inp.type];
    }
    return fn;
  }
}

// HLSL cbuffer byte size (unpadded end offset within a struct) for each three.js uniform type
const HLSL_CB_SIZE = {
  float: 4, int: 4, uint: 4, bool: 4,
  vec2: 8, ivec2: 8, uvec2: 8, bvec2: 8,
  vec3: 12, ivec3: 12, uvec3: 12, bvec3: 12, color: 12,
  vec4: 16, ivec4: 16, uvec4: 16, bvec4: 16,
  mat2: 16, mat3: 44, mat4: 64, // mat2 emitted as contiguous float2_c0/float2_c1 in _emitUniformStruct
};

const HLSL_METHODS = {
  mix: 'lerp',
  fract: 'frac',
  inversesqrt: 'rsqrt',
  bitfieldReverse: 'reversebits',
  countOneBits: 'countbits',
  countTrailingZeros: 'tsl_ctz',
  countLeadingZeros: 'tsl_clz',
  dFdx: 'ddx',
  dFdy: '-ddy',
  workgroupBarrier: 'GroupMemoryBarrierWithGroupSync',
  storageBarrier: 'DeviceMemoryBarrierWithGroupSync',
  textureBarrier: 'DeviceMemoryBarrierWithGroupSync',
  mod_float: 'tsl_mod_float',
  mod_vec2: 'tsl_mod_vec2',
  mod_vec3: 'tsl_mod_vec3',
  mod_vec4: 'tsl_mod_vec4',
  inverse_mat2: 'tsl_inverse_mat2',
  inverse_mat3: 'tsl_inverse_mat3',
  inverse_mat4: 'tsl_inverse_mat4',
  // WGSL subgroup* = HLSL Wave*（SM 6.0 波内函数；shuffle 系和 quad 系 HLSL 无一一对应，不映射，用到时 DXC 报未知函数）
  subgroupElect: 'WaveIsFirstLane',
  subgroupBallot: 'WaveActiveBallot',
  subgroupAdd: 'WaveActiveSum',
  subgroupExclusiveAdd: 'WavePrefixSum',
  subgroupInclusiveAdd: 'tsl_subgroupInclusiveAdd',
  subgroupMul: 'WaveActiveProduct',
  subgroupExclusiveMul: 'WavePrefixProduct',
  subgroupInclusiveMul: 'tsl_subgroupInclusiveMul',
  subgroupAnd: 'WaveActiveBitAnd',
  subgroupOr: 'WaveActiveBitOr',
  subgroupXor: 'WaveActiveBitXor',
  subgroupMin: 'WaveActiveMin',
  subgroupMax: 'WaveActiveMax',
  subgroupAll: 'WaveActiveAllTrue',
  subgroupAny: 'WaveActiveAnyTrue',
  subgroupBroadcastFirst: 'WaveReadLaneFirst',
  subgroupBroadcast: 'WaveReadLaneAt',
  floatpack_snorm_2x16: 'tsl_pack2x16snorm',
  floatpack_unorm_2x16: 'tsl_pack2x16unorm',
  floatpack_float16_2x16: 'tsl_pack2x16float',
  floatpack_snorm_4x8: 'tsl_pack4x8snorm',
  floatpack_unorm_4x8: 'tsl_pack4x8unorm',
  floatunpack_snorm_2x16: 'tsl_unpack2x16snorm',
  floatunpack_unorm_2x16: 'tsl_unpack2x16unorm',
  floatunpack_float16_2x16: 'tsl_unpack2x16float',
  floatunpack_snorm_4x8: 'tsl_unpack4x8snorm',
  floatunpack_unorm_4x8: 'tsl_unpack4x8unorm',
};

const HLSL_POLYFILL_SRC = {
  // firstbit* returns UINT_MAX for zero. Count all 32 bits, including a signed input's sign bit.
  countTrailingZeros: '#define tsl_ctz(x) min(32u, firstbitlow(asuint(x)))',
  countLeadingZeros: '#define tsl_clz(x) (31u - firstbithigh(asuint(x)))',
  // WGSL pack/unpack*：HLSL 只有 f16tof32 / f32tof16，其余手写（snorm 取符号扩展，pack 四舍五入同 WGSL）
  floatpack_unorm_2x16: 'uint tsl_pack2x16unorm( float2 v ) { uint2 u = (uint2) round( saturate( v ) * 65535.0 ); return u.x | ( u.y << 16 ); }',
  floatpack_snorm_2x16: 'uint tsl_pack2x16snorm( float2 v ) { int2 i = (int2) round( clamp( v, -1.0, 1.0 ) * 32767.0 ); return ( (uint) i.x & 0xFFFFu ) | ( ( (uint) i.y & 0xFFFFu ) << 16 ); }',
  floatpack_float16_2x16: 'uint tsl_pack2x16float( float2 v ) { return f32tof16( v.x ) | ( f32tof16( v.y ) << 16 ); }',
  floatpack_unorm_4x8: 'uint tsl_pack4x8unorm( float4 v ) { uint4 u = (uint4) round( saturate( v ) * 255.0 ); return u.x | ( u.y << 8 ) | ( u.z << 16 ) | ( u.w << 24 ); }',
  floatpack_snorm_4x8: 'uint tsl_pack4x8snorm( float4 v ) { int4 i = (int4) round( clamp( v, -1.0, 1.0 ) * 127.0 ); uint4 u = (uint4) i & 0xFFu; return u.x | ( u.y << 8 ) | ( u.z << 16 ) | ( u.w << 24 ); }',
  floatunpack_unorm_2x16: 'float2 tsl_unpack2x16unorm( uint v ) { return float2( v & 0xFFFFu, v >> 16 ) / 65535.0; }',
  floatunpack_snorm_2x16: 'float2 tsl_unpack2x16snorm( uint v ) { return max( float2( (int) ( v << 16 ) >> 16, (int) v >> 16 ) / 32767.0, -1.0 ); }',
  floatunpack_float16_2x16: 'float2 tsl_unpack2x16float( uint v ) { return float2( f16tof32( v & 0xFFFFu ), f16tof32( v >> 16 ) ); }',
  floatunpack_unorm_4x8: 'float4 tsl_unpack4x8unorm( uint v ) { return float4( v & 0xFFu, ( v >> 8 ) & 0xFFu, ( v >> 16 ) & 0xFFu, v >> 24 ) / 255.0; }',
  floatunpack_snorm_4x8: 'float4 tsl_unpack4x8snorm( uint v ) { return max( float4( (int) ( v << 24 ) >> 24, (int) ( v << 16 ) >> 24, (int) ( v << 8 ) >> 24, (int) v >> 24 ) / 127.0, -1.0 ); }',
  subgroupInclusiveAdd: 'template<typename T> T tsl_subgroupInclusiveAdd( T x ) { return WavePrefixSum( x ) + x; }',
  subgroupInclusiveMul: 'template<typename T> T tsl_subgroupInclusiveMul( T x ) { return WavePrefixProduct( x ) * x; }',
  tsl_xor: 'bool tsl_xor( bool a, bool b ) { return ( a || b ) && !( a && b ); }',
  mod_float: 'float tsl_mod_float( float x, float y ) { return x - y * floor( x / y ); }',
  mod_vec2: 'float2 tsl_mod_vec2( float2 x, float2 y ) { return x - y * floor( x / y ); }',
  mod_vec3: 'float3 tsl_mod_vec3( float3 x, float3 y ) { return x - y * floor( x / y ); }',
  mod_vec4: 'float4 tsl_mod_vec4( float4 x, float4 y ) { return x - y * floor( x / y ); }',
  inverse_mat2: `float2x2 tsl_inverse_mat2( float2x2 m ) {
\tfloat det = m[0][0] * m[1][1] - m[0][1] * m[1][0];
\treturn float2x2( m[1][1], -m[0][1], -m[1][0], m[0][0] ) * ( 1.0 / det );
}`,
  inverse_mat3: `float3x3 tsl_inverse_mat3( float3x3 m ) {
\tfloat a00 = m[0][0], a01 = m[0][1], a02 = m[0][2];
\tfloat a10 = m[1][0], a11 = m[1][1], a12 = m[1][2];
\tfloat a20 = m[2][0], a21 = m[2][1], a22 = m[2][2];
\tfloat b01 = a22 * a11 - a12 * a21;
\tfloat b11 = -a22 * a10 + a12 * a20;
\tfloat b21 = a21 * a10 - a11 * a20;
\tfloat det = a00 * b01 + a01 * b11 + a02 * b21;
\treturn float3x3(
\t\tb01, ( -a22 * a01 + a02 * a21 ), ( a12 * a01 - a02 * a11 ),
\t\tb11, ( a22 * a00 - a02 * a20 ), ( -a12 * a00 + a02 * a10 ),
\t\tb21, ( -a21 * a00 + a01 * a20 ), ( a11 * a00 - a01 * a10 )
\t) * ( 1.0 / det );
}`,
  inverse_mat4: `float4x4 tsl_inverse_mat4( float4x4 m ) {
\tfloat a00 = m[0][0], a01 = m[0][1], a02 = m[0][2], a03 = m[0][3];
\tfloat a10 = m[1][0], a11 = m[1][1], a12 = m[1][2], a13 = m[1][3];
\tfloat a20 = m[2][0], a21 = m[2][1], a22 = m[2][2], a23 = m[2][3];
\tfloat a30 = m[3][0], a31 = m[3][1], a32 = m[3][2], a33 = m[3][3];
\tfloat b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
\tfloat b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
\tfloat b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
\tfloat b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
\tfloat det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
\treturn float4x4(
\t\ta11 * b11 - a12 * b10 + a13 * b09, a02 * b10 - a01 * b11 - a03 * b09, a31 * b05 - a32 * b04 + a33 * b03, a22 * b04 - a21 * b05 - a23 * b03,
\t\ta12 * b08 - a10 * b11 - a13 * b07, a00 * b11 - a02 * b08 + a03 * b07, a32 * b02 - a30 * b05 - a33 * b01, a20 * b05 - a22 * b02 + a23 * b01,
\t\ta10 * b10 - a11 * b08 + a13 * b06, a01 * b08 - a00 * b10 - a03 * b06, a30 * b04 - a31 * b02 + a33 * b00, a21 * b02 - a20 * b04 - a23 * b00,
\t\ta11 * b07 - a10 * b09 - a12 * b06, a00 * b09 - a01 * b07 + a02 * b06, a31 * b01 - a30 * b03 - a32 * b00, a20 * b03 - a21 * b01 + a22 * b00
\t) * ( 1.0 / det );
}`,
};
const HLSL_POLYFILL = {};

// 存储缓冲元素在 HLSL 里的存法，按 WGSL 的布局：vec3 步长 16（NativeBackend 建缓冲时照 three 的规矩把 itemSize 3 补成 4），
// mat3 是三列各补到 4 个分量共 48 字节。矩阵包进结构体：DXC 对裸 RWStructuredBuffer<floatNxN> 不认 row_major。
// STORAGE_ELEM_LAYOUT 是算步长用的等长类型。
const STORAGE_ELEM = {
  float3: 'float4', int3: 'int4', uint3: 'uint4',
  float2x2: '_SB_float2x2', float3x3: '_SB_float3x3', float4x4: '_SB_float4x4',
};
const STORAGE_ELEM_LAYOUT = { float3: 'float4', int3: 'int4', uint3: 'uint4', float3x3: 'float3x4' };

const bidx = slot => `_bidx(${slot}u)`;

// HLSL matrix convention: every HLSL matrix stores the transpose of the GLSL/WGSL matrix (H = M^T).
// #pragma pack_matrix(row_major) makes cbuffer/StructuredBuffer column-major memory load directly as H = M^T,
// floatNxN(c0, c1, ...) constructors and H[col][row] indexing match GLSL natively, and matrix product a*b becomes mul(b, a).
export const HLSL_PREAMBLE = `#pragma pack_matrix(row_major)
struct _SB_float2x2 { float2x2 v; };
struct _SB_float3x3 { float3x4 v; };
// Select the three data lanes explicitly. DXC can index the padded source after an inline matrix cast.
float3x3 _sbUnpack3x3(float3x4 m) { return float3x3(m[0].xyz, m[1].xyz, m[2].xyz); }
float3x4 _sbPack3x3(float3x3 m) { return float3x4(float4(m[0], 0.0), float4(m[1], 0.0), float4(m[2], 0.0)); }
struct _SB_float4x4 { float4x4 v; };
cbuffer _Bindless : register(b0) { uint4 _args0; uint4 _args1; };
uint _bidx(uint s) { StructuredBuffer<uint> _ab = ResourceDescriptorHeap[_args0.x]; return _ab[_args0.y + s]; }
#define _mmul(a, b) mul((b), (a))
#define workgroupBarrier() GroupMemoryBarrierWithGroupSync()
#define storageBarrier() DeviceMemoryBarrierWithGroupSync()
#define textureBarrier() DeviceMemoryBarrierWithGroupSync()
${['float4', 'uint4', 'int4'].map(type => `uint2 tsl_texSize2D(Texture2D<${type}> t, uint lvl) { uint w, h, m; t.GetDimensions(lvl, w, h, m); return uint2(w, h); }
uint2 tsl_texSize2DArray(Texture2DArray<${type}> t, uint lvl) { uint w, h, e, m; t.GetDimensions(lvl, w, h, e, m); return uint2(w, h); }
uint2 tsl_texSizeCube(TextureCube<${type}> t, uint lvl) { uint w, h, m; t.GetDimensions(lvl, w, h, m); return uint2(w, h); }
uint3 tsl_texSize3D(Texture3D<${type}> t, uint lvl) { uint w, h, d, m; t.GetDimensions(lvl, w, h, d, m); return uint3(w, h, d); }
uint2 tsl_texSizeRW2D(RWTexture2D<${type}> t) { uint w, h; t.GetDimensions(w, h); return uint2(w, h); }
uint3 tsl_texSizeRW3D(RWTexture3D<${type}> t) { uint w, h, d; t.GetDimensions(w, h, d); return uint3(w, h, d); }
uint2 tsl_texSizeRW2DArray(RWTexture2DArray<${type}> t) { uint w, h, e; t.GetDimensions(w, h, e); return uint2(w, h); }`).join('\n')}
uint2 tsl_texSize2D(Texture2D<float> t, uint lvl) { uint w, h, m; t.GetDimensions(lvl, w, h, m); return uint2(w, h); }
uint2 tsl_texSize2DArray(Texture2DArray<float> t, uint lvl) { uint w, h, e, m; t.GetDimensions(lvl, w, h, e, m); return uint2(w, h); }
uint2 tsl_texSizeCube(TextureCube<float> t, uint lvl) { uint w, h, m; t.GetDimensions(lvl, w, h, m); return uint2(w, h); }
`;

const HLSL_RESERVED = new Set([
  'sample', 'point', 'line', 'triangle', 'linear', 'centroid', 'nointerpolation', 'noperspective',
  'snorm', 'unorm', 'matrix', 'vector', 'half', 'double', 'string', 'texture', 'sampler', 'cbuffer',
  'tbuffer', 'register', 'packoffset', 'groupshared', 'discard', 'return', 'struct', 'if', 'else',
  'for', 'while', 'do', 'switch', 'case', 'default', 'break', 'continue', 'true', 'false', 'in',
  'out', 'inout', 'uniform', 'static', 'const', 'extern', 'volatile', 'inline', 'precise', 'shared',
  'typedef', 'namespace', 'template', 'typename', 'main', 'output', 'input', 'varyings', 'dx', 'vk',
]);

// 向量/矩阵按运行时下标取分量：WGSL（Dawn/Tint 的越界保护）把下标转 u32 再夹到 n-1，HLSL 里越界是未定义行为，真显卡读到垃圾
// （three 的 DenoiseNode 用 index.mod(4)*2π 当 vec4 下标，取值 0..18）。这里照 WGSL 夹：min((uint)i, n-1)。
// 只管「值是向量/矩阵」的下标，常量下标不夹。不夹的：子类（存储、uniform 数组、引用、workgroup 数组各自的元素节点）、
// 缓冲节点（类型是元素类型，如 vec4 缓冲）、数组（getArrayCount 非 null）。
// 另一件同处的事：存储缓冲的三分量元素存成四分量（STORAGE_ELEM），取元素时一律接 .xyz，读、整写、分量写、下标写都落在前三个分量上
// （赋值目标走 assign 上下文、不经 format，所以只能在这里接）。
// Since r188 storage and ordinary element access share ArrayElementNode. Adapt only the
// indexed expression, leaving redirects, assignment context and output conversions to three.
const storageElement = node => node?.isArrayElementNode && node.node.isStorageBufferNode;
const baseArrayElementGenerate = ArrayElementNode.prototype.generateAccess;
ArrayElementNode.prototype.generateAccess = function (builder) {
  if (builder.isHLSLNodeBuilder !== true) return baseArrayElementGenerate.call(this, builder);
  if (storageElement(this)) {
    const snippet = baseArrayElementGenerate.call(this, builder), type = this.getNodeType(builder);
    if (builder.isVector(type) && builder.getTypeLength(type) === 3) return `${snippet}.xyz`;
    if (!builder.isMatrix(type)) return snippet;
    // Both reads and lvalues address the matrix inside the storage wrapper.
    return type === 'mat3' && !builder.isContextAssign() ? `_sbUnpack3x3(${snippet}.v)` : `${snippet}.v`;
  }
  if (this.constructor !== ArrayElementNode || this.node.isBufferNode) return baseArrayElementGenerate.call(this, builder);
  const column = storageElement(this.node) && builder.isContextAssign() && this.node.getNodeType(builder) === 'mat3' ? '.xyz' : '';
  if (this.indexNode.isConstNode) return baseArrayElementGenerate.call(this, builder) + column;
  const type = this.node.getNodeType(builder);
  const isValueVector = (builder.isVector(type) || builder.isMatrix(type)) && this.node.getArrayCount(builder) === null
    && this.node.getElementType(builder) !== type;
  if (!isValueVector) return baseArrayElementGenerate.call(this, builder);
  const n = builder.isMatrix(type) ? Number(type.slice(-1)) : builder.getTypeLength(type);
  let base = this.node.build(builder);
  // 存储三分量元素的 .xyz 取下标不是左值（DXC 把写落到临时量上），下标改落在四分量本体上；已夹到 2，不会碰补位
  if (storageElement(this.node) && n === 3 && base.endsWith('.xyz')) base = base.slice(0, -4);
  return `${base}[ min( ${this.indexNode.build(builder, 'uint')}, ${n - 1}u ) ]${column}`;
};

// A mat3 member of a struct that lives in a storage buffer is stored as three float4 columns (float3x4, 48 B), the WGSL layout the CPU data follows;
// a plain float3x3 is 36 B and every member after it, and every element after the first, would read shifted data. A read gives the left 3x3 back
// (the same unpacking as a whole-matrix storage element). Writing one member after the struct is built is not supported: DXC refuses the
// assignment, which is loud; build the struct with the new matrix instead.
const baseMemberGenerate = MemberNode.prototype.generate;
MemberNode.prototype.generate = function (builder) {
  const snippet = baseMemberGenerate.call(this, builder);
  if (builder.isHLSLNodeBuilder !== true || this.hasMember(builder) === false || this.getNodeType(builder) !== 'mat3') return snippet;
  return `_sbUnpack3x3(${snippet})`;
};

export default class HLSLNodeBuilder extends NodeBuilder {
  constructor(object, renderer) {
    super(object, renderer, new HLSLNodeParser());
    this.isHLSLNodeBuilder = true;
    // Three restores the queued context and target before creating each builder.
    // Snapshot their agreement before an async build can yield. Attachment count
    // is already part of RenderContext.buildKey. A null target is the canvas.
    this._noColorAttachments = renderer?._currentRenderContext?.textures?.length === 0 &&
      renderer.getRenderTarget?.()?.textures?.length === 0;
    this.samplerNodes = new Set();
    this.uniformGroups = {};
    this.builtins = {};
    this.scopedArrays = new Map();
    this._bindingSlots = new Map();
    this._uniformLoads = [];   // the current stage's uniform loads for the top of main(): getUniforms writes them, _getMainPrelude puts them first
    this.allowEarlyReturns = true;
    this.allowGlobalVariables = true;
  }

  addNode(node) {
    try {
      assertSingleThreeNode(node, 'TSL shader node');
    } catch (err) {
      if (!this._dualThreeError) this._dualThreeError = err;
      throw err;
    }
    return super.addNode(node);
  }

  build() {
    this._dualThreeError = null;
    assertSingleThreeObject(this.object);
    assertSingleThreeMaterial(this.material);
    const prevStack = getCurrentStack();
    try {
      const out = super.build();
      if (this._dualThreeError) throw this._dualThreeError;
      return out;
    } finally {
      if (getCurrentStack() !== prevStack) setCurrentStack(prevStack);
    }
  }

  async buildAsync() {
    this._dualThreeError = null;
    assertSingleThreeObject(this.object);
    assertSingleThreeMaterial(this.material);
    const prevStack = getCurrentStack();
    try {
      const out = await super.buildAsync();
      if (this._dualThreeError) throw this._dualThreeError;
      return out;
    } finally {
      if (getCurrentStack() !== prevStack) setCurrentStack(prevStack);
    }
  }

  // ---- types & constants
  getType(type) {
    if (HLSL_TYPES[type] !== undefined) return HLSL_TYPES[type];
    if (HLSL_NATIVE_TYPES.has(type)) return type;
    for (const stage of Object.keys(this.structs)) {
      if (Array.isArray(this.structs[stage]) && this.structs[stage].some(s => s.name === type)) return type;
    }
    uncov(`type '${type}'`);
  }

  isReservedKeyword(name) { return HLSL_RESERVED.has(name); }
  getOutputStructName() { return 'output'; }
  isFlipY() { return false; }

  isAvailable(name) {
    if (name === 'instance' || name === 'storageBuffer' || name === 'indirectStorageBuffer' || name === 'float32Filterable') return true;
    if (name === 'swizzleAssign' || name === 'clipDistance') return false;
    return false;
  }

  generateConst(type, value = null) {
    if (value === null && HLSL_TYPES[type] !== undefined && type !== 'void') {
      return `((${this.getType(type)})0)`;
    }
    return super.generateConst(type, value);
  }

  generateArray(type, count, values = null) {
    const hlslType = this.getType(type);
    const vals = [];
    for (let i = 0; i < count; i++) {
      const v = values ? values[i] : null;
      vals.push(v ? v.build(this, type) : this.generateConst(type));
    }
    const name = `_arr${this._arrId = (this._arrId || 0) + 1}`;
    this.addLineFlowCode(`const ${hlslType} ${name}[${count}] = { ${vals.join(', ')} }`);
    return name;
  }

  format(snippet, fromType, toType) {
    const f = this.getVectorType(fromType), t = this.getVectorType(toType);
    if (f === t || t === null || this.isReference(t)) return snippet;
    const fl = this.getTypeLength(f), tl = this.getTypeLength(t);
    // HLSL rejects float3(x) for scalar->vector splat; cast ((float3)(x)) works for all vector types
    if (fl === 1 && tl > 1 && tl <= 4) {
      const comp = this.getComponentType(t);
      const inner = f !== comp ? `((${this.getType(comp)})(${snippet}))` : snippet;
      return `((${this.getType(t)})(${inner}))`;
    }
    // HLSL float3x3(m4) flattens row-major instead of taking the upper-left submatrix; C-style cast ((float3x3)(m4)) extracts the submatrix
    if ((t === 'mat3' && f === 'mat4') || (t === 'mat2' && (f === 'mat3' || f === 'mat4'))) {
      return `((${this.getType(t)})(${snippet}))`;
    }
    return super.format(snippet, fromType, toType);
  }

  // ---- operators & methods
  getFunctionOperator(op) {
    if (op === '*') {
      const cur = this.chaining[this.chaining.length - 1];
      if (cur?.isOperatorNode && cur.bNode) {
        const ta = cur.aNode.getNodeType(this), tb = cur.bNode.getNodeType(this);
        if ((this.isMatrix(ta) && !this.isScalar(tb)) || (this.isMatrix(tb) && !this.isScalar(ta))) {
          return '_mmul';
        }
      }
      return null;
    }
    if (op === '^^') { this._include('tsl_xor'); return 'tsl_xor'; }
    return null;
  }

  getFloatPackingMethod(encoding, layout = '2x16') { return this.getMethod(`floatpack_${encoding}_${layout}`); }
  getFloatUnpackingMethod(encoding, layout = '2x16') { return this.getMethod(`floatunpack_${encoding}_${layout}`); }

  getMethod(method, output = null) {
    let m;
    if (output !== null) m = this._getHLSLMethod(`${method}_${output}`);
    if (m === undefined) m = this._getHLSLMethod(method);
    return m || method;
  }

  _getHLSLMethod(name) {
    if (HLSL_POLYFILL_SRC[name] !== undefined) this._include(name);
    return HLSL_METHODS[name];
  }

  _include(name) {
    const node = HLSL_POLYFILL[name] || (HLSL_POLYFILL[name] = new CodeNode(HLSL_POLYFILL_SRC[name]));
    node.build(this);
    this.addInclude(node);
    return node;
  }

  getTernary(condSnippet, ifSnippet, elseSnippet) {
    return `select( ${condSnippet}, ${ifSnippet}, ${elseSnippet} )`;
  }

  getBitcastMethod(type) {
    // HLSL 的 asfloat/asint/asuint 逐分量作用于向量，向量类型按分量类型选
    if (type === 'float' || /^vec[234]$/.test(type)) return 'asfloat';
    if (type === 'int' || /^ivec[234]$/.test(type)) return 'asint';
    if (type === 'uint' || /^uvec[234]$/.test(type)) return 'asuint';
    uncov(`bitcast to '${type}'`);
  }

  // ---- variables & functions
  getVar(type, name, count = null, qualifier = '') {
    const q = qualifier ? qualifier + ' ' : '';
    const t = this.getType(type);
    return count !== null ? `${q}${t} ${name}[${count}]` : `${q}${t} ${name}`;
  }
  generateConstStatement(type, name, count = null) { return `const ${this.getVar(type, name, count)}`; }
  generateVarStatement(type, name, count = null) { return this.getVar(type, name, count); }
  generateLetStatement(type, name, count = null) { return this.getVar(type, name, count); }

  getVars(shaderStage, global = false) {
    const vars = this.vars[shaderStage];
    if (!vars || vars.length === 0) return '';
    const q = global ? 'static' : '';
    const lines = vars.map(v => `${this.getVar(v.type, v.name, v.count, q)};`);
    return global ? lines.join('\n') : `\n\t${lines.join('\n\t')}\n`;
  }

  _safeParamName(name) {
    return this.isReservedKeyword(name) ? `_p_${name}` : name;
  }

  flowShaderNode(shaderNode) {
    const layout = shaderNode.layout;
    const params = layout.inputs.map(input => new ParameterNode(input.type, this._safeParamName(input.name)));
    const inputs = {
      [Symbol.iterator]() {
        let i = 0;
        return { next: () => ({ value: params[i], done: i++ >= params.length }) };
      },
    };
    layout.inputs.forEach((input, i) => { inputs[input.name] = params[i]; });
    shaderNode.layout = null;
    try {
      return this.flowStagesNode(shaderNode.call(inputs), layout.type);
    } finally {
      shaderNode.layout = layout;
    }
  }

  buildFunctionCode(shaderNode) {
    const layout = shaderNode.layout;
    const flowData = this.flowShaderNode(shaderNode);
    const params = layout.inputs.map(inp => `${this.getType(inp.type)} ${this._safeParamName(inp.name)}`);
    let code = `${this.getType(layout.type)} ${layout.name}( ${params.join(', ')} ) {\n${flowData.vars}\n${flowData.code}\n`;
    if (flowData.result) code += `\treturn ${flowData.result};\n`;
    code += '}\n';
    return code;
  }

  generateStruct(type, membersLayout, values = null) {
    const snippet = super.generateStruct(type, membersLayout, values);
    return snippet.startsWith(`${type}(`) ? `_ctor_${snippet}` : snippet;
  }

  // ---- property names
  getPropertyName(node, shaderStage = this.shaderStage) {
    if (node.isNodeVarying === true && node.needsInterpolation === true) {
      return shaderStage === 'vertex' ? `varyings.${node.name}` : `input.${node.name}`;
    }
    if (node.isNodeUniform === true) {
      const { name, type } = node;
      if (type === 'texture' || type === 'cubeTexture' || type === 'cubeDepthTexture' || type === 'texture3D' || type === 'storageTexture') return name;
      if (type === 'buffer') return `_cb_${name}().value`;
      if (type === 'storageBuffer' || type === 'indirectStorageBuffer') return `_sb_${name}`;
      if (this.getVectorType(type) === 'mat2') return `float2x2(_cb_${node.groupNode.name}().${name}_c0, _cb_${node.groupNode.name}().${name}_c1)`;
      return `_cb_${node.groupNode.name}().${name}`;
    }
    return super.getPropertyName(node);
  }

  addLineFlowCode(code, node = null) {
    if (node?.constructor?.type === 'AtomicFunctionNode') {
      code = this._rewriteAtomic(code, node);
    } else if (node?.isAssignNode) {
      const tgt = this.getNodeProperties(node).targetNode;
      const inner = tgt?.isContextNode ? tgt.node : tgt;
      if (storageElement(inner) && inner.getNodeType(this) === 'mat3') {
        // A whole mat3 store fills the padding lane of each column.
        const eq = code.indexOf(' = ');
        if (eq !== -1) code = `${code.slice(0, eq)} = _sbPack3x3(${code.slice(eq + 3).replace(/;\s*$/, '')})`;
      }
    }
    if (code && /\(\s*\)/.test(code)) {
      code = code.replace(/\b(float[234]|int[234]|uint[234]|bool[234]|float[234]x[234])\(\s*\)/g, '(($1)0)');
    }
    return super.addLineFlowCode(code, node);
  }

  _rewriteAtomic(code, node) {
    const m = code.match(/^(?:([^=]+?)\s*=\s*)?(\w+)\(\s*&(.+)\s*\)$/);
    if (!m) uncov(`atomic syntax '${code}'`);
    const [, lhs, fn, argsStr] = m;
    let depth = 0, split = -1;
    for (let i = 0; i < argsStr.length; i++) {
      const c = argsStr[i];
      if (c === '(' || c === '[') depth++;
      else if (c === ')' || c === ']') depth--;
      else if (c === ',' && depth === 0) { split = i; break; }
    }
    const ptr = (split === -1 ? argsStr : argsStr.slice(0, split)).trim();
    const val = split === -1 ? null : argsStr.slice(split + 1).trim();
    const outVar = lhs ? lhs.trim().split(/\s+/).pop() : null;
    const decl = lhs ? `${lhs.trim()}; ` : '';
    const map = { atomicAdd: 'InterlockedAdd', atomicMax: 'InterlockedMax', atomicMin: 'InterlockedMin', atomicAnd: 'InterlockedAnd', atomicOr: 'InterlockedOr', atomicXor: 'InterlockedXor' };
    if (fn === 'atomicLoad') return `${decl}InterlockedOr( ${ptr}, 0, ${outVar} )`;
    if (fn === 'atomicStore') return `{ uint _a; InterlockedExchange( ${ptr}, ${val}, _a ); }`;
    if (fn === 'atomicSub') return outVar ? `${decl}InterlockedAdd( ${ptr}, -(${val}), ${outVar} )` : `InterlockedAdd( ${ptr}, -(${val}) )`;
    const hlslFn = map[fn];
    if (!hlslFn) uncov(`atomic method '${node.method}'`);
    return outVar ? `${decl}${hlslFn}( ${ptr}, ${val}, ${outVar} )` : `${hlslFn}( ${ptr}, ${val} )`;
  }

  getDeclarationName(node) {
    if (node.isNodeUniform === true && node.type === 'buffer') return node.name;
    return super.getDeclarationName(node);
  }

  // ---- builtins
  getBuiltin(semantic, property, type, shaderStage = this.shaderStage) {
    const map = this.builtins[shaderStage] || (this.builtins[shaderStage] = new Map());
    if (!map.has(semantic)) map.set(semantic, { semantic, property, type });
    return property;
  }
  hasBuiltin(semantic, shaderStage = this.shaderStage) {
    return this.builtins[shaderStage] !== undefined && this.builtins[shaderStage].has(semantic);
  }
  getBuiltins(shaderStage) {
    const map = this.builtins[shaderStage];
    if (!map) return '';
    return [...map.values()].map(b => `${b.type} ${b.property} : ${b.semantic};`).join('\n\t');
  }
  getVertexIndex() { return this.shaderStage === 'vertex' ? `input.${this.getBuiltin('SV_VertexID', 'vertexIndex', 'uint', 'attribute')}` : 'vertexIndex'; }
  getInstanceIndex() { return this.shaderStage === 'vertex' ? `( input.${this.getBuiltin('SV_InstanceID', 'instanceIndex', 'uint', 'attribute')} + _args0.z )` : 'instanceIndex'; }
  getFrontFacing() { return `input.${this.getBuiltin('SV_IsFrontFace', 'frontFacing', 'bool', 'fragment')}`; }
  getFragCoord() { return `input.${this.getBuiltin('SV_Position', 'fragCoord', 'float4', 'fragment')}.xy`; }
  getFragDepth() { return `output.${this.getBuiltin('SV_Depth', 'fragDepth', 'float', 'output')}`; }
  getClipDistance() { uncov('clipDistance'); }
  getDrawIndex() { return null; }
  getInvocationLocalIndex() { return 'invocationLocalIndex'; }
  getSubgroupSize() { return 'WaveGetLaneCount()'; }
  getInvocationSubgroupIndex() { return 'WaveGetLaneIndex()'; }
  getSubgroupIndex() { return '( invocationLocalIndex / WaveGetLaneCount() )'; }
  enableDirective() {}
  getDirectives() { return ''; }
  enableSubGroups() {}
  enableClipDistances() { uncov('clipDistances'); }
  enableShaderF16() { uncov('shader-f16'); }
  enableDualSourceBlending() { uncov('dualSourceBlending'); }
  enableHardwareClipping() { uncov('hardwareClipping'); }
  getScopedArray(name, scope, bufferType, bufferCount, isAtomic) {
    if (!this.scopedArrays.has(name)) {
      this.scopedArrays.set(name, { name, scope, bufferType, bufferCount, isAtomic });
    }
    return name;
  }
  getScopedArrays(shaderStage) {
    if (shaderStage !== 'compute' || this.scopedArrays.size === 0) return '';
    const snippets = [];
    for (const { name, scope, bufferType, bufferCount } of this.scopedArrays.values()) {
      const type = this.getType(bufferType);
      const qual = scope === 'workgroup' ? 'groupshared ' : 'static ';
      snippets.push(`${qual}${type} ${name}[ ${bufferCount} ];`);
    }
    return snippets.join('\n');
  }
  /** WGSL 保证 workgroup 变量开头为零（Dawn 会插清零代码），HLSL 的 groupshared 却是未定义值：
   *  依赖“计数从 0 开始”的着色器（如 MeshletDrawingPipeline 剔除里的 workgroup 原子累加）会读到垃圾。这里在 main 开头按线程分摊清零再同步。 */
  _workgroupZeroInit(threads) {
    const lines = [];
    for (const { name, scope, bufferType, bufferCount } of this.scopedArrays.values()) {
      if (scope !== 'workgroup') continue;
      lines.push(`\tfor ( uint _z = invocationLocalIndex; _z < ${bufferCount}u; _z += ${threads}u ) ${name}[ _z ] = (${this.getType(bufferType)})0;`);
    }
    if (lines.length > 0) lines.push('\tGroupMemoryBarrierWithGroupSync();');
    return lines.join('\n');
  }

  // ---- textures
  isSampleCompare(texture) {
    return texture.isDepthTexture === true && texture.compareFunction !== null && this.renderer.hasCompatibility(Compatibility.TEXTURE_COMPARE);
  }
  isUnfilterable(texture) {
    return this.getComponentTypeFromTexture(texture) !== 'float' ||
      this.renderer.backend.utils.getTextureSampleData(texture).primarySamples > 1 ||
      (texture.normalized === true && (texture.type === ShortType || texture.type === UnsignedShortType));
  }

  _isArrayTex(texture) {
    return texture.isArrayTexture === true || texture.isDataArrayTexture === true || texture.isCompressedArrayTexture === true || texture.isStorageArrayTexture === true || (texture.isDepthTexture === true && (texture.image?.depth || 1) > 1);
  }
  _is3DTex(texture) {
    return texture.is3DTexture === true || texture.isData3DTexture === true || texture.isStorage3DTexture === true;
  }
  _uvWithDepth(texture, uvSnippet, depthSnippet) {
    if (depthSnippet) return `float3( ${uvSnippet}, float( ${depthSnippet} ) )`;
    if (this._isArrayTex(texture)) return `float3( ${uvSnippet}, 0.0 )`;
    return uvSnippet;
  }

  generateTexture(texture, textureProperty, uvSnippet, depthSnippet, offsetSnippet, shaderStage = this.shaderStage) {
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    if (this.isUnfilterable(texture)) return this.generateTextureLod(texture, textureProperty, uvSnippet, depthSnippet, offsetSnippet, '0', shaderStage);
    if (shaderStage === 'fragment') return `_tex_${textureProperty}().Sample( _smp_${textureProperty}(), ${uv}${off} )`;
    return `_tex_${textureProperty}().SampleLevel( _smp_${textureProperty}(), ${uv}, 0.0${off} )`;
  }

  generateTextureCompare(texture, textureProperty, uvSnippet, compareSnippet, depthSnippet, offsetSnippet, shaderStage = this.shaderStage) {
    if (shaderStage !== 'fragment') uncov(`generateTextureCompare in ${shaderStage}`);
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    return `_tex_${textureProperty}().SampleCmpLevelZero( _smp_${textureProperty}(), ${uv}, ${compareSnippet}${off} )`;
  }

  generateTextureLevel(texture, textureProperty, uvSnippet, levelSnippet, depthSnippet, offsetSnippet) {
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    return `_tex_${textureProperty}().SampleLevel( _smp_${textureProperty}(), ${uv}, ${levelSnippet}${off} )`;
  }

  generateTextureBias(texture, textureProperty, uvSnippet, biasSnippet, depthSnippet, offsetSnippet, shaderStage = this.shaderStage) {
    if (shaderStage !== 'fragment') uncov('generateTextureBias non-fragment');
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    return `_tex_${textureProperty}().SampleBias( _smp_${textureProperty}(), ${uv}, ${biasSnippet}${off} )`;
  }

  generateTextureGrad(texture, textureProperty, uvSnippet, gradSnippet, depthSnippet, offsetSnippet, shaderStage = this.shaderStage) {
    if (shaderStage !== 'fragment') uncov('generateTextureGrad non-fragment');
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    return `_tex_${textureProperty}().SampleGrad( _smp_${textureProperty}(), ${uv}, ${gradSnippet[0]}, ${gradSnippet[1]}${off} )`;
  }

  // The TSL sampling hook forwards its stage. Load uses explicit levels in every stage.
  generateTextureLod(texture, textureProperty, uvSnippet, depthSnippet, offsetSnippet, levelSnippet = '0u', _shaderStage) {
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    if (this._is3DTex(texture)) {
      const sz = `tsl_texSize3D( _tex_${textureProperty}(), ${levelSnippet} )`;
      return `_tex_${textureProperty}().Load( int4( clamp( int3( floor( ${uvSnippet} * float3( ${sz} ) ) ), int3( 0, 0, 0 ), int3( ${sz} ) - 1 ), int( ${levelSnippet} ) )${off} )`;
    }
    if (this._isArrayTex(texture) || depthSnippet) {
      const sz = `tsl_texSize2DArray( _tex_${textureProperty}(), ${levelSnippet} )`;
      return `_tex_${textureProperty}().Load( int4( clamp( int2( floor( ${uvSnippet} * float2( ${sz} ) ) ), int2( 0, 0 ), int2( ${sz} ) - 1 ), int( ${depthSnippet ?? '0'} ), int( ${levelSnippet} ) )${off} )`;
    }
    const sz = `tsl_texSize2D( _tex_${textureProperty}(), ${levelSnippet} )`;
    return `_tex_${textureProperty}().Load( int3( clamp( int2( floor( ${uvSnippet} * float2( ${sz} ) ) ), int2( 0, 0 ), int2( ${sz} ) - 1 ), int( ${levelSnippet} ) )${off} )`;
  }

  generateTextureLoad(texture, textureProperty, uvIndexSnippet, levelSnippet, depthSnippet, offsetSnippet) {
    const coord = offsetSnippet ? `( ${uvIndexSnippet} + ${offsetSnippet} )` : uvIndexSnippet;
    if (this._is3DTex(texture)) {
      return `_tex_${textureProperty}().Load( int4( ${coord}, int( ${levelSnippet ?? '0'} ) ) )`;
    }
    if (this._isArrayTex(texture) || depthSnippet) {
      return `_tex_${textureProperty}().Load( int4( ${coord}, int( ${depthSnippet ?? '0'} ), int( ${levelSnippet ?? '0'} ) ) )`;
    }
    return `_tex_${textureProperty}().Load( int3( ${coord}, int( ${levelSnippet ?? '0'} ) ) )`;
  }

  generateTextureSize(texture, textureProperty, levelSnippet = '0u') {
    if (texture.isStorageTexture) {
      if (this._is3DTex(texture)) return `tsl_texSizeRW3D( _rw_${textureProperty} )`;
      if (this._isArrayTex(texture)) return `tsl_texSizeRW2DArray( _rw_${textureProperty} )`;
      return `tsl_texSizeRW2D( _rw_${textureProperty} )`;
    }
    if (texture.isCubeTexture) return `tsl_texSizeCube( _tex_${textureProperty}(), ${levelSnippet} )`;
    if (this._is3DTex(texture)) return `tsl_texSize3D( _tex_${textureProperty}(), ${levelSnippet} )`;
    if (this._isArrayTex(texture)) return `tsl_texSize2DArray( _tex_${textureProperty}(), ${levelSnippet} )`;
    return `tsl_texSize2D( _tex_${textureProperty}(), ${levelSnippet} )`;
  }

  generateTextureDimension(texture, textureProperty, levelSnippet = '0u') {
    return this.generateTextureSize(texture, textureProperty, levelSnippet);
  }

  generateTextureGather(texture, textureProperty, uvSnippet, gatherSnippet, depthSnippet, offsetSnippet) {
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    if (texture.isDepthTexture) {
      return `_tex_${textureProperty}().Gather( _smp_${textureProperty}(), ${uv}${off} )`;
    }
    const ch = String(gatherSnippet ?? '0').trim().replace(/[ui]$/, '');
    const fn = ch === '1' ? 'GatherGreen' : ch === '2' ? 'GatherBlue' : ch === '3' ? 'GatherAlpha' : 'GatherRed';
    return `_tex_${textureProperty}().${fn}( _smp_${textureProperty}(), ${uv}${off} )`;
  }

  generateTextureGatherCompare(texture, textureProperty, uvSnippet, compareSnippet, depthSnippet, offsetSnippet) {
    const uv = this._uvWithDepth(texture, uvSnippet, depthSnippet);
    const off = offsetSnippet ? `, ${offsetSnippet}` : '';
    return `_tex_${textureProperty}().GatherCmp( _smp_${textureProperty}(), ${uv}, ${compareSnippet}${off} )`;
  }

  generateTextureStore(texture, textureProperty, uvIndexSnippet, depthSnippet, valueSnippet) {
    if (this._is3DTex(texture)) {
      return `_rw_${textureProperty}[ ${uvIndexSnippet} ] = ${valueSnippet}`;
    }
    if (this._isArrayTex(texture) || depthSnippet) {
      return `_rw_${textureProperty}[ uint3( ${uvIndexSnippet}, uint( ${depthSnippet ?? '0'} ) ) ] = ${valueSnippet}`;
    }
    return `_rw_${textureProperty}[ ${uvIndexSnippet} ] = ${valueSnippet}`;
  }

  generateStorageTextureLoad(texture, textureProperty, uvIndexSnippet, levelSnippet, depthSnippet, offsetSnippet) {
    const coord = offsetSnippet ? `( ${uvIndexSnippet} + ${offsetSnippet} )` : uvIndexSnippet;
    if (this._is3DTex(texture)) {
      return `_rw_${textureProperty}[ ${coord} ]`;
    }
    if (this._isArrayTex(texture) || depthSnippet) {
      return `_rw_${textureProperty}[ uint3( ${coord}, uint( ${depthSnippet ?? '0'} ) ) ]`;
    }
    return `_rw_${textureProperty}[ ${coord} ]`;
  }

  // A texture may be shared by a load and a gather. Register sampling demand by shared identity.
  addSamplerNode(node) { this.samplerNodes.add(node.getSharedNode(this)); }

  // ---- uniform registration (reuses three's NodeUniformsGroup / NodeSampler / NodeSampledTexture)
  getUniformFromNode(node, type, shaderStage, name = null) {
    const uniformNode = super.getUniformFromNode(node, type, shaderStage, name);
    const nodeData = this.getDataFromNode(node, shaderStage, this.globalCache);

    if (nodeData.uniformGPU === undefined) {
      let uniformGPU;
      const group = node.groupNode;
      const groupName = group.name;
      const bindings = this.getBindGroupArray(groupName, shaderStage);

      if (type === 'texture' || type === 'cubeTexture' || type === 'cubeDepthTexture' || type === 'texture3D' || type === 'storageTexture') {
        const isStore = node.isStorageTextureNode === true || type === 'storageTexture';
        const texture = new NodeSampledTexture(uniformNode.name, uniformNode.node, group, isStore ? NodeAccess.WRITE_ONLY : NodeAccess.READ_ONLY);
        texture.store = isStore;
        texture.mipLevel = isStore ? (node.mipLevel || 0) : 0;
        texture.setVisibility(STAGE_FLAGS[shaderStage]);
        const needsSampler = !isStore && (node.value.isCubeTexture === true || !this.isUnfilterable(node.value) || this.samplerNodes.has(node));
        if (needsSampler) {
          const sampler = new NodeSampler(`${uniformNode.name}_sampler`, uniformNode.node, group);
          sampler.setVisibility(STAGE_FLAGS[shaderStage]);
          bindings.push(sampler, texture);
          uniformGPU = [sampler, texture];
        } else {
          bindings.push(texture);
          uniformGPU = [texture];
        }
      } else if (type === 'buffer' || type === 'storageBuffer' || type === 'indirectStorageBuffer') {
        const buffer = type === 'buffer' ? new NodeUniformBuffer(node, group) : new NodeStorageBuffer(node, group);
        buffer.setVisibility(STAGE_FLAGS[shaderStage]);
        bindings.push(buffer);
        uniformGPU = buffer;
      } else {
        let uniformsGroup = this.uniformGroups[groupName];
        if (uniformsGroup === undefined) {
          uniformsGroup = new NodeUniformsGroup(groupName, group);
          uniformsGroup.setVisibility(GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT | GPUShaderStage.COMPUTE);
          this.uniformGroups[groupName] = uniformsGroup;
        }
        if (bindings.indexOf(uniformsGroup) === -1) bindings.push(uniformsGroup);
        uniformGPU = this.getNodeUniform(uniformNode, type);
        if (!uniformsGroup.uniforms.some(u => u.name === uniformGPU.name)) {
          uniformsGroup.addUniform(uniformGPU);
        }
      }

      nodeData.uniformGPU = uniformGPU;
    }

    return uniformNode;
  }

  // ---- shader section generators
  getAttributes(shaderStage) {
    if (shaderStage !== 'vertex') return '';
    const lines = [];
    const builtins = this.getBuiltins('attribute');
    if (builtins) lines.push(builtins);
    const attributes = this.getAttributesArray();
    for (let i = 0; i < attributes.length; i++) {
      const a = attributes[i];
      lines.push(`${this.getType(a.type)} ${a.name} : LOC${i}X;`);
    }
    return `struct _VSIn {\n\t${lines.join('\n\t')}\n};`;
  }

  getVaryings(shaderStage) {
    const lines = [];
    if (shaderStage === 'vertex') {
      lines.push('float4 builtinClipSpace : SV_Position;');
    } else if (shaderStage === 'fragment') {
      const posName = this.hasBuiltin('SV_Position', 'fragment') ? this.builtins.fragment.get('SV_Position').property : 'builtinClipSpace';
      lines.push(`float4 ${posName} : SV_Position;`);
    }
    const varyings = this.varyings;
    const vars = this.vars[shaderStage];
    let idx = 0;
    for (let i = 0; i < varyings.length; i++) {
      const v = varyings[i];
      if (v.needsInterpolation) {
        let interp = '';
        if (v.interpolationType === 'flat' || /^(int|uint|ivec|uvec)/.test(v.type)) interp = 'nointerpolation ';
        else if (v.interpolationType === 'linear') interp = 'noperspective ';
        if (v.interpolationSampling === 'centroid') interp += 'centroid ';
        else if (v.interpolationSampling === 'sample') interp += 'sample ';
        lines.push(`${interp}${this.getType(v.type)} ${v.name} : TEXCOORD${idx++};`);
      } else if (shaderStage === 'vertex' && !vars.includes(v)) {
        vars.push(v);
      }
    }
    const map = this.builtins[shaderStage];
    if (map) {
      for (const b of map.values()) {
        if (shaderStage === 'fragment' && b.semantic === 'SV_Position') continue;
        lines.push(`${b.type} ${b.property} : ${b.semantic};`);
      }
    }
    return `struct VaryingsStruct {\n\t${lines.join('\n\t')}\n};`;
  }

  /** HLSL type of a struct member: a mat3 in a (storage) struct is a float3x4, see MemberNode.prototype.generate above */
  _memberHlslType(type, isOutput) { return !isOutput && type === 'mat3' ? 'float3x4' : this.getType(type); }

  getStructs(shaderStage) {
    const structs = this.structs[shaderStage];
    if (!structs || structs.length === 0) return '';
    return '\n' + structs.map(s => {
      // 非输出结构会进存储缓冲：HLSL 紧凑排布，而 three 的 CPU 数据按 WGSL 对齐排布（vec3 对齐 16、结构整体取最大对齐），
      // 所以按 WGSL 偏移插 float 填充，否则 vec3+vec2 这类结构每个元素都读错位。
      let off = 0, maxAl = 1, pad = 0;
      const members = [];
      for (const m of s.members) {
        const sem = s.output ? ` : SV_Target${m.index}` : '';
        if (!s.output) {
          const al = getAlignmentFromType(m.type);
          maxAl = Math.max(maxAl, al);
          while (off % al) { members.push(`\tfloat _pad${pad++};`); off++; }
          off += getMemoryLengthFromType(m.type);
        }
        members.push(`\t${this._memberHlslType(m.type, s.output)} ${m.name}${sem};`);
      }
      if (!s.output) while (off % maxAl) { members.push(`\tfloat _pad${pad++};`); off++; }
      if (s.output) {
        const b = this.getBuiltins('output');
        if (b) members.push(`\t${b}`);
      }
      let out = `struct ${s.name} {\n${members.join('\n')}\n};`;
      if (!s.output) {
        const ctorParams = s.members.map((m, idx) => `${this.getType(m.type)} _m${idx}`).join(', ');
        const ctorAssign = s.members.map((m, idx) => `_s.${m.name} = ${m.type === 'mat3' ? `_sbPack3x3(_m${idx})` : `_m${idx}`};`).join(' ');
        out += `\n${s.name} _ctor_${s.name}( ${ctorParams} ) { ${s.name} _s; ${ctorAssign} return _s; }`;
      }
      return out;
    }).join('\n\n') + '\n';
  }

  // Emit HLSL struct matching three.js UniformsGroup byte offsets exactly (insert float _padN where HLSL packs tighter than std140/WGSL)
  _emitUniformStruct(groupName, uniformsGroup) {
    void uniformsGroup.byteLength;   // computes u.offset (in floats) on every uniform
    const lines = [];
    let hlslByte = 0, padIdx = 0;
    for (const u of uniformsGroup.uniforms) {
      const vecType = this.getVectorType(u.getType());
      const hlslType = this.getType(vecType);
      const sz = HLSL_CB_SIZE[vecType];
      if (sz === undefined) uncov(`uniform field type '${vecType}'`);
      const targetByte = u.offset * 4;
      // mat2 is packed by three.js as 4 contiguous floats (16 B), while HLSL float2x2 spans two 16 B registers (24 B).
      if (vecType === 'mat2') {
        const rem = hlslByte % 16;
        if (rem !== 0 && rem + 8 > 16) hlslByte += 16 - rem;
        if (hlslByte > targetByte) uncov(`uniform cbuffer offset mismatch in ${groupName}.${u.name} (mat2): HLSL ${hlslByte} > three ${targetByte}`);
        while (hlslByte < targetByte) { lines.push(`\tfloat _pad${padIdx++};`); hlslByte += 4; }
        lines.push(`\tfloat2 ${u.name}_c0;`, `\tfloat2 ${u.name}_c1;`);
        hlslByte = targetByte + 16;
        continue;
      }
      // Align hlslByte to next 16B register if this field would cross a 16B boundary in HLSL
      const rem = hlslByte % 16;
      const isMat = vecType === 'mat3' || vecType === 'mat4';
      const firstRegNeed = isMat ? 16 : sz;
      if (rem !== 0 && rem + firstRegNeed > 16) hlslByte += 16 - rem;
      if (hlslByte > targetByte) uncov(`uniform cbuffer offset mismatch in ${groupName}.${u.name} (${vecType}): HLSL ${hlslByte} > three ${targetByte}`);
      while (hlslByte < targetByte) {
        lines.push(`\tfloat _pad${padIdx++};`);
        hlslByte += 4;
      }
      lines.push(`\t${hlslType} ${u.name};`);
      hlslByte = targetByte + sz;
    }
    return `struct _G_${groupName} {\n${lines.join('\n')}\n};`;
  }

  getUniforms(shaderStage) {
    const uniforms = this.uniforms[shaderStage];
    const decls = [];
    const emittedGroups = new Set();
    // Node code calls an accessor wherever it reads the uniform, often inside branches and loops. WARP removes the device when a constant
    // buffer's heap handle is made inside divergent flow (a per-cascade branch in the fog march), and also when one such handle made at the
    // top of main() is read across a shader's branches and loops (the sky march). So a uniform group is copied whole into a static struct
    // at the top of main(), before any node code, and its handle lives in main()'s first block only. Textures, samplers and uniform arrays
    // cannot be copied: their accessors read a static heap index loaded there, so no argument-buffer read happens in divergent flow.
    this._uniformLoads = [];
    const heapIndices = new Set();
    const heapIndex = slot => {
      if (!heapIndices.has(slot)) {
        heapIndices.add(slot);
        decls.push(`static uint _heap${slot};`);
        this._uniformLoads.push(`\t_heap${slot} = ${bidx(slot)};`);
      }
      return `_heap${slot}`;
    };

    for (const u of uniforms) {
      const nodeData = this.getDataFromNode(u.node, shaderStage, this.globalCache);
      if (u.type === 'texture' || u.type === 'cubeTexture' || u.type === 'cubeDepthTexture' || u.type === 'texture3D' || u.type === 'storageTexture') {
        const isStore = u.node.isStorageTextureNode === true || u.type === 'storageTexture';
        if (isStore) continue; // unpacked as local RWTexture* inside main()
        const [first, second] = nodeData.uniformGPU;
        const texBinding = second ?? first;
        const smpBinding = second ? first : null;
        const tex = u.node.value;
        const comp = this.getComponentTypeFromTexture(tex);
        const texType = u.type === 'cubeDepthTexture' || (tex.isCubeTexture && tex.isDepthTexture)
          ? 'TextureCube<float>'
          : (u.type === 'cubeTexture' || tex.isCubeTexture)
            ? `TextureCube<${comp}4>`
            : (u.type === 'texture3D' || this._is3DTex(tex))
              ? `Texture3D<${comp}4>`
              : this._isArrayTex(tex)
                ? (tex.isDepthTexture ? 'Texture2DArray<float>' : `Texture2DArray<${comp}4>`)
                : tex.isDepthTexture ? 'Texture2D<float>' : `Texture2D<${comp}4>`;
        const texSlot = this._slotOf(texBinding, u.groupNode.name);
        decls.push(`${texType} _tex_${u.name}() { ${texType} t = ResourceDescriptorHeap[${heapIndex(texSlot)}]; return t; }`);
        if (smpBinding) {
          const smpType = this.isSampleCompare(tex) && u.node.isSampleCompare() ? 'SamplerComparisonState' : 'SamplerState';
          const smpSlot = this._slotOf(smpBinding, u.groupNode.name);
          decls.push(`${smpType} _smp_${u.name}() { ${smpType} s = SamplerDescriptorHeap[${heapIndex(smpSlot)}]; return s; }`);
        }
      } else if (u.type === 'buffer') {
        const bufNode = u.node;
        const bufType = this.getType(bufNode.getNodeType(this));
        const slot = this._slotOf(nodeData.uniformGPU, u.groupNode.name);
        decls.push(`struct _B_${u.name} { ${bufType} value[${bufNode.bufferCount}]; };`);
        decls.push(`_B_${u.name} _cb_${u.name}() { ConstantBuffer<_B_${u.name}> c = ResourceDescriptorHeap[${heapIndex(slot)}]; return c; }`);
      } else if (u.type === 'storageBuffer' || u.type === 'indirectStorageBuffer') {
        // Unpacked as a local (RW)StructuredBuffer<T> inside main() to avoid DXC bugs when returning UAV handles from helper functions.
      } else {
        const groupName = u.groupNode.name;
        if (!emittedGroups.has(groupName)) {
          emittedGroups.add(groupName);
          const group = this.uniformGroups[groupName];
          if (group) {
            const slot = this._slotOf(group, groupName);
            decls.push(this._emitUniformStruct(groupName, group));
            decls.push(`static _G_${groupName} _cbv_${groupName};`, `_G_${groupName} _cb_${groupName}() { return _cbv_${groupName}; }`);
            this._uniformLoads.push(`\t{ ConstantBuffer<_G_${groupName}> c = ResourceDescriptorHeap[${bidx(slot)}]; _cbv_${groupName} = c; }`);
          }
        }
      }
    }

    return decls.join('\n');
  }

  // 共享 BindGroup（render 组）会换成别的 builder 建过的同内容 binding 对象；Buffer 类 binding 的名字含全局自增序号，
  // 所以按它背后的节点 id 对应，其余按名字
  _slotKey(groupName, binding) {
    const byNode = binding.isNodeUniformBuffer === true || binding.isNodeStorageBuffer === true;
    return byNode ? `${groupName}\0node${binding.nodeUniform.id}` : `${groupName}\0${binding.name}`;
  }

  _slotOf(binding, groupName) {
    let s = this._bindingSlots.get(binding);
    if (s === undefined) s = this._bindingSlots.get(this._slotKey(groupName, binding));
    if (s === undefined) throw codedError('native-hlsl-binding', `missing binding slot for ${groupName}.${binding.name}`);
    return s;
  }

  // 与 WGSLNodeBuilder.getNodeAccess 相同的规则（WebGPU 不允许顶点 / 片元阶段有可写存储缓冲，片元阶段的原子缓冲除外）
  getNodeAccess(node, shaderStage) {
    if (shaderStage !== 'compute') {
      if (node.isAtomic === true) return shaderStage === 'vertex' ? NodeAccess.READ_ONLY : NodeAccess.READ_WRITE;
      if (shaderStage === 'fragment' && node.isStorageTextureNode === true && node.access === NodeAccess.READ_WRITE) return NodeAccess.READ_WRITE;
      return NodeAccess.READ_ONLY;
    }
    return node.access;
  }

  // HLSL 结构化缓冲里一个元素的字节数（DXC 的紧凑排布）：结构化视图的步长必须等于它
  _hlslByteSize(hlslType) {
    const m = /^(float|int|uint|bool)([234])?(?:x([234]))?$/.exec(hlslType);
    if (m) return 4 * (m[2] ? +m[2] : 1) * (m[3] ? +m[3] : 1);
    for (const stage of Object.keys(this.structs)) {
      const st = Array.isArray(this.structs[stage]) && this.structs[stage].find(x => x.name === hlslType);
      if (!st) continue;
      // 与 getStructs 插填充的规则一致：按 WGSL 偏移补 float，再加各成员的 HLSL 大小
      let off = 0, maxAl = 1, bytes = 0;
      for (const mem of st.members) {
        const al = getAlignmentFromType(mem.type);
        maxAl = Math.max(maxAl, al);
        while (off % al) { off++; bytes += 4; }
        off += getMemoryLengthFromType(mem.type);
        bytes += this._hlslByteSize(this._memberHlslType(mem.type, false));
      }
      while (off % maxAl) { off++; bytes += 4; }
      return bytes;
    }
    uncov(`storage element type '${hlslType}'`);
  }

  storageLayout(node) {
    const type=this.getType(node.getNodeType(this));
    return { elemType:STORAGE_ELEM[type]??type, elemStride:this._hlslByteSize(STORAGE_ELEM_LAYOUT[type]??type) };
  }

  /** The first lines of main(): the uniform loads (getUniforms says why) and the storage buffers and textures as locals */
  _getMainPrelude(shaderStage) {
    const lines = [...this._uniformLoads];
    for (const u of this.uniforms[shaderStage]) {
      if (u.type === 'storageBuffer' || u.type === 'indirectStorageBuffer') {
        const nodeData = this.getDataFromNode(u.node, shaderStage, this.globalCache);
        const {elemType,elemStride}=this.storageLayout(u.node);
        const slot = this._slotOf(nodeData.uniformGPU, u.groupNode.name);
        // 与 WGSL 的 var<storage, read> / read_write 一一对应：只读走 SRV（StructuredBuffer），读写走 UAV。
        // 绑定对象上记下读写方式和元素字节数，NativeBackend 按这两项挑（或建）存储缓冲的视图
        const readOnly = this.getNodeAccess(u.node, shaderStage) === NodeAccess.READ_ONLY;
        const binding = nodeData.uniformGPU;
        binding.readOnly = readOnly;
        binding.elemStride = elemStride;
        lines.push(`\t${readOnly ? 'StructuredBuffer' : 'RWStructuredBuffer'}<${elemType}> _sb_${u.name} = ResourceDescriptorHeap[${bidx(slot)}];`);
      } else if (u.type === 'storageTexture' || u.node.isStorageTextureNode === true) {
        const nodeData = this.getDataFromNode(u.node, shaderStage, this.globalCache);
        const [first, second] = nodeData.uniformGPU;
        const texBinding = second ?? first;
        const tex = u.node.value;
        const comp = this.getComponentTypeFromTexture(tex);
        const rwType = this._is3DTex(tex) ? `RWTexture3D<${comp}4>` : this._isArrayTex(tex) ? `RWTexture2DArray<${comp}4>` : `RWTexture2D<${comp}4>`;
        const slot = this._slotOf(texBinding, u.groupNode.name);
        // compute 里只读的存储贴图（WGSL 的 read 访问）：NativeBackend 给它只读的 UAV 视图，图在连续只读之间不放 UAV 屏障。
        // render pass 里各 draw 的用途合到 pass 开头一次放，不需要分
        texBinding.readOnly = shaderStage === 'compute' && this.getNodeAccess(u.node, shaderStage) === NodeAccess.READ_ONLY;
        lines.push(`\t${rwType} _rw_${u.name} = ResourceDescriptorHeap[${bidx(slot)}];`);
      }
    }
    return lines.join('\n');
  }

  buildCode() {
    const isCompute = this.material === null;
    const shadersData = isCompute ? { compute: {} } : { fragment: {}, vertex: {} };
    this.sortBindingGroups();

    // Assign flat SM 6.6 argument-buffer slot indices in the exact order NativeBackend flattens bindings
    this._bindingSlots.clear();
    let flatSlot = 0;
    for (const group of this.getBindings()) {
      for (const binding of group.bindings) {
        this._bindingSlots.set(binding, flatSlot);
        this._bindingSlots.set(this._slotKey(group.name, binding), flatSlot);
        flatSlot++;
      }
    }
    this._slotCount = flatSlot;   // the first slot after the shader's own bindings: an indirect dispatch puts its argument buffer there (_getHLSLComputeCode)

    for (const shaderStage in shadersData) {
      this.shaderStage = shaderStage;
      const stageData = shadersData[shaderStage];
      stageData.uniforms = this.getUniforms(shaderStage);
      stageData.prelude = this._getMainPrelude(shaderStage);
      stageData.attributes = this.getAttributes(shaderStage);
      stageData.varyings = shaderStage === 'compute' ? '' : this.getVaryings(shaderStage);
      stageData.structs = this.getStructs(shaderStage);
      stageData.vars = this.getVars(shaderStage, true);
      stageData.scopedArrays = this.getScopedArrays(shaderStage);
      stageData.codes = this.getCodes(shaderStage);

      let flow = '// code\n\n' + this.flowCode[shaderStage];
      const flowNodes = this.flowNodes[shaderStage];
      const mainNode = flowNodes[flowNodes.length - 1];
      const outputNode = mainNode.outputNode;
      const isOutputStruct = outputNode !== undefined && outputNode.isOutputStructNode === true;

      for (const node of flowNodes) {
        const flowSlotData = this.getFlowData(node);
        if (node.name) flow += `\n\t// flow -> ${node.name}\n`;
        flow += `${flowSlotData.code}\n\t`;
        if (node === mainNode && shaderStage !== 'compute') {
          flow += '// result\n\n\t';
          if (shaderStage === 'vertex') {
            flow += `varyings.builtinClipSpace = ${flowSlotData.result};`;
          } else if (isOutputStruct) {
            stageData.returnType = outputNode.getNodeType(this);
            stageData.structs += `\nstatic ${stageData.returnType} output;`;
            flow += `return ${flowSlotData.result};`;
          } else {
            const b = this.getBuiltins('output');
            const color = !this._noColorAttachments || this.material.alphaToCoverage === true;
            const type = this.getType(this.getOutputType());
            const fields = color ? `${type} color : SV_Target0;${b ? '\n\t' + b : ''}` : b;
            stageData.returnType = fields ? 'OutputStruct' : 'void';
            if (fields) stageData.structs += `\nstruct OutputStruct {\n\t${fields}\n};\nstatic OutputStruct output;`;
            // Even the final expression can have side effects. Keep evaluating it
            // and let DXC eliminate only dead arithmetic on depth-only passes.
            const dst = color ? 'output.color' : `${type} _unusedColor`;
            flow += `${dst} = ${this.format(flowSlotData.result, mainNode.getNodeType(this), this.getOutputType())};`;
            if (fields) flow += '\n\n\treturn output;';
          }
        }
      }
      stageData.flow = flow;
    }

    this.shaderStage = null;
    if (isCompute) {
      this.computeShader = this._getHLSLComputeCode(shadersData.compute, this.compute.workgroupSize);
    } else {
      this.vertexShader = this._getHLSLVertexCode(shadersData.vertex);
      this.fragmentShader = this._getHLSLFragmentCode(shadersData.fragment);
    }
  }

  _getHLSLComputeCode(d, workgroupSize) {
    const wx = workgroupSize?.[0] || 64, wy = workgroupSize?.[1] || 1, wz = workgroupSize?.[2] || 1;
    return `${this.getSignature()}
${HLSL_PREAMBLE}
// structs
${d.structs}
// uniforms
${d.uniforms}
// system
static uint instanceIndex;
// vars
${d.vars}
${d.scopedArrays}
// codes
${d.codes}
[numthreads( ${wx}, ${wy}, ${wz} )]
void main( uint3 globalId : SV_DispatchThreadID, uint3 workgroupId : SV_GroupID, uint3 localId : SV_GroupThreadID, uint invocationLocalIndex : SV_GroupIndex ) {
${d.prelude}
${this._workgroupZeroInit(wx * wy * wz)}
\tuint3 numWorkgroups = _args1.xyz;
\t// an indirect dispatch has no counts in the push constants (NativeBackend.compute sends 0,0,0, which a direct dispatch never runs with): they are the first three
\t// words of the argument buffer, whose read-only view sits in the slot after this shader's own bindings
\tif ( numWorkgroups.x == 0u ) { StructuredBuffer<uint> _indirectArgs = ResourceDescriptorHeap[${bidx(this._slotCount)}]; numWorkgroups = uint3( _indirectArgs[0], _indirectArgs[1], _indirectArgs[2] ); }
\tinstanceIndex = globalId.x + globalId.y * ( ${wx}u * numWorkgroups.x ) + globalId.z * ( ${wx}u * numWorkgroups.x ) * ( ${wy}u * numWorkgroups.y );
\t${d.flow}
}
`;
  }

  /** The part of a vertex and a fragment shader that is the same: signature, preamble, structs, uniforms (the rest of each follows in its own template) */
  _hlslHead(d) { return `${this.getSignature()}\n${HLSL_PREAMBLE}\n// structs\n${d.structs}\n// uniforms\n${d.uniforms}`; }
  /** The vars, scoped arrays and node code that both stages emit before main() */
  _hlslBody(d) { return `// vars\n${d.vars}\n${d.scopedArrays}\n// codes\n${d.codes}`; }

  _getHLSLVertexCode(d) {
    // Unpack vertex attributes from input struct into locals matching attribute.name so node expressions work unmodified
    const unpack = this.getAttributesArray().map(a => `\t${this.getType(a.type)} ${a.name} = input.${a.name};`).join('\n');
    return `${this._hlslHead(d)}
// inputs & varyings
${d.attributes}
${d.varyings}
static VaryingsStruct varyings;
${this._hlslBody(d)}
VaryingsStruct main( _VSIn input ) {
${d.prelude}
${unpack}
\t${d.flow}
\treturn varyings;
}
`;
  }

  _getHLSLFragmentCode(d) {
    return `${this._hlslHead(d)}
// varyings
${d.varyings}
${this._hlslBody(d)}
${d.returnType} main( VaryingsStruct input ) {
${d.prelude}
\t${d.flow}
}
`;
  }
}
