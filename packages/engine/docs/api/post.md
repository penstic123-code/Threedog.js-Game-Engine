# engine.gfx.post (PostFX)

- `gfx.post.object() → any` — (experimental) What the chain runs in, for reading, or null while no post work has run yet (built the first time an effect is on; it is not built here, so asking never costs a render target): `{ pipeline, scenePass }`, three's RenderPipeline and the scene's pass() node. Read-only by rule, not by lock: the engine owns it, rebuilds the chain whenever the list changes and disposes it with the engine. To add a pass use post.add, to own the whole chain post.take() (recipe 21). Why public: a game reading the chain had to dig into an internal field (review 2026-11-03)
- `gfx.post.add(x: any, o?: { name?, slot?, order? }) → PostHandle` — The one way to add a post effect. x is a TSL node function (input, ctx) => node, or an effect { name, node, slot, order, params, needsBuffers, backend, levels, facts }. A wrong shape throws with nothing added. needsBuffers ('normal' / 'diffuse' / 'velocity' / 'metalRough'), backend ('webgpu': needs three's WebGPU backend itself), levels (its precision levels: the point 'gfx.<name>' joins presets, the settings menu and auto quality) and facts (shown by describe().render.post) are explained on PostEffect. Example: `engine.gfx.post.add({ name: 'dim', node: (color, { tsl: T }) => T.vec4(color.rgb.mul(0.9), color.a), slot: 'ldr' });`
- `gfx.post.get(name: string) → PostHandle | undefined` — An added effect's handle (as add() returns it), or undefined. Example: `engine.gfx.post.get('bloom').set({ strength: 0.6 });`
- `gfx.post.take() → { remove(): void }` — (experimental) Hand the built chain to the game: the engine stops rebuilding it, so the pipeline's outputNode (post.object().pipeline) is the game's to edit. The handle's remove() gives it back and rebuilds from the list. describe().owned shows who has it. Example: `const hold = engine.gfx.post.take(); engine.gfx.post.object().pipeline.outputNode = myNode; hold.remove();`
- `gfx.post.render(dt: number, target?: any)` — Draw the frame through the chain. target: a render target to draw the finished picture into instead of the canvas (engine.gfx.renderOnce(target)); it gets the canvas's pixels (tone mapped, output color space). Why a target argument and not "set the render target first": the pipeline draws into whatever target is set.
- Properties:
  - `antialias: AntialiasMethod` (experimental) The antialias method of the picture: 'off', 'fxaa' (one pass over the finished picture, cheap), 'msaa' (samples on the chain's targets) or 'taa' (a temporal effect such as. Example: `engine.gfx.post.antialias = 'fxaa';`
  - `active: boolean` Whether the post chain runs: an effect is on

## Data structures
- **PostEffect** An effect as data, the form post.add() takes. node (WebGPURenderer): returns the effect's output color node built on input (the color node so far); called again only when a param that is not a number, boolean, color or vector changes (those are live in ctx.p). slot: a PostSlot; typed as any string too because a slot in a plain JS object (an effect returned from a function) is a string to TypeScript, and the chain throws on an unknown slot naming the valid ones. order: position inside the slot, low first; ties keep the order the names were first added in (a name keeps that place when it is switched off and on: handle.enabled = false pauses it in place). update: apply new params in place; without it set() rebuilds the implementation.
  - `name: string`
  - `node?: (input: any, ctx: PostNodeContext) => any`
  - `slot?: PostSlot | (string & {})`
  - `order?: number`
  - `enabled?: boolean`
  - `needsBuffers?: ("normal" | "diffuse" | "velocity" | …)[] | ((params) => ("normal" | "diffuse" | "velocity" | …)[]) | …`
  - `backend?: "webgpu"`
  - `levels?: Partial<Record<"low" | "medium" | "high" | "ultra", Record<…`
  - `facts?: () => Record<string, any> | null`
  - `about?: Record<string, any>`
  - `params?: Record<string, any>`
  - `update?: (impl: any, params: Record<string, any>) => void`
