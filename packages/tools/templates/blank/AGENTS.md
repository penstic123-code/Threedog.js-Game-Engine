# __NAME__ · Web game

__GAMEPLAY_NOTE__

Follow the current request and check active services in `main.js`. Consult `DESIGN.md` for agreed choices, `STATUS.md` for unfinished work or the generated `GAMEMAP.md` to locate code. Read only what you need.

**Before planning a new system or writing reusable functionality, you must look up the task in this project's engine.** Use English task words with `npx threedog how "<task>"`, even if you don't know the API name. If the result misses, run `npx threedog how --browse` and check the related topics. Verify prerequisites before assuming a capability is missing. Reuse findings for the same version and setup. Skip lookup for simple local logic and individual art details.

Choose the implementation. Compare ordinary JS, Three.js, official addons, TSL and engine services. Prefer reuse when it meets the goal at lower total cost. Custom code is welcome. Briefly explain a concrete gap or trade-off when bypassing a suitable option. Keep project-specific rules and art in the game.

Reuse the active session. Test logic and geometry directly. Use real GPU frames for visual checks. Flag software fallback and leave GPU results unverified. Never automate a full playthrough unless explicitly requested. Separate measured results from human checks. Leave first impressions, controls, difficulty, art/audio, pacing, fun and completion to the user with a starting point.

- Start with the active services in `main.js`. Register saved state with `engine.saves.define`. Use `engine.onFixed`, input, engine time and seeded randomness for simulation.
- The blank profile has no default lights, AO or auto-exposure. Try `renderProfile: 'pbr-daylight'` for a lit scene or supply your own lights. Use Three.js node materials and TSL for custom shaders. See `engine.describe().renderer` for the backend.
- For repeated geometry and material use `THREE.InstancedMesh`. Static stream and level content can batch automatically. Ordinary `scene.add` meshes stay editable. Check `engine.gfx.batching.stats` or `npx threedog inspect perf` for slow frames.
- Use `npx threedog play` and `npx threedog shot` to see the result. Run `npx threedog map`, `npx threedog check` and relevant tests after changes. Preserve the save format and report any unchecked behavior.
