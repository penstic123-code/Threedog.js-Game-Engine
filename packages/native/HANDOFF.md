# Taking over a Native game

For daily changes, predict the effect and what must stay unchanged. Test rules directly. Check a transition from a known state with short input and inspect the result. Reuse a matching session and verify which code is loaded. Use `--schema verify` for the available paths. Never automate a whole playthrough without an explicit request. Give the user a starting point for relevant first impressions, controls, difficulty, pacing, style, sound, fun and normal completion. Keep this pending until the user reports back.

Destructuring onFixed and onFrame is supported. Simple input and JS state need no gameplay bundle. For the service choices see `--schema services`. Handoff follows constant string keys across local imports and links initializer inputs to their consumers. For a named mesh, follow its material back to the declaration and check later mutations. A “possible mutation” is a method call such as position.set or push, not a confirmed write. Check aliases, callbacks, dynamic keys and external code before concluding a value cannot change.

## Reusing a process

Run `node .threedog/run.mjs live sessions` then `node .threedog/run.mjs live status` in a generated project. Select `--pid N` when several sessions exist. Status requests `engine.status` with `sources:true`. A plain status RPC stays cheap. The Native launcher with `--dev` records local .js and .mjs files at first resolution and tracks successful system and material installs. Inspect `sources.differences`. An ordinary import or entry edit requires a restart even if a related hot module was reloaded. Check missing files and failed installations before resuming. A match excludes concurrent edits during import, packages, resources, other query URLs, launch options and game state. Verify those separately.

After stepping without drawing or changing a camera pose, call `capture.frame` with `render:true` before reading pixels. Compare `drawTick` to `simTick`. A matching tick cannot detect arbitrary mutations in the same tick. Request a fresh draw after such edits. Async captures retain the tick at enqueue time.

## Ownership

Read the entry, the active scene and the functions that change the relevant state first. In a `runGame` project edit the existing setup callback. For a manual loop, the caller owns shutdown.

```js
import { createEngine, untilDisposed } from 'threedog-native/core';

async function play(scene, camera) {
  const engine = createEngine({ scene, camera, state: true });
  try {
    const state = { score: 0, bag: [] };
    engine.saves.define('round', { state });
    await engine.start();
    await untilDisposed(engine);
  } finally {
    await engine.dispose();
  }
}
```

- **Picture**. Supplied scenes keep their background, fog and light rig by default. No placeholder lights unless requested. Use `lights: true` to request lighting on a borrowed scene. The profile still controls output. The surface owns aspect unless held. After preparation use the same camera projection. Assign a new scene once. The engine follows existing roots and later additions. A rejected swap leaves the last accepted view active. Use Three materials directly for a custom look. Choose `gfx.mesh` for array construction, normals and engine shading defaults.
- **Sampling**. A managed scene supplied at creation gets automatic anisotropy on trilinear UV maps with mips. Low through ultra use 2, 4, 8 and 16. An authored value above 1 wins. Use `quality: { anisotropy: 1 }` for the original samplers or `'auto'` to opt in from existing games. Point sampling stays sharp. Replacing a scene or camera starts a new shot. Move the same camera for continuous motion.
- **Lifetime**. Selecting a scene borrows existing children. Roots added during play still follow session cleanup. Use `removeFromParent()` for a temporary move. Use `engine.remove(group)` to discard a subtree including file copies and the project's unshared geometry and materials. `assets.release(copy)` returns just a file copy. Do not release a copy still needed elsewhere.
- **State**. A load keeps the root record. Read nested values from that root again after loading. Keys absent from the loaded record disappear. Use ordinary dense arrays and plain JSON values with no shared references. For handles, custom identity or validation use `save` and `load` to convert to and from stored data. Keep temporary variables local. Enable `gameplay: true` for named vars and ops or `actions: true` for ops alone.
- **Execution**. Enable `data: true` for the data world. Use a plain callback for a few objects. Select rows for direct column access. Compiled JS systems load the compiler. Only native and auto systems with compilable code need the native target. Packaging keeps these files for offline use.

## Optional project checks

Start from the project, without a previous conversation. New projects created with `--init` have the scripts below. In older projects run `threedog-native --handoff main.mjs` from this checkout's CLI, launch with `threedog-native main.mjs`, and compare with `threedog-native --compare`. Use the same entry that the game actually starts.

## Find the smallest relevant source

1. Run `npm.cmd run --silent handoff`. Read the file list, keys, local symbols and gaps. This step parses sources without launching the game. No project registration is required.
2. Run `npm.cmd run --silent handoff -- input:toggle` in a fresh starter. Follow the file, line and column to the callback. Other starting points include `file:main.mjs`, a returned `local:...` identifier, a mesh's `name:...`, a stable `thing:...` or an action such as `op:shop.buy`. If a result includes omitted counts, append `--full` for every retained row.
3. Read inputs for possible causes, impact for possible consumers, and check for named candidates to verify. Look at the indicated source before editing. A common callback can connect independent branches. A gap must be investigated if it can affect the change.

Only local JS/TS files under the entry's directory reached by explicit imports or recognized hot paths contribute to the revision. External dependencies, assets, generated code, runtime configuration and dynamic dispatch require separate checks. Names are syntax hints. No parser can infer all effects of arbitrary code. For unusual choices, optional source comments such as `// @intent input:toggle Keep the same base color.`, `// @preserve input:toggle Camera stays still.` and `// @verify input:toggle Press KeyF twice.` travel with the source. These are author statements and are never executed.

## Make a prediction and check it

A focused `--brief` follows the same upstream and downstream links as the full report. Check `omitted` before treating a list as complete. A bound record lists unsampled state and variable keys under `evidence.unobserved`. A pixel's `sourceKeys` can be passed back as a focus. These are static candidates. Check the separate depth attribution and missing buffers before drawing conclusions. If no gameplay sections were found, the suggested verification command explicitly watches only engine timing and camera.

Use matched short observations when a change requires a repeatable starting state. The following example records eight frames in a starter using runGame.

```sh
npm.cmd start -- --frames 8 --press KeyF:1 --observe before.json --pixel 64,32 --surface
npm.cmd run --silent handoff -- input:toggle --record before.json
```

Choose an on-object coordinate for geometry questions. Write `predictions.json` **before** editing. Use `{}` for an exact replay. To predict a change to an existing numeric field while preserving the other observed values use e.g. `{"/state/vars/gold":[-2,-3]}`. The two entries are the exact old and new values. JSON pointer escapes are `~1` for slash and `~0` for tilde. Use explicit pairs for whole arrays or objects when appropriate.

```sh
npm.cmd start -- --frames 8 --press KeyF:1 --observe after.json --pixel 64,32 --surface
npm.cmd run --silent compare -- before.json after.json predictions.json
```

Use fresh output filenames. The CLI runs headless using a temporary save directory unless you pass `--save-dir`. Custom file IO in project code is outside this isolation. Use matched data copies if loading saves. Pin randomness and external inputs yourself. Keep observations local as they can contain game state. A CLI observation binds to the static revision and also records local .js/.mjs files resolved under the entry directory during that run. Handoff rechecks these files, including computed imports. Older observations show a static-only warning beside the evidence. The check excludes packages, .threedog internals, assets and unexecuted paths. Run the suggested command from the directory where you requested the brief. The comparison permits source changes and checks matching script conditions, watched sections, retained operation and event history, color samples and controls. Missing fields, missed predictions or unexpected changes fail. A mismatch is evidence to inspect, including possible frame noise. A pass covers only the recorded data.

CLI observations run in a child Node process with a fixed V8 random seed of 1. This also affects the project's Math.random calls and Three's denoiser noise texture during diagnostics. Normal gameplay and the parent process retain their own randomness. The seed and Node version are recorded. Changes in random call order, GPU kernels, other generators, time or inputs may still cause differences.

## Choose what to reuse

- Keep movement math, a one-off timer response, art and local UI in normal code. Closure variables are statically searchable. Use an existing `mesh.name` for a human label. Multiple matches are possible.
- For an exact runtime value of a private closure, add one read-only projection such as `engine.describe.add('round', () => ({ score }))`. Keep the returned handle if this system can unload. No other table is required. Observations include new describe sections and, with gameplay enabled, vars. Use `--watch vars,round` to narrow the capture.
- Use `gameplay: true` for vars and player control. Enable `state: true` for saves and sessions. A save directory alone only selects a location. For actions involving refusal, multiple callers or transactional changes use ops with `actions: true` or the gameplay bundle. Actions alone do not create vars. The diagnostic run enables the existing trace and links supported synchronous writes to their event or operation. Retained writes can later be rolled back. Missing history cannot rule out earlier execution.
- `--observe` is optional. A custom loop can still use the static map and devBridge. With a running devBridge use `await client.call('capture.pixel', { x: 64, y: 32, withUI: true })` after rendering. Query integer framebuffer pixels from the upper left. Requesting UI reads a full composite. For scene attachments start that process with `THREEDOG_NATIVE_ALIAS=off` to prevent temporary texture reuse. This is automatic in a CLI pixel observation. The diagnostic memory and timing are unsuitable for performance claims.
- Numeric scene samples use the nearest mapped center. View normals and diffuse color are distinct from world normals and albedo. The AO map is an input before strength and material response. Device depth can be reversed. HDR is scene output, before later reconstruction and post stages. The current scene's CPU ray candidates are separate from GPU measurements. Custom draws, blending, jitter, shader deformation, occlusion and temporal history can break a simple attribution. Use matched independent runs with a single light or effect changed and restore it to test sensitivity. Do not infer each light's exact share from a single color.

Developer checks in the Native package include `npm.cmd run test:iteration` for the control contract, hot reload and starter workflow, and `npm.cmd run test:handoff` for source and pixel observations. After editing RPC schemas or static topic text, run `node tools/control-schema.mjs --write`. The offline index and TypeScript parameter map both come from these registrations.
