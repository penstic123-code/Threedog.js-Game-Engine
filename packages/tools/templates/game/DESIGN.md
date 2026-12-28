# __NAME__: design

<!-- Record agreed design decisions here as they arise. Skip unused sections.
     The generated GAMEMAP.md includes this page. Edit the original here. -->

**Pitch**: one sentence on what the player does and why it is fun.

**For whom**: who plays it and what they get from it.

**Not doing**: what this game leaves out on purpose, one line each (a feature nobody asked for starts here, not in code).

**Done for this version**: the playable, shot-checked state where this version stops.

**Core loop**: (not written yet)

**Why this version**: the main trade-off behind the chosen scope.

**Pillars**
- One line per thing the game must never lose.

## Loved / Not for this game
<!-- What moves the user in this game, and what is reasonable elsewhere but wrong for this work. The shot check's taste judgement reads this list and
     the rest of DESIGN.md, never a technique example. One line each; add to it whenever the user reacts to a shot. -->
- Loved: (not written yet)
- Not for this game: (not written yet)

## Picture and controls
<!-- Choose for this game. The options below depend on the starter and enabled services. -->
<!-- Optional: the one line the shot's picture check reads a wish from (the table below is for people, it is not read). Words:
     bright, dark, high-contrast, low-contrast, saturated, muted, strong-light, dark-nights, bright-nights, no-glare, no-pitch-black. -->
Picture intent (optional): (none)

| Item | Choice | Options (engine name) |
|---|---|---|
| Reference images | (not chosen) | 1-3 images or games whose picture to aim for (art/reference/) |
| Style | (not chosen) | the project’s visual code (picture/index.js where present) |
| Ground shading | (not chosen) | smooth · texture (color map, clean color borders) · flat (one color per triangle, faceted) — `engine.gfx.terrain.material` · own three.js material / shader on the terrain mesh |
| Character body | (not chosen) | placeholder capsule (prototype only, not a finished picture) · procedural asset · own GLB from Blender — `{ model }` |
| Asset sources | (not chosen) | per kind (ground and terrain textures, vegetation, characters, props and buildings, effects, sounds): you make or specify · you provide (anything you choose, from anywhere) · generated (procedural code or tools, you confirm) · mix. The AI recommends with reasons; it does not pick an asset library or someone else's style on its own |
| Materials and palette | (not chosen) | colors per material, lambert (matte) · toon (banded) · standard (PBR) · unlit · own three.js material / shader (__OWN_SHADER__) — `picture/` |
| Sky and time of day | (not chosen) | fixed time or day/night cycle, sky colors, fog — `picture/` reading the signals (recipe 21), `scene.fog`, sky presets · own three.js sky (`engine.gfx.sky.replace(mySky)`) |
| Lighting and shadows | (not chosen) | sun strength and color, shadow type and softness — `picture/` (recipe 21), `engine.gfx.shadows`, `engine.gfx.sky.environment` · plain three.js lights |
| Post effects | (not chosen) | none · bloom · outline · ao · color grading — `engine.gfx.post.add` · __OWN_POST__ |
| Camera and controls | (not chosen) | follow (pointer lock or drag) · first person · top-down / rts · fixed · own camera and controls (recipe 07, sections 6-7) |

## Systems
| System | One line | Detail |
|---|---|---|
