# Review the picture at play distance

Start with the intended experience. What should the player notice, what can stay quiet, and what should change in motion? View the whole frame, then inspect a crop or adjacent frames when needed. Compare like cameras and exposure. [Recipe 26](recipes/26-judge-picture.md) has the capture and inspection commands.

## Check technical causes

- Can you see a surface through a closed joint, a shadow detached from its caster, or a silhouette disappearing in motion? Isolate geometry, normals, transparency, shadow coverage and sampling before changing the grade.
- For unexpected dark areas, compare the same view with fixed exposure. Check color spaces, light direction, environment, indirect light and local occlusion separately. An unoccluded fill can erase the shape of a room.
- When a style changes, compare the same mesh and camera. Did the new material intentionally change lighting, or did the whole exposure, shadow or AA path change?

## Choose the visual hierarchy

- **Detail and style.** Do differences in shape, edge treatment, scale or texture help the player distinguish the subject? A detailed hero, a flat backdrop and a character-only outline can work together.
- **Light and color.** Can you explain the highlights and shadows with the intended sources? Multiple keys, black shadows, saturated colors and limited palettes are valid choices.
- **Distance and focus.** Does the composition separate what matters through overlap, perspective, contrast, motion or color? A dark ridge against a bright sky can read better than pale fog. A strategy view may need several equally visible targets.
- **Shape.** Check negative space and silhouette before adding detail. If every cloud reads as a disc or every mountain as the same cone, try a continuous surface or varied profiles before adding effects.

Pixel statistics help locate changes. They cannot decide whether the frame works. Verify the intended result in the image and preserve intentional exceptions.
