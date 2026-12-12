#!/usr/bin/env node
// The native gamepad goes through 3.x's one path: SDL events -> sdlDevices (a Gamepad-API-shaped pad) -> host.devices.pads -> pollPad (radialStick, pad.deadzone).
// Same stick values must give the same result as 3.x reads them from navigator.getGamepads(): the check feeds one Input the same axes both ways and compares.
// No GPU: the device layer and Input only.
import assert from 'node:assert/strict';
import { sdlDevices } from '../src/input.js';
import { Input } from '../../engine/core/input/Input.js';
import { radialStick } from '../../engine/core/input/inputPad.js';
import { Stacks } from '../../engine/core/ops/stacks.js';

const ac = new AbortController();
const mod = new Stacks({});
const engine = { mod, events: { on: () => ({ remove() {} }), emit() {} }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false }, width: 100, height: 100 };
const sdl = sdlDevices(engine);
const input = new Input(engine, null, { devices: (inp, _canvas, signal) => sdl.attach(inp, signal), pads: () => sdl.pads() });
const near = (a, b) => Math.abs(a - b) < 1e-12;
const axis = (a, v) => sdl.handle({ type: 'padaxis', axis: a, value: v });

assert.equal(sdl.pads(), undefined, 'no pad before SDL says so');
sdl.handle({ type: 'padadded' });
assert.equal(sdl.pads().length, 1);

// 1. the left stick: inside the circle 0, outside it radialStick's rescale, y inverted (up is forward), at the default pad.deadzone 0.2
const ref = { x: 0, y: 0 };
for (const [x, y] of [[0.15, 0.15], [0.19, 0], [0.3, 0], [0.6, 0], [-0.6, 0.8], [1, 1], [0, -1]]) {
  axis(0, x); axis(1, y); input.poll(1 / 60);
  radialStick(x, y, 0.2, ref);
  assert.ok(near(input.padStick.x, ref.x) && near(input.padStick.y, -ref.y), `stick (${x}, ${y}) -> ${input.padStick.x}, ${input.padStick.y}; 3.x reads ${ref.x}, ${-ref.y}`);
}
axis(0, 0.3); axis(1, 0); input.poll(1 / 60);
assert.ok(near(input.padStick.x, 0.125), 'default zone 0.2: 0.3 reads (0.3 - 0.2) / 0.8');

// 2. pad.deadzone is the one setting, read live: raised to 0.4 the same push reads 0
mod('pad.deadzone', { owner: 'test', set: 0.4 });
input.poll(1 / 60);
assert.equal(input.padStick.x, 0, 'pad.deadzone 0.4 swallows a 0.3 push');
mod.get('pad.deadzone').release('test');

// 3. the right stick turns the camera (look), through the same dead zone; buttons and triggers are keys
axis(0, 0); axis(1, 0); axis(2, 1); axis(3, 0);
const before = input.look.dx; input.poll(1 / 60);
assert.ok(input.look.dx > before, 'the right stick looks');
axis(2, 0);
sdl.handle({ type: 'paddown', code: 'PadA' }); axis(4, 0.9);
input.poll(1 / 60);
assert.ok(input.keys.has('PadA') && input.keys.has('PadLT') && !input.keys.has('PadRT'), 'a button and a trigger past half way are held keys');
sdl.handle({ type: 'padup', code: 'PadA' }); axis(4, 0.1);
input.poll(1 / 60);
assert.ok(!input.keys.has('PadA') && !input.keys.has('PadLT'), 'released');

// 4. unplugging lets go of everything, once
axis(0, 1); sdl.handle({ type: 'paddown', code: 'PadB' }); input.poll(1 / 60);
sdl.handle({ type: 'padremoved' }); input.poll(1 / 60);
assert.ok(input.padStick.x === 0 && !input.keys.has('PadB') && sdl.pads() === undefined, 'a removed pad reads nothing');

ac.abort();
console.log('pad-input-check: ok');
