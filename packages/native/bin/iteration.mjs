// Shared by the launcher and offline handoff. No imports from the renderer or game.
export const validation = 'Before building a reusable feature, check how in English and verify prerequisites. Explain a bypass. Daily: test the changed rule or one transition from known state. Reuse a matching dev session. No automated full playthrough unless explicitly requested. Report observed results separately from pending human checks for first impressions, feel, pacing, art, audio, fun and natural completion.';

export function iteration(ctl = 'npm run live --') {
  const fast = ctl === 'npm run live --' ? 'node .threedog/run.mjs live' : null;
  const live = {
    summary: 'Reuse a running dev session or start a headless one. Check the project, PID, loaded code and starting state first.',
    start: `Check ${ctl} sessions first. If no matching session exists keep npm start -- --dev --headless running in a separate terminal. Omit --frames and --shot. Use a trusted local project only.`,
    inspect: `${ctl} status --timeout 30000 waits for registration and readiness without stepping. Omit --timeout for immediate status. Check PID, sources.differences and startup.phases (ms). setup is project work before start. initParts.host splits device and pipeline costs.`,
    sources: 'Before editing, check sources.sourceRoot, sources.hot and sources.plan.restartOnly. After editing follow sources.plan.action. For reload, pass each plan.reload row to engine.reload, then check status again. Restart for entry, plain imports or failed installs. Inspect unknowns. A match covers tracked local JS and applied hot code only. Check launch options, assets and state separately.',
    capture: `${ctl} shot view.png 3   (advance 3 frames from CURRENT state and capture, not a fresh replay)`,
    redraw: 'After a no-draw step or camera change use capture.frame with render:true to redraw without advancing game time. Pixel reads require a matching drawTick and view.',
    ...(fast && { fast: `For repeated calls replace ${ctl} with ${fast} in newly initialized projects.` }),
    edit: 'Use a synchronous install(engine) returning removable handles, or a possibly async createMaterial(engine) factory. Await preparation at module scope. Load with engine.hot.loadModule or loadMaterial and bind the returned material. Choose engine.hot.watch(dir) or explicit reload.',
    example: {
      file: "In look.mjs: import { MeshBasicMaterial } from 'three/webgpu'; export function createMaterial() { return new MeshBasicMaterial({ color: 0x1188ff }); }",
      setup: "In async setup from the project root: mesh.material = engine.hot ? await engine.hot.loadMaterial('./look.mjs') : await (await import('./look.mjs')).createMaterial(engine);",
      check: 'After editing look.mjs, reload material, check replaced > 0, then capture. No need to restart the scene.',
    },
    scene: {
      summary: 'Hot reload a scene module during development. Keep player state outside the edited part. Replace a tracked group of meshes, callbacks and collision handles. Restart for ordinary dependencies.',
      setup: "if (engine.hot) await engine.hot.loadModule(import.meta.dirname + '/stage.mjs'); else (await import('./stage.mjs')).install(engine);",
      file: `import { THREE } from 'threedog-native/core';
export function install(e) {
  const name = 'myStage';
  const part = { name, type: 'picture', provides: [name], install: build };
  if (e.has(name)) e.use(part, { replaces: name });
  else e.use(part);
}
function build(e, ctx) {
  const box = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ color: 0x167d92 }));
  ctx.track({ remove() { e.remove(box); } });
  e.scene.add(box);
}`,
      check: `New projects already load stage.mjs. Edit build and keep the registered name. For older projects save the example as stage.mjs, add setup inside async engine => {...} and restart once. Use ctx.track. In a matching dev session (see --schema live) run ${ctl} reload module stage.mjs. Restart for changed imports. On a build error the old part may return. Check game.state and engine.logs. Restart for a clean state.`,
    },
    reload: `${ctl} reload material look.mjs   |   ${ctl} reload module logic.mjs`,
    limits: 'Only watched, registered edits update automatically. Use normal imports when engine.hot is absent. Restart for main.mjs, ordinary imports, launch options or a clean replay. Check engine.logs on failure.',
    stop: `${ctl} engine.quit`,
  };
  const verify = {
    summary: 'Test a change with the smallest meaningful rule, short transition or visual check. Leave the playtest to the user.',
    policy: validation,
    logic: 'Test a rule directly with the game function. Check a positive case, a counterexample and what should stay unchanged.',
    session: `Use ${ctl} sessions, then ${ctl} status. Check PID, sources.differences, options and starting state. See --schema live for supported hot edits and restart boundaries.`,
    step: `On a matching --dev session: ${fast ?? ctl} engine.step '{"frames":3,"render":false}'. Check stepped and rendered. Headless alone still draws. For the local equivalent see --schema dev.step.`,
    state: 'For input use --schema input.sequence then read game.state. game.checkpoint and game.restore require file-backed state. Verify the restored fields and external state separately.',
    observe: "For a repeatable comparison use --schema handoff.observe. Register engine.describe.add('round', () => ({ score })) in setup, or specify --watch time,camera for those engine sections only.",
    visual: 'After a no-draw step or camera edit use capture.frame with render:true at the current tick. Check drawTick. Live shot and camera.captureOrbit advance time. For a fresh run at multiple frames see --schema chain.input.sequence.',
    deliver: 'Give the user the starting point, what to try and known risks. A seeded fixture or scripted success cannot sign off a human playtest.',
  };
  return { live, verify };
}

export const { live, verify } = iteration();
