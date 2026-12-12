#!/usr/bin/env node
// The smallest hand-written first-person walk on 3dog.native: WASD to move, mouse to look (click the window to lock the mouse), Shift to run.
// No camera rig: this file is the whole rule, so every engine name it touches is the real one.
//   node examples/walk-game/main.js                                                  # interactive
//   node examples/walk-game/main.js --headless --frames 90 --press "KeyW:0-60" --shot out/walk.png   # scripted: walks forward 60 frames
import '../../src/register.js';

const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const { runFrames, untilDisposed } = await import('../../src/scripted.js');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const headless = args.includes('--headless');
const frames = opt('--frames') !== null ? Number(opt('--frames')) : null;

const engine = createEngine({ title: '3dog.native walk-game', name: 'walk-game', width: 1280, height: 720, headless, lights: false });

// Scene: a ground, a few boxes to walk past (without them a flat ground would look like a blank frame), a sun.
engine.scene.background = new THREE.Color(0x8fb4d9);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshStandardMaterial({ color: 0x6b8f4e, roughness: 0.9 }));
ground.rotation.x = -Math.PI / 2;
engine.scene.add(ground);
for (let i = 0; i < 8; i++) {
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1 + i % 3, 1), new THREE.MeshStandardMaterial({ color: new THREE.Color().setHSL(i / 8, 0.5, 0.55) }));
  box.position.set((i % 2 ? 3 : -3), 0.5 + (i % 3) / 2, -4 - i * 4);
  engine.scene.add(box);
}
const sun = new THREE.DirectionalLight(0xfff2e0, 3);
sun.position.set(6, 10, 5);
engine.scene.add(sun, new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));

// Input: moveForward / moveBack / moveLeft / moveRight are already bound to WASD and the arrows; only the game's own actions are bound here.
engine.input.bind({ run: ['ShiftLeft'], lock: ['Mouse0'] });

const EYE = 1.7;                       // eye height (m)
let yaw = 0, pitch = 0;                // radians: yaw turns left/right (positive = left), pitch looks up/down
engine.camera.position.set(0, EYE, 0);
engine.camera.rotation.order = 'YXZ'; // yaw first, then pitch: a pitch must not roll the horizon
engine.view.focus.copy(engine.camera.position);

engine.onFixed(dt => {                 // dt is a number here (the fixed step, seconds); engine.time.dt('world') is the same number as a call, scaled by bullet time
  // look: input.look.dx / dy are this frame's mouse pixels, gathered by the device layer. The engine's loop zeroes them when the frame ends, but a fixed step can run
  // several times in one frame (or not at all), so the step that uses them zeroes them itself: no second step turns the view again.
  const { dx, dy } = engine.input.look;
  engine.input.look.dx = engine.input.look.dy = 0;
  const gain = engine.mod.get('look.sensitivity').value();   // radians per pixel, the player's choice (settings menu)
  yaw -= dx * gain;
  pitch = Math.max(-1.5, Math.min(1.5, pitch - dy * gain));

  // move: input.axis is a getter that returns a new { x, y } each time (x right, y forward, length <= 1); read it once. Gamepad sticks arrive through it too.
  const ax = engine.input.axis;
  const speed = (engine.input.down('run') ? 6 : 3.5) * dt;
  const sin = Math.sin(yaw), cos = Math.cos(yaw);
  engine.camera.position.x += (ax.x * cos - ax.y * sin) * speed;
  engine.camera.position.z += (-ax.x * sin - ax.y * cos) * speed;
});

engine.onFrame(() => {
  engine.camera.rotation.set(pitch, yaw, 0);
  engine.view.focus.copy(engine.camera.position);   // the shadow box follows view.focus, not the camera: move it with the player
  // the first click locks the mouse so motion turns the view (a plain drag also turns it)
  if (!headless && engine.input.pressed('lock') && !engine.page.pointerLocked) engine.renderer.domElement.requestPointerLock?.();
});

await engine.start();
if (frames !== null) await runFrames(engine, frames, { press: opt('--press'), shot: opt('--shot') });
else await untilDisposed(engine);
// dispose() ends the engine's window, audio and GPU work; without it the process stays alive after the last frame
await engine.dispose();
