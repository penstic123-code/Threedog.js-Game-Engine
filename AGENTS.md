# ThreeDog · Engine Maintainer Guide (Three.js r188)

**Making a game?**

Use the game's own `AGENTS.md` and entry file. Keep local rules. Before planning a new system or writing reusable functionality, **look up the task in the installed engine** using English task words. For an existing project use its launcher. Use init only for a new game.

- **Native** · `node packages/native/bin/threedog-native.mjs --init ../my-game` → `main.mjs` → in the game, `node .threedog/run.mjs tools how "<task>"`. Check services with `npm run --silent schema -- services`.
- **Web** · `npx threedog init --web` → `main.js` → `npx threedog how "<task>"`. Check active services in the entry file.

If the answer misses, use the same command with `how --browse` in place of the task query. Verify prerequisites. Prefer a suitable lower-cost mechanism. Choose custom code freely and explain any important gap. Reuse current findings for the same task. Skip lookup for simple local logic and art details. Game authors stop here.

## Maintainer entry point
Only the sections below apply to engine maintenance. Check the relevant local implementation and tests first. No routine web search or project-wide audit is required. For the specific reference checks below, use local upstream sources when sufficient.

Reuse a matching dev session. Test logic and geometry directly. For visuals, use a few frames from the actual GPU pipeline. Flag software fallback and leave GPU results unverified. Start short checks from known state. Never script, drive or wait through a full game unless requested. Leave discovery, controls, difficulty, art/audio, pacing, fun and completion to the user. Separate measured results from human checks with a starting point, what to try and known risks. Keep formal gates independent.

Start with the [engine overview](docs/ENGINE-OVERVIEW.md) and follow the Web or Native branch for the project being changed. In the maintainer checkout, check `HANDOFF.md` for current authorization and the active plan. See [design](docs/design.md) for governing principles, [architecture](docs/architecture.md) for owners/tests, [api-conventions](docs/api-conventions.md) for engine API & verb rules, and [CODEMAP](docs/CODEMAP.md) for the generated engine source map. Use `docs/workflow.md` for applicable maintenance procedures (`HANDOFF.md`, `docs/plans/` and `docs/workflow.md` stay private; public test records live in `docs/testing/README.md`).

Read matching path rules before editing:

| Rule file | Applies when touching |
|---|---|
| `.claude/rules/engine-core.md` | `packages/engine/core/**`, `packages/engine/modules/**` |
| `.claude/rules/api-design.md` | `packages/engine/**/*.js`, `packages/engine/**/*.d.ts`, `packages/engine/types/**` |
| `.claude/rules/docs-and-tests.md` | `packages/engine/docs/**`, `packages/engine/tests/**`, `**/*.md` |
| `.claude/rules/style-and-i18n.md` | `**/style/**`, `**/picture/**`, `packages/engine/render/**`, `packages/engine/ui/**`, `packages/engine/core/base/I18n.js` |
| `.claude/rules/performance.md` | `packages/engine/modules/**`, `packages/engine/render/**`, `packages/engine/core/**` |
| `.claude/rules/tools-and-rules.md` | `packages/tools/**` |

## Hard rules
1. Provide mechanisms, keep art and sound in game code or assets. Native `runGame` supplies replaceable daylight by default. Check named profiles and low-level scenes separately. Modules use `render/neutral.js` and expose their materials.
2. Core never imports or names modules. Declare `requires` / `provides`, list optional services in `optional` and use `engine.xxx?.`.
3. `threedog` and `threedog/core` expose L1+L2, with no transitive L3 imports. Optional L3 lives in `@threedog/kits/{rpg,open-world,photo,presets}`. Use package imports across workspaces (R24).
4. Use WebGPURenderer and TSL (`three/tsl`, `threedog/tsl`, `@threedog/shaders`). Browser fallback is WebGL2 via TSL. No classic WebGLRenderer, ShaderMaterial, RawShaderMaterial, onBeforeCompile or legacy post Pass objects.
5. Game data and layout stay in the game project. Keep custom rules and UI in `game/`. Use `saves.define` and `ops.define` when useful.
6. Keep Three.js writable. List patches in `core/scene/threePatches.js` (`describe().threePatches`). See design sections 2.1 and 4.

## Where to edit
- `packages/engine/` owns shared core, modules, render, UI, types, game-author docs (`packages/engine/docs/`) and tests. `packages/native/` owns the Windows runtime and D3D12 backend. `packages/tools/` owns CLI, checks, generators and templates.
- Engine-maintainer docs (`docs/design.md`, `docs/architecture.md`, `docs/api-conventions.md`, `docs/CODEMAP.md`) stay under repo-root `docs/` and are not shipped inside the `threedog` npm package.
- Before implementing a reusable block, check `threedog how` or the existing workspace packages and verify actual prerequisites. Use English task words only, translating the user's intent yourself. Prefer a fitting lower-cost path and give a concrete reason for bypassing one. Optional packages include kits, post-effects, terrain-noise, shaders, flora, arch, vfx, characters-ext and synth.

## Commands
Run `npm run map` after changing public APIs, JSDoc or content. Never edit generated `GAMEMAP.md`, `docs/CODEMAP.md`, `API.md` or `api/` by hand. Run `npm run check` after changes, then relevant tests with `npm test -- "<test name>"` (case-insensitive substring, no match fails, `--verbose` shows all). New `tests/specs/*.mjs` tests are discovered automatically. See [commands](packages/engine/docs/COMMANDS.md) for targeted checks and development.

## Maintainer hard workflow rules
- **Reference proven open-source/AAA designs when triggered**: before building a new subsystem, solving a rendering/visual/perf bottleneck, or retrying after two failed fixes, inspect mature reference implementations (Three.js TSL addons, Godot 4, Filament, FidelityFX, RTXGI/NVRHI, Bevy) for math, failure modes, and architecture. Vet licenses (runtime MIT/Apache-2.0 only; GPL tools strictly offline dev subprocesses), startup/bundle cost, and WebGPU/TSL compatibility; reject GLSL-only dependencies.
- **One mechanism, one owner**: check `docs/CODEMAP.md`, `threedog catalog`, and Three.js before adding a mechanism. When two code paths duplicate the same responsibility, merge them into one shared owner before fixing. Delete replaced paths in the same change and record public renames in `packages/engine/CHANGELOG.md` (design 2.6). After two unsuccessful fixes, stop and reassess ownership and root cause from scratch.
- **Red -> Green + cross-path counterexample**: reproduce every bug with a failing regression before changing production code, and pair fixes with an unrelated caller or cross-style counterexample (lit PBR, stylized, unlit) to block scene-specific patches (R39).
- **Native GPU verification gate**: any `packages/native/addon/` or render-graph change must be verified with `THREEDOG_NATIVE_DEBUG=1` and `THREEDOG_NATIVE_GBV=1` (zero D3D12 validation errors, zero alias violations, zero handle leaks), run serially.
- **Full-surface impact & docs**: scope each change across callers, examples, tests, types, docs and saves. Apply `docs/design.md` §2.2, `docs/api-conventions.md`, and the game-facing customization ladder in `packages/engine/docs/CONVENTIONS.md`. Update `AI.md` and recipes with every public API (R22); verify hand-written doc names (R18). When an entry, default, owner or verification command changes, review the affected product map in the same change. For shared contracts check both hosts and update the owning test.
- **Limits, perf, and decisions**: mark intentional shortcuts `// shortcut: <limit>, <when to upgrade>`. Measure perf before and after (`describe().perf` or `npm run perf`) for hot-path changes. Ask before trade-offs that alter gameplay contracts or recorded ADRs; never push, publish, reset, or overwrite user game works.
