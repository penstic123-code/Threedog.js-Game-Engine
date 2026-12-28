#!/usr/bin/env node
// Minimal playable 3dog.native demo: WASD move, Space jump, B spawn box, E play procedural wav, F5 save / F9 load.
// Headless / automated run:
//   node examples/cube-game/main.js --play --frames 120 --press "KeyD:0-60" --shot out/cube-game.png [--headless] [--warp]
// Frame generation on the quality pipeline: node examples/cube-game/main.js --play --fg 2 --quality high --frames 600 [--frame-stats]
import '../../src/register.js';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { writePng } from '../../src/png.js';

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const opt = name => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

const headless = flag('--headless');
const warp = flag('--warp');
const dev = flag('--dev');
const frames = opt('--frames') !== null ? Number(opt('--frames')) : null;
const seconds = opt('--seconds') !== null ? Number(opt('--seconds')) : null;
const fgOpt = opt('--fg');
const wantFg = flag('--fg') && !['off', '0', '1'].includes(fgOpt);
if (wantFg && fgOpt !== 'max' && !(Number.isSafeInteger(Number(fgOpt)) && Number(fgOpt) >= 2)) {
  throw new Error('Use --fg off, max or a frame count of at least 2');
}
if (wantFg && headless) throw new Error('--fg requires a window');
const qualityOpt = opt('--quality');   // auto | low | medium | high | ultra（默认 auto）
const press = opt('--press');
const shot = opt('--shot');

/** Write a short 440Hz sine-wave PCM WAV file for engine.audio.play. */
function writeBeepWav(filePath, freq = 440, seconds = 0.2, sampleRate = 44100) {
  const count = Math.floor(seconds * sampleRate);
  const dataSize = count * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);           // PCM
  buf.writeUInt16LE(1, 22);           // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / 200, (count - i) / 400);
    const s = Math.sin(2 * Math.PI * freq * t) * 0.4 * env;
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, buf);
}

const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const { runFrames, untilDisposed } = await import('../../src/scripted.js');
// --quality off：游戏自己画（createEngine 的 draw）一条只有场景 pass 的管线，帧生成从这个 pass 取深度和速度（对照画质管线用）。
// draw 只在画帧时才调用，所以管线可以在 engine 建好之后（有了 engine.scene / camera）再搭
let ownPass = null, ownPipeline = null;
const engine = createEngine({
  lights: false,
  tools: true, data: true, state: true, actions: true, audio: {},
  saveDir: opt('--save-dir') ?? undefined,
  title: '3dog.native cube-game',
  name: 'cube-game',
  width: 1280,
  height: 720,
  headless,
  warp,
  frameGen: wantFg,
  vsync: (seconds !== null || wantFg) ? false : undefined,
  dev,
  ui: { title: { title: '3dog.native cube-game' } },
  ...(qualityOpt === 'off' ? { draw: () => ownPipeline.render() } : qualityOpt ? { quality: qualityOpt } : {}),
});
if (qualityOpt === 'off') {
  const { default: RenderPipeline } = await import('three/src/renderers/common/RenderPipeline.js');
  const { pass, mrt, output, velocity } = await import('three/tsl');
  ownPipeline = new RenderPipeline(engine.renderer);
  ownPass = pass(engine.scene, engine.camera);
  ownPass.setMRT(mrt({ output, velocity }));
  ownPipeline.outputNode = ownPass.getTextureNode('output');
}
engine.renderer.shadowMap.enabled = true;

// Scene setup (before engine.start() so Quality compiles shaders and session._capture() records the baseline).
engine.scene.background = new THREE.Color(0x8fb4d9);
engine.camera.position.set(0, 6, 11);
engine.camera.lookAt(0, 0.5, 0);

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(24, 24),
  new THREE.MeshStandardMaterial({ color: 0x6b8f4e, roughness: 0.9, metalness: 0 }),
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
engine.scene.add(ground);

// Ensure default cube texture PNG exists in assets/ for asset hot reload.
const gameDir = import.meta.dirname;
const cubePngPath = resolve(gameDir, 'assets/cube.png');
if (!existsSync(cubePngPath)) {
  const w = 16, h = 16, rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 217; rgba[i * 4 + 1] = 75; rgba[i * 4 + 2] = 61; rgba[i * 4 + 3] = 255;
  }
  writePng(cubePngPath, rgba, w, h);
}

engine.cubeTexture = await engine.hot.loadTexture(cubePngPath);
const cubeMat = await engine.hot.loadMaterial(resolve(gameDir, 'materials/cubeMaterial.js'));
const cube = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), cubeMat);
cube.castShadow = true;
engine.scene.add(cube);

const sun = new THREE.DirectionalLight(0xfff2e0, 3);
sun.position.set(6, 10, 5);
sun.castShadow = true;
engine.scene.add(sun);
engine.scene.add(new THREE.HemisphereLight(0xbcd6ff, 0x4a5a3a, 1));

// Data-core components & systems (loaded via install(engine) convention + watched for hot reload)
await engine.hot.loadModule(resolve(gameDir, 'systems/movement.js'));
const player = engine.data.spawn({
  Position: { x: 0, y: 0.5, z: 0 },
  Velocity: { x: 0, y: 0, z: 0 },
});
cube.position.set(0, 0.5, 0);

// Input bindings (moveForward/Back/Left/Right come from default WASD/Arrows)
engine.input.bind({
  jump: ['Space', 'PadA'],
  beep: ['KeyE', 'PadX'],
  quickSave: ['F5'],
  quickLoad: ['F9'],
  spawnBox: ['KeyB'],
});

const wavPath = resolve(import.meta.dirname, '../../out/beep.wav');
let wavReady = false;
const speed = 4.5;
const gravity = 18;
const jumpSpeed = 7;

engine.cube = {
  get position() {
    const pos = engine.data.columns.Position;
    return { x: pos.x[player], y: pos.y[player], z: pos.z[player] };
  },
  get state() {
    const pos = engine.data.columns.Position;
    return pos.y[player] <= 0.51 ? 'idle' : 'jump';
  },
};
// what `threedog describe cube.x` and the session test read: the cube's place and state
// Non-player rows in this demo are stationary boxes. Rebuild their views only
// when saved data is replaced, and borrow the player's geometry and material.
const boxes = new THREE.Group();
engine.scene.add(boxes);
function showBox(id) {
  const pos = engine.data.columns.Position;
  const box = new THREE.Mesh(cube.geometry, cube.material);
  box.castShadow = true;
  box.position.set(pos.x[id], pos.y[id], pos.z[id]);
  boxes.add(box);
}
engine.events.on('state:replaced', () => {
  boxes.clear();
  const { mask, highWater } = engine.data;
  for (let id = 0; id < highWater; id++) if (id !== player && mask[id]) showBox(id);
});
engine.describe.add('cube', () => ({ ...engine.cube.position, state: engine.cube.state, boxes: boxes.children.length }));

let hudStatus = '';
let lastHudKey = '';
let pauseHold = null;
const syncHud = () => {
  const pos = engine.data.columns.Position;
  const x = pos.x[player], y = pos.y[player], z = pos.z[player];
  const key = `${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(2)}|${hudStatus}`;
  if (key !== lastHudKey) {
    lastHudKey = key;
    engine.ui.send({ type: 'state', x, y, z, status: hudStatus });
  }
};
const sendTitleState = () => {
  engine.ui.send({ type: 'title:state', hasSaves: engine.saves.list().length > 0 });
};
const openPause = () => {
  if (pauseHold) return;
  const fz = engine.time.freeze('pause');
  engine.ui.send({ type: 'ui:open', name: 'pause' });
  const h = {
    remove() {
      if (pauseHold !== h) return;
      pauseHold = null;
      engine.ui.send({ type: 'ui:close', name: 'pause' });
      fz.remove();
    },
  };
  pauseHold = engine.session.track(h);
};

engine.events.on('session:start', () => { hudStatus = ''; });
engine.events.on('ui:open', name => {
  engine.ui.send({ type: 'ui:open', name });
  if (name === 'title') sendTitleState();
});
engine.events.on('ui:close', name => { engine.ui.send({ type: 'ui:close', name }); });
engine.ui.on(msg => {
  if (msg?.type === 'hud-ready') {
    console.log('[cube-game] HUD ready');
    if (engine.ui.isOpen('title')) {
      engine.ui.send({ type: 'ui:open', name: 'title' });
      sendTitleState();
    } else if (pauseHold) {
      engine.ui.send({ type: 'ui:open', name: 'pause' });
    }
    lastHudKey = '';
    syncHud();
  } else if (msg?.type === 'title:new') {
    engine.session.newGame();
  } else if (msg?.type === 'title:continue') {
    if (engine.saves.list().length) engine.session.load(engine.saves.list()[0].slot);
  } else if (msg?.type === 'pause:resume') {
    pauseHold?.remove();
  } else if (msg?.type === 'pause:quit') {
    engine.session.quit();
  }
});

let fgStart = null;
let benchStartMs = 0;
let benchStartRender = 0;
let stopTimer = null;
let stopRun;   // ends the live run below (the --seconds timer, SIGINT / SIGTERM); the window closing ends it too
const stopped = new Promise(resolve => { stopRun = resolve; });
let benchStarted = false;
const WARMUP_FRAMES = opt('--warmup') !== null ? Number(opt('--warmup')) : 5;   // 计时从第几帧开始：画质管线头几十帧在编译着色器，测稳态要跳过

engine.onFixed(dt => {
  const pos = engine.data.columns.Position;
  const vel = engine.data.columns.Velocity;
  const ax = engine.input.axis;
  vel.x[player] = ax.x * speed;
  vel.z[player] = -ax.y * speed;

  if (pos.y[player] <= 0.501 && vel.y[player] <= 0) {
    pos.y[player] = 0.5;
    vel.y[player] = 0;
    if (engine.input.pressed('jump')) vel.y[player] = jumpSpeed;
  } else {
    vel.y[player] -= gravity * dt;
  }

  if (engine.input.pressed('beep')) {
    if (!wavReady) { writeBeepWav(wavPath); wavReady = true; }
    engine.audio.play(wavPath, { volume: 0.5, loop: false }).catch(() => {});
    hudStatus = '已播放音效';
    console.log('[cube-game] played', wavPath);
  }

  if (engine.input.pressed('quickSave')) {
    engine.saves.save('quick').then(ok => {
      if (ok) {
        hudStatus = 'F5 已存档';
        console.log('[cube-game] saved quick');
      }
    });
  }

  if (engine.input.pressed('quickLoad')) {
    engine.saves.load('quick').then(ok => {
      if (ok) {
        hudStatus = 'F9 已读档';
        console.log('[cube-game] loaded quick');
      }
    });
  }

  if (engine.input.pressed('spawnBox')) {
    if (engine.data.count >= engine.data.capacity) {
      hudStatus = '箱子已达上限';
    } else {
      const n = boxes.children.length;
      const position = { x: (n % 8 - 3.5) * 1.25, y: 0.5 + Math.floor(n / 64), z: 2 - (Math.floor(n / 8) % 8) * 1.25 };
      showBox(engine.data.spawn({ Position: position, Velocity: { x: 0, y: 0, z: 0 } }));
      hudStatus = '箱子 ' + boxes.children.length;
    }
  }
});

engine.onFrame(() => {
  if (!benchStarted && engine.renderCount >= WARMUP_FRAMES) {
    benchStarted = true;
    fgStart = engine.frameGen.describe();
    benchStartMs = performance.now();
    benchStartRender = engine.renderCount;
    if (seconds !== null && seconds > 0) {
      stopTimer = setTimeout(stopRun, seconds * 1000);
    }
  }

  if (engine.ui.isOpen('title')) {
    if (engine.input.pressedRaw('confirm')) {
      engine.session.newGame();
    } else if (engine.input.justPressed.has('KeyC') && engine.saves.list().length) {
      engine.session.load(engine.saves.list()[0].slot);
    }
  } else if (pauseHold) {
    if (engine.input.pressedRaw('cancel')) {
      pauseHold.remove();
    } else if (engine.input.justPressed.has('KeyQ')) {
      engine.session.quit();
    }
  } else if (engine.session.playing && engine.input.pressedRaw('cancel')) {
    openPause();
  }

  const pos = engine.data.columns.Position;
  if (seconds !== null) {
    // Gentle cube motion during timed benchmark so DLSS-G has real motion vectors
    cube.rotation.y = engine.time.now('real') * 1.2;
  }
  cube.position.set(pos.x[player], pos.y[player], pos.z[player]);
  syncHud();
});

await engine.start();
if (wantFg) {
  try {
    const frames = fgOpt === 'max' ? engine.frameGen.describe({ probe: true }).maxFrames : Number(fgOpt);
    engine.frameGen.enable({ frames, scenePass: ownPass });
  } catch (error) {
    await engine.dispose();
    throw error;
  }
}
if (dev) {
  process.on('SIGINT', stopRun);
  process.on('SIGTERM', stopRun);
}
if (!headless || frames === null) {
  engine.hot.watch(resolve(gameDir, 'systems'));
  engine.hot.watch(resolve(gameDir, 'materials'));
  engine.hot.watch(resolve(gameDir, 'assets'));
}
// Load WebView2 overlay after start() opens the window.
engine.ui.load(resolve(import.meta.dirname, 'hud.html'));

if (frames !== null) await runFrames(engine, frames, { press, shot });
else {
  await Promise.race([untilDisposed(engine), stopped]);
  if (shot && engine.phase !== 'disposed') engine.writePng(shot);
}

if (stopTimer) clearTimeout(stopTimer);
const benchSec = benchStarted ? Math.max(0.001, (performance.now() - benchStartMs) / 1000) : 0.001;
const renderedFrames = benchStarted ? (engine.renderCount - benchStartRender) : engine.renderCount;
const fgEnd = engine.frameGen.describe();
if (seconds !== null || fgOpt !== null) {
  // Streamline can accept a mode without interpolating (for example when focus changes).
  // Count only the post-warmup interval, with no invented presentation samples.
  const presentedFrames = fgEnd.enabled ? fgEnd.presentedFrames - fgStart?.presentedFrames : renderedFrames;
  if (!benchStarted || !renderedFrames || !Number.isFinite(presentedFrames)) {
    console.log('frameGen: no post-warmup samples');
  } else console.log(
    `frameGen: mode=${fgEnd.enabled ? fgEnd.frames + 'x' : 'off'} (max=${fgEnd.maxFrames}x, status=${fgEnd.status}, reflex=${fgEnd.reflex})` +
    ` | elapsed=${benchSec.toFixed(2)}s` +
    ` | render=${(renderedFrames / benchSec).toFixed(1)} fps (${renderedFrames}f)` +
    ` | present=${(presentedFrames / benchSec).toFixed(1)} fps (${presentedFrames}f) | measured=${(presentedFrames / renderedFrames).toFixed(2)}x`
  );
}

if (flag('--frame-stats')) {
  // 渲染图里这一帧的 pass：帧生成节点读谁、画质档开着的效果在不在
  const f = engine.renderer.frame.describe();
  console.log(`frame: gpuMs=${f.gpuMs} cpuMs=${JSON.stringify(f.cpuMs)} passes=${f.passes.length} quality=${engine.quality ? JSON.stringify(engine.quality.describe().levels) : "off"} levers=${JSON.stringify(engine.quality ? (({ gi, ao, upscaleMode, ssgi }) => ({ gi, ao, upscaleMode, ssgi }))(engine.quality.describe().levers) : null)}`);
  for (const p of f.passes) console.log(`  ${p.name} [${p.kind}] reads=${p.reads.join(', ')} writes=${p.writes.join(', ')}${p.gpuMs !== undefined ? ` gpuMs=${p.gpuMs}` : ''}`);
}

const pos = engine.data.columns.Position;
const fx = pos.x[player], fy = pos.y[player], fz = pos.z[player];
console.log(`cube-game final pos=(${fx.toFixed(3)}, ${fy.toFixed(3)}, ${fz.toFixed(3)}) on ${engine.renderer.backend.adapter}`);
if (shot) console.log(`wrote ${shot}`);
// A game must end with dispose(): runFrames only stops stepping, window / audio / GPU work stay alive and the process would not exit.
await engine.dispose();
