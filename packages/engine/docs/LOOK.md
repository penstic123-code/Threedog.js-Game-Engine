# Look principles: eight checks on a shot

Judgements, not settings. Each one says what to look for in a shot and how it usually goes wrong; none of them picks a style, a palette or a value.
A style may break one on purpose (DESIGN.md says so); then it is a choice, not a mistake. They hold for every art direction and for both the 3.x and
the 3dog.native picture. Where they sit in the work: the loop of [recipe 26](recipes/26-judge-picture.md) §1 (numbers first, then one image per round);
the numbers with a physical source are its "Physical anchors"; everything else is matched to the reference picture.

- **Even detail density.** Things at the same distance carry about the same amount of detail (texels, polygons, small shapes). Check: cover each
  object in turn; none should look sharper or blurrier, busier or emptier than its neighbors. Wrong: a high-detail hero prop on low-texel ground, one
  photo texture among painted ones, a dense tree beside a flat-shaded rock.
- **One style, not a mix.** Shading model, line weight, texture language and edge softness agree across all assets. Check: look at the shot in
  grayscale and look only at how edges and shading behave. Wrong: a glossy physically based asset in a toon scene, outlines on characters only,
  pixel art beside smooth gradients.
- **Clear value layers.** Foreground, play space and background sit at distinct brightness levels, and the main shapes separate in grayscale.
  Check: the `picture` numbers of a shot (contrast p5-p95, near-black and clipped shares) and a squinted grayscale look at the big shapes. Wrong:
  everything mid-gray (flat), or black shadows and white highlights everywhere (noisy).
- **One focal point.** The eye goes first to what the game wants (the player, the goal), by the strongest contrast, saturation or light there.
  Check: blur the shot (squint) and see where the brightest or most saturated patch is. Wrong: a glowing prop, a bright sky band or a saturated
  decal outshines the player.
- **Colors as a set.** A few colors from one palette (`picture/palette.js`), with shadows and highlights shifting hue the same way everywhere.
  Check: `threedog picture palette` on the shot gives a handful of clusters that match the palette, no stray hue. Wrong: each asset brings its own
  saturated color, or shadows go blue on one object and brown on the next.
- **One light direction.** Every lit side, cast shadow, rim and painted highlight agrees with the key light. Check: `engine.dev.viewMode('lighting')`,
  and follow three or four shadows: they point the same way and their length matches the sun's height. Wrong: shading baked into a texture that
  disagrees with the real sun, a second light of the same strength from the other side.
- **Believable scale.** Doors, steps, trees and texture patterns match the body size of the player (an adult is about 1.7 m). Check: a shot with
  the character beside a door and a tree; tiling repeats against a known size. Wrong: bricks the size of a head, grass blades taller than the knee,
  a stair step of half a meter.
- **Far things fade.** With distance, contrast and saturation drop and colors move toward the sky or haze color (aerial perspective; the physics is
  Koschmieder's law in recipe 26 "Physical anchors"). Check: hills or buildings at several distances in one shot; each step back is lighter and closer
  to the horizon color. Wrong: far hills as dark and saturated as near ones, or haze that starts at the player's feet.
