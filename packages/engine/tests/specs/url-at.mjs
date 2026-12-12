// ?at=<place>: past the start screen, at a named place, with the game's camera there at once. Headless, so game time moves only on step: an easing camera has
// not moved by itself when the state is applied, and a rig that missed the jump shows up as a camera still at the spawn point.
export const specs = [
  {
    name: '[guard] URL at: ?at=<place> skips the title, stands the player at the place after session:start, and the follow camera is there on the first frame',
    url: '/tests/ui/index.html?mode=default&at=pier&threedog-headless',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        engine.dev.step(1 / 60);
        const p = engine.players.local.character.position, c = engine.camera.position, out = { open: engine.ui.isOpen('title'), playing: engine.session.playing, x: p.x, z: p.z };
        out.camera = Math.hypot(c.x - p.x, c.z - p.z);
        const live = engine.cameras.live().rig; out.rig = live.kind; out.reach = live.distance;
        try { await engine.dev.state.apply({ at: 'nowhere' }); out.unknown = 'no error'; } catch (e) { out.unknown = e.code; out.names = /pier/.test(e.message); }
        return out;
      });
      check('title closed and a run started', !r.open && r.playing, JSON.stringify(r));
      check('the player stands at the place, not at the spawn', r.x === 20 && r.z === -12, JSON.stringify(r));
      check('the game\'s own camera is on the player', r.rig === 'follow' && r.camera <= r.reach + 0.5, JSON.stringify(r));
      check('an unknown place stops with the list of places', r.unknown === 'content-place' && r.names, JSON.stringify(r));
    },
  },
  {
    name: '[guard] URL at: without a module that knows places, at is refused and says why, instead of quietly staying at the spawn',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const r = await ev(() => engine.dev.state.apply({ at: 'pier' }));
      check('at is refused with the reason', r.ok === false && r.refused.some(x => x.key === 'at' && /no installed module/.test(x.reason)), JSON.stringify(r));
    },
  },
];
