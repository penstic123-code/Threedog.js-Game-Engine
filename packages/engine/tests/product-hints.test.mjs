import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorInfo } from '../core/base/errorHints.js';

const fix = code => errorInfo({ code }).fix;

test('Native feature errors point at the shipped Native project tools', () => {
  assert.match(fix('native-unimplemented'), /schema -- services/);
  assert.doesNotMatch(fix('native-unimplemented'), /WebGPU|docs\/plans/);
});

test('Native graphics hints use presets and explicitly disable the ray path when RR is unavailable', () => {
  assert.match(fix('native-quality-option'), /preset/);
  for (const code of ['native-dlss-rr-unsupported', 'native-raytracing-unsupported']) {
    assert.match(fix(code), /rt: false/);
  }
});

test('save errors cover both provider operations and distinguish host storage', () => {
  assert.match(fix('save-provider-changed'), /save or load/);
  for (const code of ['save-write', 'save-files-disabled']) {
    assert.match(fix(code), /Native/);
    assert.match(fix(code), /IndexedDB/);
  }
});
