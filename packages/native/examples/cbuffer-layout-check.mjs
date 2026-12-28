#!/usr/bin/env node
// Regression check: HLSLNodeBuilder uniform cbuffer packing matches three.js UniformsGroup offsets,
// including mat2 (16 contiguous bytes as float2_c0/float2_c1 instead of 24-byte HLSL float2x2).
import assert from 'node:assert/strict';
import '../src/register.js';
const { default: HLSLNodeBuilder } = await import('../src/HLSLNodeBuilder.js');

const { Matrix2, Vector3 } = await import('three');
const { NumberUniform, Vector3Uniform, Matrix2Uniform } = await import('three/src/renderers/common/Uniform.js');
const { default: UniformsGroup } = await import('three/src/renderers/common/UniformsGroup.js');

const builder = Object.create(HLSLNodeBuilder.prototype);
builder.getVectorType = t => t;
builder.getType = t => ({ float: 'float', vec2: 'float2', vec3: 'float3', vec4: 'float4', mat2: 'float2x2', mat3: 'float3x3', mat4: 'float4x4' }[t] ?? t);

const g = new UniformsGroup('test');
const uA = new NumberUniform('a', 1);
const uM = new Matrix2Uniform('m', new Matrix2());
const uB = new NumberUniform('b', 2);
const uV = new Vector3Uniform('v', new Vector3(3, 4, 5));
for (const u of [uA, uM, uB, uV]) {
  u.getType = () => (u === uA || u === uB ? 'float' : u === uM ? 'mat2' : 'vec3');
  g.addUniform(u);
}

const struct = builder._emitUniformStruct('test', g);
assert.ok(struct.includes('float2 m_c0;'), `expected m_c0 in:\n${struct}`);
assert.ok(struct.includes('float2 m_c1;'), `expected m_c1 in:\n${struct}`);
assert.ok(!struct.includes('float2x2 m;'), `must not emit 24-byte float2x2 in:\n${struct}`);
assert.equal(uA.offset * 4, 0);
assert.equal(uM.offset * 4, 16);
assert.equal(uB.offset * 4, 32);

// Verify mat2 read expression reassembles row-major float2x2 from m_c0/m_c1.
const expr = builder.getPropertyName({ isNodeUniform: true, name: 'm', type: 'mat2', groupNode: { name: 'test' } });
assert.equal(expr, 'float2x2(_cb_test().m_c0, _cb_test().m_c1)');

console.log('[cbuffer-layout-check] PASS');
