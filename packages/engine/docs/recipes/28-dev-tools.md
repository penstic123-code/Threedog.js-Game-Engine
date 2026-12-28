# Dev tools: the dev bridge, `engine.dev`, the capability catalog

> **Covers:** driving the running game from the terminal: describe, step, press, state, scenarios, snapshots, MCP; the capability catalog and the picture menu: what this game can do, asked at run time.
> **Use when:** checking a change without a screenshot or a browser script. Or: before reading docs, to see what is installed.
> **Shortest:** `threedog describe -w my-game`. Or: `engine.dev.catalog()` / `threedog catalog`.
> **Sections:** 1 Usage: run a scripted check on · 2 `state` from the CLI (`time=17:40 weather=rain`) · 3 Notes · 4 Hold a button down in a · 5 Start the game from the command · 6 Import a game module inside a · 7 Clean start script for one transition · 8 Windows / PowerShell notes · 9 Speed, the command session, and checks · 10 Several agents building at the same · 11 Let describe see the game's own · 12 Safety · 13 Reuse in scenario tests · 14 Describe snapshots instead of screenshots · 15 Show the latest errors: they carry · 16 Reusable scenarios · 17 MCP server: Claude Code, Cursor and · 18 When something happens: which tool · 19 Expectations: keep a number or threshold · 20 Capability catalog: ask what the game · 21 Ask: which effects, modules and ops · 22 Declare args once (ops) · 23 Declare module options once (`readParams`) · 24 Debugging with it · 25 "How do I get this effect":

Test a changed rule directly first. When a transition needs input, start from a known state in a matching session, use a short input and read back the result. For visual changes inspect a few relevant frames. Leave first impressions, control feel, pacing, audiovisual quality, fun and natural completion to the user. Never automate a full playthrough for routine development. The browser bridge commands below are distinct from Native schema and control tools.

In a Native project use `node .threedog/run.mjs tools how "<English task>"` or `node .threedog/run.mjs tools how --browse` offline. Open the returned topic with `npm.cmd run --silent schema -- <topic>`. Check `npm.cmd run live -- sessions` and `npm.cmd run live -- status` before acting on a running project. Confirm the PID and loaded source. A partial match is a lead for further reading.

The bridge (`op`, `step`, `state`, `js`) alters the running game and its saves only, never the level: edit `content/*.js` or the level model and reload.

## 1. Usage: run a scripted check on the running game
```
npm run dev -- my-game          # terminal A: start the dev server first (for the engine example just npm run dev)
threedog describe -w my-game     # terminal B: look at the scene (inside the game folder you can omit -w)
```
No browser needs to be open: the first command makes the dev server open a headless Playwright page (`?threedog-headless`; the game only advances on step); once you open the page in a browser, commands go to the real page you clicked most recently.

Every command and its options are in `../COMMANDS.md`. What each does to the game:

| Moves game time | Changes state, no game time | Only looks |
|---|---|---|
| `step`, `press` (also a long hold: `--for 1.5`), `skip`, and `verify`, which uses them | `op`, `state` (only its `wait=` moves the clock), `js` | `describe` (also `--save` / `--diff`), `inspect` (also `scene`, `pixel`), `explain`, `errors`, `status` (also what loading waits for), `shot --live` |

- `describe` is one line: position, time and weather, nearby, quest. `describe player.position` (any dotted path of `engine.describe()`) reads one item (`--max characters`); `--full` is at most 30 lines; `--all` is large, prefer a path. In code: `engine.describe('picture')`, `describe({ only: ['picture', 'shared'] })`.
- `step 2` is deterministic; a real-time page is halted first.
- `press interact` takes an action name or key (`KeyE`, `e`, `Escape`). **It advances game time**: 0.1 s held + one rendered frame of 1/60 s, about 0.117 s; `--for 0.02` shortens the hold when timing matters and `--for 1.5` holds it N seconds (`press moveForward --for 1.5` walks).
- `op shop.buy shop=trader item=medkit n=2` runs as source `bridge`. Values follow the op's `args` shape (`n=2` a number, `position=3,0,-2` an array). **Change state with this, not `js`**: `js` writes skip the op log.
- `op` with no name lists every offer checked with `can`; `inspect [id | x,z]` adds what is around, with reasons (recipes/03-shared-ops.md section 8); `explain op ...` / `explain quest ...` says why one cannot run or where a quest is stuck (`--full` adds the last attempt and events around it).
- `verify barter` runs `tests/scenarios/barter.json` (recipes/03-shared-ops.md section 7), prints the checks, what they covered and what they never touched, and leaves the loop halted.

## 2. `state` from the CLI (`time=17:40 weather=rain`) and a multi-line `js` script
- `state view=gate` or `state view=0,5,12,0,1,0,50` (a pose: position, target, fov) places the camera for the next `shot --live`.
- `state time=18:30 weather=rain pos=40,-20` sets the scene like URL parameters (`engine.dev.state.apply`); `state` takes only key=value words (`time= weather= pos= wait= cutscene= save= state= view=`), not `--time`. A weather name must be in the game's table (`describe weather`; `weather({ types: presets.weather.temperate })`): what could not be applied fails with the reason and exit 1.
- `js "engine.calendar.timeOfDay"`: `engine` is available directly and `await` works inside; it prints the value of one expression (a trailing `;` or `// comment` is fine); a multi-line script prints only what it returns, so it needs its own `return` (`js "const p = engine.players.local.character.position; return p.x + p.z"`). Long scripts: `js --file script.js`.

## 3. Notes
- **Position formats**: `pos=x,z` (state, shot, `dev.state.apply`) is two numbers on the ground plane, and the height is looked up; an op argument such as `position=3,0,-2` is `x,y,z`. Both are meters, north is -z.
- **Teleport the player** with `state "pos=40,-20"` or `await engine.dev.state.apply({ pos: '40,-20' })` (both wait for the ground); a bare `player.placeAt` outside an op prints the ops-guard warning. `step 1` after it collects `auto` pickups.
- **Ops with a reach** (`interaction.use`, `pickup.take`) check the player's distance as a key press would, also from the bridge: put the player next
  to the thing first (`threedog state "pos=x,z"`), then `threedog op interaction.use id=gate`. A `tooFar` result carries `facts: { distance, radius, at }`.
- **`shot` always starts a fresh game** (`?save=slot1` loads one); after playing use `shot --live name`. Every shot prints the picture numbers and hints (recipes/26 "Picture check after every shot").
- **`step` / `press` halt the real page's loop**; resume with `threedog resume` when done (they halt as owner `threedog`, so nothing of the game's is touched). A headless page only advances on step anyway.
- **Run state** is printed after `step` / `press` / `skip` / `resume` and by `threedog status`: `running`, `title-frozen` (title screen waiting for start), `halted` (loop stopped by the bridge, a test or a headless page), `frozen(by owners)` (every `freeze` owner, e.g. `ui-inventory` or `page`) or `loading`. The same object is `engine.dev.runState` and `describe().time.run`: `{ state, owners, blockedBy }`, where `blockedBy` lists what keeps input from driving the game (opaque input contexts, `error`, `loading`).
- **Who holds what**: `describe().holds` lists every holder in one place: `halt / freeze / camera / debugView` as `[{ owner, at }]` (`at` = game clock time of the take, `engine.time.now('calendar')`), `input` (pushed contexts `[{ context, owner, pass }]`), `gates` (`input.gate` owners by action) and `stacks` (every other `engine.mod` quantity), so a stuck pause, jump or camera has a name.
- **`shot --live` on a real page captures only the canvas** (not the HTML UI); on a headless page it captures the whole page. To see UI state use `describe`
  (`ui.windows`, dialogue).
- `describe` by default gives only the 3 nearest things and the first quest; for detail use a path (`quests.active`, `nearby`, `world`) or `--full`.

## 4. Hold a button down in a headless shot or test (`engine.input.simulate`)
- **In page scripts and tests use `engine.input.simulate(action, down = true)`** (like `press`): `engine.input.simulate('jump'); engine.dev.step(1 / 60); engine.input.simulate('jump', false)`.
- **Hold across a picture**: `threedog js "engine.input.simulate('moveForward', true)"`, `threedog step 1`, `threedog shot --live`; release with `false`.
- After changing the viewport on a headless page, `step` once before reading sizes (`step()` picks the new size up).

## 5. Start the game from the command line: leave the title screen (`state play=1`, `--play`), open the page with URL parameters (`--page`)
- **Start clean.** Enter on a title picks Continue when a save exists, so a rerun by keys plays the last autosave. `state fresh=1` deletes the saves and
  goes back to the title, `play=1` starts the run; `?fresh&play` does the same in a URL. `session.newGame()` alone leaves the title open.
- `shot --live --play` and `shot --play` leave the title first; `--page "/?play&time=17:40"` opens that URL (kept on reload).
- Several pages: `--page /<page>.html` picks the path; `-w name` picks the workspace.

## 6. Import a game module inside a test page (`window.game`)
- A test page runs the bundled game, so `import('/game/x.js')` is a 404: use `window.game` or `engine` (set next to `window.engine = engine`).
- Never ready: the dev server attaches `window.engine` itself, but a bundled build (npm test) needs `window.engine = engine;` before `await engine.start()`; the timeout error says which is missing.

## 7. Clean start script for one transition
Leave the full playthrough to the user. Use a disposable test profile for this example. The fresh option deletes saves.
```
threedog state fresh=1 play=1         # clean start: no saves, past the title
threedog state pos=0,0 time=12:00     # known place
threedog press moveForward 1.5         # walk (real key path, advances 1.5 s)
threedog press interact               # one key press (~0.117 s)
threedog step 2                       # let things happen
threedog js "engine.players.local.character.position.x > 1"   # state assertion: read the ✓ true / false
threedog shot --live after-walk              # only now look at pixels
```
The same steps as a file: `tests/scenarios/<name>.json` with `{ "press": …, "for": seconds }` (a key held), `{ "step": … }`, `{ "until": …, "within": s }`, `{ "expect": { path: value } }` (section 9).
- **State checks** (`op`, `expect`, `describe`, `js`): fast and exact, but they skip input. They prove rules, not that the player can reach them.
- **Simulated-input checks** (`press`, `engine.input.simulate`): bridge key events through the game's input path, never a physical keyboard/mouse. `verify` prints which layer each check ran on, what it did **not** prove (pointer lock and mouse look, real GPU/visuals, real FPS) and coverage (ops run vs defined; modules tested, indirect or untested; from `engine.dev.catalog()`); `scenario` prints the same, `--json` the full lists.
- **Visual checks** (`shot --live`, `shot`): the only ones that see the picture (exposure, color, UI overlap). Slowest; take them last.

For a changed end condition test the rule directly and check the affected transition from a nearby state. For example, after a respawn check that the player can move and no timer or lock remains. Label seeded states in the report. They cannot establish that a player can reach that state unaided.

Four common delays when checking a transition
- **Advance time yourself.** On a headless page the clock moves only on `step` and `press`, so `await player.walkTo(spot)` never returns. Start it,
  step, then await: `const w = engine.players.local.character.walkTo(spot); step(5); return await w`. A `js` script whose page clock stands still for 120 s ends with that reason.
- **Continue finishes after `press` returns.** The load is async, so the first lines of `press` on a title still say `windows open title`; the `Changed:` line and the next command show it closed. A load that waits on frames needs a `step` on a halted page.
- **Read why it was refused.** `interaction.use` fails with `inputLocked` and `facts: { by }` (`title`, `dialogue`, `settings`...), `tooFar` with the distance.
- **Press real keys when input is the question** (title menu, a hold); rules go through `op` and `state`. Feel, sound and (without a reachable GPU, the `shot` / `snap` line says) the picture are not verified: say so.

## 8. Windows / PowerShell notes
- **Quote commas**: PowerShell splits `pos=1,-8` into two arguments and the coordinates become NaN. Write `threedog state "pos=1,-8"` (the bridge
  reports an error and shows this tip when pos is not two numbers).
- Wrap the whole `js` expression in **double quotes** and use single quotes for strings inside: `threedog js "(engine.vars.get('score') ?? 0)"`.
  PowerShell expands `$variables` inside double quotes; to pass `$` literally wrap the whole thing in single quotes.
- **Write a command on a single line** (a multi-line here-string to a native command often returns nothing): separate statements with semicolons, or use `threedog js --file script.js`.

## 9. Speed, the command session, and checks in one call
The bin called directly is the fastest route (COMMANDS.md, first lines); `threedog play` also starts a small background process (the command session) that saves a little more per command; `play --stop` ends it with the server.

- `threedog js --file steps.js`: the whole test in one file, one round trip. Inside: `assert(cond, msg)`, `expect(v).toBe(x)` (also `toEqual`, `toBeCloseTo(x, tol)`, `toBeGreaterThan`), `step(seconds)`, `log(...)`, and `engine`. It prints the failures and one summary line, exit code 1 on failure:

```js fragment
step(2);
const before = engine.time.tick;
step(1);
expect(engine.time.tick).toBeGreaterThan(before, 'time advanced');
```

## 10. Several agents building at the same time: one worktree or folder each
- Each agent uses its own worktree / folder (`-w name`); a tool build is private to its run, so it cannot break another session's page.
- Another port (`npm run dev -- my-game --port 5000`) is found through `.threedog/dev.json`.

## 11. Let describe see the game's own state
A game's own state (score, number of targets, crops) is not in `describe` by default. **Small games use this**: register it in one line, no module needed:
```js
engine.describe.add('range', () => ({ score, targets: targets.length }));  // the returned handle's .remove() cancels it
```
Keep these callbacks read-only. When asking for project sections alone, `engine.describe('range')` can skip unrelated project callbacks. Reading an earlier section through `ctx.out` builds it on demand. Standard sections such as time can still need contributions from many hooks.

After that `threedog describe range` shows it, and `describe.text()` lists it before the module lines. The name must not collide with a core field or a module name;
a callback that throws shows `{ error }` for this item only. **Large games use modules** (29-modules.md): the module's `describe(e, ctx)` hook goes into `describe().<module name>`.

## 12. Safety
The browser bridge exists only in the dev server (`apply: 'serve'`); built and preview output contains no bridge code. The command entry point `POST /__threedog/cmd` accepts only local connections, requires the random token in `.threedog/dev.json`, the Host must
be localhost, and anything carrying an Origin (sent from a web page) is rejected.

## 13. Reuse in scenario tests
The bridge commands are built on one small driver, `{ evaluate(src, arg), screenshot(), reload?() }`. For your own tests, `import { pageDriver, runScenario } from '@threedog/tools/scenario'` gives the same driver for a Playwright `page` and runs a scenario file through it.

## 14. Describe snapshots instead of screenshots
A baseline is the gameplay part of `engine.describe()` saved as JSON (`<workspace>/tests/snapshots/<name>.describe.json`, commit it). `perf`, `loading`, `picture.writers` and the clock counters `time.tick` / `time.real` / `time.ambient` are dropped; numbers compare within a tolerance (default 0.5); a list of things with an `id` or `name` is compared by that key, so a
reordered `nearby` is not a change. A difference comes out as text, e.g. `player.x: 10 -> 14 (changed 4, tolerance 0.5)` or `nearby[Cow]: added {...}`.

```
threedog describe --save market-noon --only player,quests,nearby     # write / overwrite the baseline
threedog describe --diff market-noon --only player,quests,nearby     # compare the running page with it (exit code 1 if different)
```

In a test, one line (the page must already be in the state to freeze; use `engine.dev.halt()` and `engine.dev.step()` first):
```
import { expectDescribe } from '@threedog/tools/describe-snapshot';  // in the engine's own specs: '../../../tools/describe-snapshot.mjs'
await expectDescribe({ check, ev }, 'market-noon', { only: ['player', 'quests', 'nearby'], tolerance: { default: 0.5, player: 1 } });
```
Update after an intended change: `threedog test <name> --update-snapshots` or `threedog describe --save <name>`, and review the JSON diff before committing.

## 15. Show the latest errors: they carry a code, a fix and a doc page
Every error and warning the engine raises carries a stable **code**: `err.code`, `err.fix` (what to do) and `err.docs` (pages to read), and its message
ends with `[code]` (e.g. `time.every(seconds): ... [time-interval]`), so logs show it too. Messages the engine does not write (JavaScript's `... is not a function`, a browser 404) get the code of the hint whose pattern matches. The same data shows in `engine.dev.error`
(`{ where, message, code, fix, docs }`), the first line of `describe.text()`, `.threedog/errors.log` and `threedog errors` (`errors latest 3` = the last 3). A code never changes meaning.

## 16. Reusable scenarios
`engine.dev.state.apply({ time, weather, pos, ... })` (also URL parameters) sets up a scenario in one call; `engine.dev.state.define(name, params)` names a
combination so tests and scenarios reuse it.

## 17. MCP server: Claude Code, Cursor and other MCP clients
`threedog mcp` runs the dev bridge as an MCP server over stdio. Each command becomes a tool of the same name (22 tools: `play`, `status`, `describe`, `step`, `press`, `shot`, `inspect`, `op`, `reload`, `how`, `check`, `impact`, `catalog`, `lib_list`...) with these folded in: `describe` takes `save` / `diff`, `inspect` takes `target` scene / pixel, `status` takes `task`, `press` takes `for`, `op` with no name lists the offers, `verify` runs scenarios, `lib_list` takes `from` / `examples`) and returns the same text as the
command line (every default answer fits in about 4 KB; a bigger `data` payload names `threedog <cmd> --json`); `shot` also returns the PNG as an image, 480 px wide by default (`width` for more; the full file is saved). `picture_palette` and `picture_compare` need no game (recipe 26). It finds the dev server through `.threedog/dev.json`; with none running, call `play` (or `npm run dev`). It is a local client of the bridge, opens no port, and every check in section 5 still applies. `op` and `step` change the session and its saves only, never the level.

Universal stdio MCP config (`threedog init` writes all three files automatically — `.mcp.json`, `.cursor/mcp.json`, and `.vscode/mcp.json`; in the engine repository add `"-w", "<name>"` after `"mcp"`): <!-- r18-ignore-line -->
```json
{
  "mcpServers": {
    "threedog": {
      "command": "node",
      "args": ["node_modules/@threedog/tools/bin/threedog.mjs", "mcp"]
    }
  }
}
```
VS Code Copilot uses `"servers"` with `"type": "stdio"` in `.vscode/mcp.json`. <!-- r18-ignore-line -->
Client-specific CLI example (Claude Code, in the game folder):
```
claude mcp add threedog -- node node_modules/@threedog/tools/bin/threedog.mjs mcp
```

The `js` tool (arbitrary code in the page) is off by default; `threedog mcp --allow-js` enables it, for development only. Other options: `-w name`
(workspace), `--page /<page>.html` (page path).

## 18. When something happens: which tool
Tools: MCP, or `node node_modules/@threedog/tools/bin/threedog.mjs <cmd>` (`COMMANDS.md`). Errors: `.threedog/errors.log`, **read first when something breaks**.
- Not sure the engine has X -> `threedog how "<task>"`, `threedog catalog [id]`.
- An action failed -> its `code`, `facts`, `nextActions`.
- What is this object, why can't I click it -> `explain({ thing: id })`.
- Stuck, or a value is not what you set -> `describe().holds` / `.shared` / `.control`.
- What caused this -> `events.trace(name)`, `traceFocus(id)`.
- Placeholders (gray picture, capsule, boxes) -> the picture is not made yet: `picture/` (recipes 21, 20), code models (05), tuning (35).
- The picture looks wrong -> `engine.dev.viewMode('lighting')`, `describe().picture`, `threedog inspect materials`.
- Slow or stutters -> `threedog inspect perf`, `dev.viewMode('shaderCost')`.
- "... so the engine stopped writing it" -> your direct write owns it now: `engine.view.manual(key)`, `describe().owned` (recipe 21).
- Models made in code -> hot swap, `threedog gallery --shots` (recipe 20 §5); another game's art -> `threedog lib pull --from`.
- Verifying a change -> `describe.text()` for logic, shots for the picture, `threedog verify <scenario>` (read "not proven").
- Saves or time skips broken -> `checkSave`, `checkSkip`.
- Is it on screen, covered, lit, does it cast a shadow -> `threedog inspect seen <name>` (section 19).
- This must stay so (a range, with the reason) -> `threedog expect` (section 12).

## 19. Expectations: keep a number or threshold in range, with the reason (a guard so a value does not change again)
```sh
threedog expect shot.dark --max 0.35 --point night-view --why "path lost at 0.5"
threedog expect economy.gold --min 0 --why "negative = price ran twice"
threedog expect loading.failed.length --is 0 --why "a missing model hid the item"
```
A `describe()` path (`shot.*` needs `--point`); `threedog shot --point night-view` and `threedog test` check it: **holds**, **fails** (reason printed), **missing** (no such path) or **unmeasured** (another renderer's `shot.*`, listed). Snapshots (7) compare a whole run, scenarios (6) drive a play, `Picture intent` states a look; this keeps one number and why. The same value and point again edits it, showing the old reason; `expect drop` removes it.

**Picture facts without a picture: `seen.<target>.<fact>`.** `engine.dev.inspect.seen(target)` (CLI `threedog inspect seen <name>`) reads one object off three.js: no pixels, no shot, the same on every renderer. The target is a thing id, an object name or an Object3D.
```sh
threedog expect seen.hero.visible --min 0.6 --point gate --why "the gate frame hid the hero in the intro"
threedog expect seen.hero.shadow --min 0.5 --why "a floating look when the sun lost castShadow"
threedog expect seen.chest.lights.torch --min 0.5 --why "the chest must read as lit at night"
```
| Fact | Judged by | Wrong when (limits) |
|---|---|---|
| `found` | a thing id, an object name or the Object3D, in the scene | - |
| `drawn` | any Mesh / Points / Line / Sprite under it passes the `inspect scene` check (visible flags, layers, material, geometry, frustum, fog) | shader discards and UI on top are not seen |
| `inView` | its world box meets the camera frustum | a box is bigger than the shape: a corner in view counts |
| `screen` | share of the screen its surface covers (0..1): 10x10 camera rays over its screen box | a part thinner than a tenth of its box can fall between rays (reads smaller) |
| `visible` | of those rays that meet it, the share where it is the first opaque thing (0..1) | glass (transparent, opacity < 1) never covers; an alphaTest cut-out covers as solid; a TSL `positionNode` move is not seen |
| `lit` | how many direct lights (directional, point, spot, rect area) reach it: on, in `distance`, inside a spot's cone, and, for a light that draws a shadow map, not stopped by a castShadow mesh | a light without a shadow map lights through walls (three does too); material must take light |
| `lights.<name>` | per named light, the share of its rays that reach it (ambient / hemisphere: 1 when on) | same |
| `shadow` | for the best shadow-drawing light: the share of its rays through the target's castShadow parts that land on a receiveShadow, lit surface inside the light's shadow camera (0..1) | shadow-map resolution and bias are not modelled; a cascade light counts as covering everywhere |

Every fact below 1 / false carries `why.<fact>` = { code, text, fix } (`seen-covered` naming the cover, `seen-receiver-off`, `seen-caster-off`, `seen-shadows-off`, `seen-light-blocked`, `seen-light-out-of-range`, `seen-unlit-material`, or the `inspect scene` reason such as `hidden-self` / `outside-frustum`), and a failed expectation prints it. Cost: about 100 camera rays plus 64 per direct light, on call only.

## 20. Capability catalog: ask what the game can do before reading docs
`engine.dev.catalog()` answers "which modules are here, what can they do, what do they save, how do they keep time" from the registrations
that already exist: module definitions (`requires`, `optional`, `stage`, hooks), `engine.ops.define`, `engine.saves.define`,
`engine.describe.add` and params schemas. There is no second list to keep in sync: a removed op is gone from the catalog at once.

## 21. Ask: what the player can do here and why not; which effects, modules and ops exist and can be turned on
```js
engine.dev.catalog();  // short list: [{ id: 'sky', kind: 'module', state: 'running', stage: 'environment', ops: [], saves: ['sky'], time: 'fixed+skip' }, ...]
engine.dev.catalog('shop');  // one module expanded (below)
engine.dev.catalog('shop.buy');  // one op: args schema, reasons, can / offers / undo / net, its last attempt
engine.dev.catalog({ find: 'throw' }); // the short list filtered by id, label, op or save name
engine.dev.catalog('core');  // what the engine registered itself (time.skip, clock, random...); 'game': what game code registered outside modules
engine.dev.catalog('picture');  // the picture menu: what the picture could turn on (below)
```
In dev and tests `catalog` is ready when `start()` resolves. In a production build it sits in the lazy inspect chunk with `engine.dev.inspect.scene` and the rest: `await engine.dev.loadTools()` once first (a call before that throws `inspect-loading`).
**The picture menu** (`engine.dev.catalog('picture')`, `threedog catalog picture`): one row per picture capability, three's own (fog, environment map, tone curve, shadows…) and each `@threedog/post-effects` effect: on now, can it run here, a rough cost class, one way to turn it on, the recipe section, its main limit; then the combination checks (effects that clash or do the same job twice). Capabilities only: no row says how strong or which color. A game module with a capability's name (the template's `picture` module) is a prefix away: `catalog('module:picture')`.
CLI: `threedog catalog`, `threedog catalog shop`, `threedog catalog --find buy` (`--json` for the data); it adds the files: `source` (where `name: 'shop'` or `define('shop.buy'` is written), `api` (the generated api page), `recipes` and
`examples` that use `engine.shop`. MCP: one `catalog` tool, same arguments.

A module entry has: `state`, `stage`, `runIndex` (place in `engine.dev.moduleOrder`), `critical`, `requires`, `optional` (`{ name, installed, lost }`),
`params` (schema, default and the value in use), `ops` (`{ name, desc, args, failures }`), `saves` (`{ key, version, migrates }`),
`time` (`hooks`, `step: 'fixed' | 'frame' | 'none'`, `skip`), `queries` (`describe().<id>`, names added with `describe.add`, the api's public names) and
`problems`, such as "no skipKind" (the module does not say how `engine.time.skip` advances it) or an `optional` module that is missing.

`threedog catalog <id>` lists each param as `key:type=default — sentence`: the type (for `any` params) and sentence are read from the module's api page (its options typedef JSDoc), so the schema keeps only names, defaults and checks; a param with no sentence shows `(no doc)` and counts as a problem (rule R38 lists the modules).

Who owns what: an op, save part or describe name registered while a module's `install()` or `init()` runs belongs to that module; so does an op named
`<module>.verb` or a save part keyed by the module name. Everything registered before the first `engine.use` is `core`; the rest is `game`.

## 22. Declare args once (ops)
An op arg is `'int?'` or the full schema `{ type, default, min, max, values, desc, optional }`. The same object validates the call in dev, fills the
default before `can` and `run`, and is what the catalog and `threedog catalog` show, so the code never needs `n = 1` in two places.
```js
const PRICE = { bread: 2 };
engine.ops.define('shop.buy', {
  atomic: true,
  args: { item: 'string', n: { type: 'int', default: 1, min: 1, max: 99, desc: 'how many' } },
  can: (e, { item, n }) => e.inventory.of().count('gold') >= n * PRICE[item] ? true : 'noMoney',
  run(e, { item, n }) {
    e.inventory.of().change('gold', -n * PRICE[item]);
    return e.inventory.of().change(item, n).added === n ? n : { ok: false, code: 'bagFull' };
  },
  reasons: { noMoney: 'Not enough gold', bagFull: 'No room in the bag' },  // the failure codes the catalog lists
});
engine.ops.run('shop.buy', { item: 'bread' });  // n: 1; with n: 0, dev throws "n must be >= 1" and release returns { ok: false, code: 'badArgs' } (run never starts)
```

## 23. Declare module options once (`readParams`)
```js
import { readParams } from 'threedog';
const PARAMS = { radius: { type: 'number', default: 2, min: 0, desc: 'pickup reach in m' }, sound: 'string?' };
export const magnet = (opts) => {
  const o = readParams('magnet', PARAMS, opts);  // wrong type / out of range throws [module-params] with the fix; an unknown key throws in dev and warns once in a release build
  return { name: 'magnet', type: 'rules', params: PARAMS, options: o, stage: 'gameplay', install(e) { return { radius: o.radius }; } };
};
```
`params` and `options` on the definition are what `engine.dev.catalog('magnet').params` reads; `engine.use` re-checks them in dev for a definition built by hand.
The schema types are those of op args plus `object`, `array` and `function` (options may hold callbacks; op args may not).

## 24. Debugging with it
"Why does the throw fail": `threedog catalog combat.throw` shows its args, the failure codes it can return and its last attempt with the reason;
`threedog explain op combat.throw ...` (recipe 03) then says why for given args. "Does sleeping advance my crops": `threedog catalog crops` shows the
time hooks; a `fixed` hook without `skip` is listed under problems (recipe 29).

## 25. "How do I get this effect": `threedog how`
Translate the task to English. In a Native project, start with the local topic and its schema. Check session methods against a matching session. Shared references need a separate check for Native prerequisites.
For Web, `threedog how "rain"` (the MCP tool `how` is the same answer) scores the words of the task against the AI.md task rows and the recipe headings, then leads with one
recommended route. That is a first read, never the only allowed way. Under it: whether the route is installed in this game (the game's `engine.use` calls, or the page's catalog when
one is attached), which dependency is missing, a minimal example, and the next route when it does not fit. `--full` lists the other routes with their paragraphs, your library's
entries and this game's own modules. It works with no page and answers the same every run. Words match at a word start (`rain` does not hit `terrain`). A weak match
recommends nothing. Split the request or use `threedog how --browse`.

## 26. Why is this mesh this colour? (material provenance)
`engine.dev.inspect.scene()` / `threedog inspect scene` list, for each mesh, one `material:` line and the renderer line (tone mapping, exposure; the same text as `describe().render`). Diagnostics only: nothing about the picture changes.

```
renderer: aces (game) exposure 1.1 shadows pcf
✓ roof [Mesh] (4, 3, 0) r=2 · MeshLambertMaterial/roof
    material: roof from game · MeshLambertMaterial #3b5168 · map x color #3b5168 (vertexColors off) · map (base colour)
      note: map already carries colour and color #3b5168 is not white: the result is map x color (fine when it is a tint)
```

- `from` is `engine` (a neutral material the engine made) or `game`.
- `--json` carries `material.info[]` per mesh: role, from, type, color, maps (base colour vs detail), vertexColors, side, transparent, opacity, colorPath, notes.
- The tint note is not an error: a map times a non-white colour is how tinting works.

## 27. When to write plain three.js directly, and which integrations you lose
Plain three.js is always allowed (`engine.scene`, `engine.renderer`, `engine.camera` are the real objects; `engine.add(obj, { id })` keeps it saveable). Write it directly for a one-off effect, a special mesh, a shader nothing else shares. What you give up depends on how the material or pass was made:

| You wrote | Not applied to it |
|---|---|
| `new THREE.MeshStandardMaterial(...)` with no `applyEffects` | wind sway, snow and season cover, the cloud shadow, lighting and detail, `dev.viewMode` modes |
| your own `EffectComposer` / render call to the canvas | the engine yields the frame (`[own-frame]`), so `engine.gfx.post` effects, adaptive resolution, photo mode, `describe().render.post`; keep them with `engine.gfx.post.add(pass)` instead |
| `renderer.toneMappingExposure = x`, `scene.fog = ...` | the debug layer's restore (`engine.dev.override` gives the old value back) |

The engine adds nothing to your materials. The cloud shadow is a signal (`engine.gfx.uniforms.uCloudShadow`, `uCloudShadowScale`, `uCloudShadowSpeed`) and a function: `applyEffects(mat)` gives a lit three.js material the engine's term (darkens under the drifting clouds like the engine's ground, on WebGL and WebGPU); your own shader calls `threedogCloudShadow(worldPos)` (recipe 22). Clouds dim the sun only (directional lights, every cascade): a `PointLight` lamp or torch is never shaded. At 0 a uniform branch skips the cloud noise. Snow and season cover work the same way: `applyEffects(mat, { season: 'ground' })` (`'foliage'` for leaves).
Keep the integrations by going through the engine: `applyEffects(mat, { wind, season, detail, lighting, patches })` on your material, `engine.gfx.post.add({ name, node, slot })` for a screen effect.

## 28. One id, everything: explain and the three kinds of change
```js
engine.explain({ thing: 'chest-home' }).detail;  // CLI: threedog explain thing chest-home --full (MCP: explain); the same JSON
// { id, kind, owner, definition: { at: 'content/props.js:14', template, templateAt, level?, node?, spawned? }, model, materials: [{ role, name, from, keys }],
//   state, rules: { blocksMovement, pickable, interact, height }, ops: [{ op, desc, args }], saved: { tier, keeps, loses }, change: {…}, overrides? }
```
`ops` lists the ops whose definition names this id, kind or template in the optional `targets` field (`engine.ops.define('chest.toggle', { targets: 'chest', … })`; `'*'` = any thing, which `thing.set` / `thing.remove` use). `definition.at` is null in release builds and for code run without a file (page `eval`). `text` says in one line where the id comes from and how to change it for good; `detail` has type `ThingExplanation`. The same `engine.explain` answers an op, a quest, a value, a module and a capability (recipe 03).

| Kind | How | Lasts |
|---|---|---|
| Game state (a chest opens, a door moves) | an op: `ops.run('chest.toggle', { id })`, `thing.set`, `thing.remove` (section 4b) | by the thing's save tier |
| Permanent edit (another model, place, material) | content entry: `threedog content set <id> <field> <json>` (below); template or `engine.add` line: edit the file:line `explain().change.permanent` prints; then reload | forever |
| Diagnostic override ("show me without it") | `engine.dev.override(owner, id, { visible: false, material: 'flat' \| 'wire', apply })` | until `handle.remove()` / `engine.dev.clear(owner)`; never saved |

```js
engine.add(new THREE.Group(), { id: 'windmill' });  // any registered object (an id from engine.add or a world record)
const h = engine.dev.override('ai-session', 'windmill', { material: 'flat' });  // unlit base colour: is the colour wrong, or the light?
engine.dev.override('ai-session', engine.players.local.character.root, { visible: false });
engine.dev.override('ai-session', engine.renderer, 'toneMappingExposure', 3);  // any three.js value: (object, key, value); held above picture code until remove()
engine.describe().scene.overrides;  // [{ owner, target, material: 'flat' }, …]: the screen differs from the real state while this is non-empty
h.remove(); engine.dev.clear('ai-session');  // clear removes every override of that owner (and its viewMode) and nothing else
```
`apply(obj)` may return its undo function; view modes use the same owner mechanism. Overrides never touch game state, ops or saves.

`threedog content set cabin x=12 z=3 place=home --in props` writes a permanent change into the content entry: several fields in one call (one write, one check, all or nothing; values are JSON, a bare word is a string; `-w game` or `--dir folder` picks the game; `--dry` only shows it). It edits just that value in place (comments and spacing stay), adds a missing field, checks the one file it wrote (reverting on failure; full check: `npm run check`) and tells you to reload. `--expect x=5` refuses the write when the file no longer has the value you saw (someone else changed it). `content add props id=crate-7 template=crate x=1 z=2` appends one entry at the end (always with an id; `--file content/props/town.js` picks the part of a folder kind) and `content remove <id>` deletes one. Fields are the content file's names (`x`, `z`, `y`, `rot`, `scale`, `template`, `place`, `model`), not the record's `position`. It refuses, and says why with the line, for an entry built by code (loop, spread, computed value), an id matching several entries (`--in props`), or an add / remove that would shift entries whose id is their position. A placed entry wins over a template or npc of the same name. 
