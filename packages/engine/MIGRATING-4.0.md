# Upgrading to 4.0 (Physical Layer Split)

4.0 physically removes all 26 L3 gameplay and open-world exports from the root `'threedog'` entry. Both `'threedog'` and `'threedog/core'` now expose the identical thin L1/L2 kernel (55 exports, zero L3 imports), while opt-in L3 gameplay and world-building kits live in `@threedog/kits` (`@threedog/kits/rpg`, `@threedog/kits/open-world`, `@threedog/kits/photo`, `@threedog/kits/presets`).

## 1. Why the split

Shipping 30+ modules through one top-level entry mixed deterministic L1/L2 primitives (time, random, saves, ops, physics, cameras, streaming, particles, TSL) with opinionated L3 RPG and open-world presets (`inventory`, `quests`, `dialogue`, `openWorld`, `settings`, `photo`). Separating them removes L3 prior anchoring for custom-rule, tactical, stylized, and non-RPG games while keeping opt-in kits one import away.

## 2. Import mapping

| Previous import (`'threedog'`) | 4.0 entry point | Symbols |
|---|---|---|
| Core execution & L2 primitives | `threedog/core` | `createEngine`, `Engine`, `THREE`, `Animator`, `world`, `grids`, `colliders`, `rigid`, `nav`, `level`, `particles`, `decals`, `swarm`, `gen`, `hlod`, `lightPool`, `music`, `net`, `fakeNetwork`, `webSocket`, `followRig`, `firstPersonRig`, `fixedRig`, `topDownRig`, `shotRig`, `flow`, `timeline`, `ease`, `readParams`, `pageParams`, `screenToGround`, `sampleGrid`, `checkOptions`, `threePatches`, `compositeGround`, `terrainMaterial`, `mergeColored`, `applyEffects`, `bakeVertexAO`, `materialPatches`, `cloneMaterial`, `toast`, `uiFocus`, `toggleOnKey`, `createWindow`, `fadeScreen`, `parseClock`, `formatClock`, `inRange`, `pickTarget`, `switchTarget`, `PICTURE_SLOTS`, `lightShaft`, `autoExposure`, `ao` |
| RPG gameplay kit | `@threedog/kits/rpg` | `characters`, `Character`, `NPC`, `interactions`, `dialogue`, `inventory`, `pickups`, `quests`, `triggers`, `hud`, `content`, `contentParts` |
| Open-world & environment kit | `@threedog/kits/open-world` | `openWorld`, `calendar`, `terrain`, `createTerrain`, `vegetation`, `sky`, `weather`, `water`, `fog`, `ambience`, `settings`, `debug` |
| Photo mode kit | `@threedog/kits/photo` | `photo` |
| Gameplay presets bag | `@threedog/kits/presets` | `presets` |
| Full kit barrel + catalog | `@threedog/kits` | All kit exports above plus `KIT_CATALOG` |

### Before and after

```js
// 3.x single entry
import { createEngine, world, followRig, inventory, openWorld, photo, presets } from 'threedog';

// 4.0 layered entries
import { createEngine, world, followRig } from 'threedog/core';
import { inventory } from '@threedog/kits/rpg';
import { openWorld } from '@threedog/kits/open-world';
import { photo } from '@threedog/kits/photo';
import { presets } from '@threedog/kits/presets';
```

`threedog/core` never imports any L3 gameplay module and registers only the L2 capability contracts (`colliders`, `flow`, `level`, `nav`, `particles`).

## 3. Automated AST migration

Run the TypeScript-AST migration tool in check (dry-run) mode first, then write mode:

```bash
node packages/tools/migrate-4.0.mjs --check games/my-game
node packages/tools/migrate-4.0.mjs --write games/my-game
```

- `--check` exits `1` when any `from 'threedog'` named import still needs splitting and leaves all files untouched.
- `--write` rewrites named imports into `threedog/core` and `@threedog/kits/{rpg,open-world,photo,presets}` in place while preserving aliases, `import type`, comments, and formatting. Running it twice is idempotent.
- Namespace imports (`import * as td from 'threedog'`) are skipped with a warning so you can split them intentionally.

## 4. Zero-L3 blank scaffold (`threedog init --blank`)

For custom-rule games, board/tactical prototypes, or stylized/unlit looks without the default studio lighting rig or L3 presets:

```bash
threedog init games/my-tactics --blank
```

`--blank` is mutually exclusive with `--2d` and `--example`. It scaffolds:
- `main.js` importing only `createEngine` and `fixedRig` from `threedog/core` with `renderProfile: 'unlit-flat'`;
- Zero starter `picture/` directory, zero `content/` directory, and zero `@threedog/kits` dependency;
- A concise, zero-L3 `AGENTS.md` entry focused on L1/L2 primitives and custom `game/` modules.

## 5. Adopting 3.3 L2 creative primitives

When migrating to `threedog/core`, you can adopt the L2 primitives introduced in 3.3 directly without any L3 kit:
- **Declarative render profiles**: `createEngine({ renderProfile: 'pbr-daylight' | 'unlit-flat' | 'stylized-toon' | custom })` replaces ad-hoc combinations of `lights`, `autoExposure`, `ao`, and tone mapping.
- **Ribbon trails**: `engine.gfx.particles.addTrail(...)` provides pooled blade, projectile, and vehicle ribbons on the existing particle budget.
- **Lightweight WebAudio DSP**: `engine.audio.addDsp(...)` adds lowpass/highpass/peaking filters, dynamics compressors, and bus routing on demand.
- **Advanced `Animator` primitives**: multi-bone IK, spring bones, additive layers, and morph target blending (`addSpring`, `setMorph`, `addLimb`, `addLayer`).
- **Stylized TSL nodes**: `threedog/tsl` exports composable `toonBand`, `orderedDither`, and procedural surface helpers orthogonal to `renderProfile`.

## 6. Native three-layer decoupling (`A5`)

`packages/native` (`threedog-native`) is split into three isolated layers with explicit subpath exports:

| Layer | Subpath entry | Scope & dependency boundary |
|---|---|---|
| Layer 1 (`native-host`) | `threedog-native/host` | Desktop host shell (`createNativeHost`, `WebWorkerShim`, `FsSaveStore`, `gameDir`, `createNativeUIHost`, `makeFileStorage`, `sdlDevices`, `addonKeyLayout`, `NativeGpuTimer`, `createFaults`, `startDevBridge`, `NativeHot`); zero backend, `Quality`, or GI imports |
| Layer 2 (`native-backend`) | `threedog-native/backend` | Stable NVRHI D3D12 raster backend and generic raytracing interface (`NativeRenderer`, `NativeBackend`, `routeWindowEvent`, `CommandStream`, `HLSLNodeBuilder`, `NativeLighting`, `NativeFrameGen`, `getRTUniforms`, `rtSegmentShadow`, `updateRaytracingScene`, `disposeRaytracing`, `defaultRays`); raster-first `defaultRays() === false`, zero GI algorithm imports |
| Layer 3 (`gi-passes`) | `threedog-native/gi` / `threedog-native/gi/registry` | Pluggable GI pass registry (`registerGiPass`, `unregisterGiPass`, `getGiPass`, `hasGiPass`, `listGiPasses`, `createGiPass`, `resetGiRegistry`, `registerBuiltinGiPasses`, `registerExperimentalGiPasses`); mainline passes (`rtgi`, `ddgi`, `restir`) register by default while experimental passes (`pathtrace`, `radianceCache`, `lightmapSpike`) stay opt-in |

### Registering a custom or experimental GI pass

```js
import { registerGiPass, registerExperimentalGiPasses, unregisterGiPass } from 'threedog-native/gi';

// Opt in to experimental GI passes only when needed
registerExperimentalGiPasses();

// Mount a custom GI pass without modifying native-host, native-backend, or quality.js
registerGiPass('custom-gi', {
  stage: 'custom',
  experimental: false,
  requiresRayHardware: false,
  description: 'Project-specific indirect lighting pass',
  create: ({ renderer, scene }) => ({
    update(_r, _camera) {},
    dispose() {},
  }),
});

// Later, uninstall cleanly
unregisterGiPass('custom-gi');
```
