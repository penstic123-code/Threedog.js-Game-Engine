// Verify a new project outside the checkout, including the actual CLI and generated instructions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = tempProject('3dog-iteration-');
const read = name => readFileSync(join(root, name), 'utf8');
const write = (name, value) => writeFileSync(join(root, name), value);
const cli = resolve(import.meta.dirname, '../bin/threedog-native.mjs');
function run(args, ok = true) {
  const p = spawnSync(process.execPath, args, { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  if (ok) assert.equal(p.status, 0, p.stderr + p.stdout);
  else assert.ok(p.status > 0, 'expected rejection: ' + args);
  return p;
}
run([cli, '--init', '.']);
const native = ['.threedog/run.mjs', 'native'];
test('portable launcher uses a complete local installation before the original checkout', () => {
  const trial = tempProject('3dog-dispatch-');
  run([cli, '--init', trial]);
  const local = join(trial, 'node_modules/threedog-native');
  mkdirSync(join(local, 'bin'), { recursive: true });
  writeFileSync(join(local, 'package.json'), readFileSync(resolve(import.meta.dirname, '../package.json')));
  const read = () => run([join(trial, native[0]), 'native', '--schema', 'quality.rt']).stdout.trim();
  assert.equal(JSON.parse(read()).default, false, 'a partial installation must fall back');
  writeFileSync(join(local, 'bin/threedog-native.mjs'), 'console.log("local-install")');
  assert.equal(read(), 'local-install');
});
test('portable tools recognize the project and return a runnable local schema command', () => {
  const answer = run(['.threedog/run.mjs', 'tools', 'how', 'advance simulation without rendering']).stdout;
  const line = answer.split(/\r?\n/).find(l => l.includes('--schema engine.step'));
  assert.equal(line, 'node .threedog/run.mjs native --schema engine.step');
  const card = JSON.parse(run(line.split(' ').slice(1)).stdout);
  assert.equal(card.params.render.type, 'boolean');
  const reuse = run(['.threedog/run.mjs', 'tools', 'how', 'reuse a running session']).stdout;
  const sessions = reuse.split(/\r?\n/).find(l => l.endsWith('native --ctl sessions'));
  assert.equal(sessions, 'node .threedog/run.mjs native --ctl sessions');
  assert.deepEqual(JSON.parse(run(sessions.split(' ').slice(1)).stdout), []);
  assert.match(reuse, /native --ctl status/);
  assert.match(reuse, /--schema live/);
  const unsupported = run(['.threedog/run.mjs', 'tools', 'how', '恢复 checkpoint'], false);
  assert.match(unsupported.stdout, /English/);
  assert.doesNotMatch(unsupported.stdout, /Recommended|--schema game/);
  assert.match(read('AGENTS.md'), /只用英文/);
});
const args = [...native, 'main.mjs', '--quality', 'low', '--width', '160', '--height', '90',
  '--frames', '4', '--no-rt', '--no-upscale', '--no-ddgi', '--observe'];
test('starter exposes actual toggle state, supports multi-step evidence and self-compare', () => {
  run([...args, 'starter.json', '--observe-steps', '1,4', '--press', 'KeyF:1']);
  const { samples } = JSON.parse(read('starter.json'));
  assert.deepEqual(samples.map(s => s.record.state.knot?.banded), [false, true]);
  write('same.json', '{}');
  assert.equal(JSON.parse(run([...native, '--compare', 'starter.json', 'starter.json', 'same.json']).stdout).ok, true);
});
test('no observable state: actionable error and no published empty record', () => {
  write('bare.mjs', "import {runGame} from 'threedog-native/core'; await runGame({},()=>{});");
  const bare = args.map(x => x === 'main.mjs' ? 'bare.mjs' : x);
  const r = run([...bare, 'empty.json', '--allow-blank'], false);
  assert.match(r.stderr + r.stdout, /--watch.*describe\.add|describe\.add.*--watch/);
  assert.equal(existsSync(join(root, 'empty.json')), false);
  run([...bare, 'time.json', '--allow-blank', '--watch', 'time']);
  assert.ok(JSON.parse(read('time.json')).state.time);
  run([...bare, 'pixel.json', '--allow-blank', '--pixel', '80,45']);
  const sample = JSON.parse(read('pixel.json'));
  assert.ok(sample.pixel && sample.state.camera);
  run([...native, '--compare', 'pixel.json', 'pixel.json', 'same.json']);
});
test('new project directs brief checks to AI and subjective play to the author', () => {
  const guide = read('AGENTS.md');
  const intro = guide.split('## ')[0];
  assert.match(intro, /必须先发现能力[\s\S]*tools how "[^"]+"[\s\S]*how --browse/);
  assert.match(intro, /schema -- services[\s\S]*允许自写/);
  assert.match(guide, /日常.*(通关|完整流程)/);
  assert.match(guide, /待真人验收/);
  assert.match(guide, /render.*false/);
  const brief = JSON.parse(run([...native, '--handoff', 'main.mjs', '--brief']).stdout);
  assert.match(brief.sessions, /sessions/);
  assert.equal(brief.services, 'node .threedog/run.mjs native --schema services');
  assert.match(JSON.parse(run(brief.services.split(' ').slice(1)).stdout).state, /state:true/);
  assert.ok(brief.invariants.some(s => s.includes('[intent] state:knot')));
  assert.ok(brief.invariants.some(s => s.includes('[preserve] state:knot')));
  write('README.md', '# Workshop\n\n## Lighting goals\n\n## Checks and limits\n');
  const notes = JSON.parse(run([...native, '--handoff', 'main.mjs', '--brief']).stdout);
  assert.equal(notes.revision, brief.revision);
  assert.deepEqual(notes.authorNotes.guides[0].headings[1], { line: 3, title: 'Lighting goals' });
  assert.match(notes.authorNotes.scope, /outside the code revision/);
  assert.match(brief.verify, /--frames 4/);
  assert.match(brief.validation, /human/i);
});
