// Test page: the engine with no style, no model and no terrain generator. Everything should be the neutral placeholder picture
// (gray capsules, gray boxes, flat gray ground at y = 0, technical render baseline) and each missing piece warned once with its fix.
import { createEngine, world, colliders, followRig } from '../../index.js';
import { characters, interactions, inventory, pickups } from '@threedog/kits/rpg';
import { terrain } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';

const warns = window.placeholderWarns = [];
const warn = console.warn;
console.warn = (...a) => { warns.push(String(a[0])); warn(...a); };
const engine = window.engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact, ...presets.bindings.inventory }, canvas: document.getElementById('view'), ui: { loading: false }, saveKey: 'test-placeholders', adaptiveResolution: false });
engine.use(world(), terrain({ viewDistance: 100 }), colliders(), characters(), interactions({ ...presets.interactions.nearest }), inventory(), pickups());
engine.cameras.add(followRig());
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: { x: 0, z: 0 } } });
engine.characters.npcs.add({ id: 'walker', name: 'walker', position: [3, 0, -2] });
engine.inventory.define('gem', { name: 'gem' });
window.gemPickup = engine.world.add({ kind: 'pickup', position: { x: -2, z: 2 }, pickup: { give: 'gem' } });
engine.world.add({ kind: 'pickup', position: { x: 1.5, z: 3 }, pickup: { give: 'gem' } });
await engine.start();
