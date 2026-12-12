// Audio owners: one writer per thing. Music rules vs flow state music and the game's own play() / stop() (override owns the track);
// bus volumes are shared values (game layer x settings layer); the adaptive switch is the game's alone.
const READY = { timeout: 60000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const specs = [
  {
    name: 'Audio owners: flow state music and play() / stop() under rules go through override; leaving the state hands the rules back',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.ready, null, READY);
      await ev(() => { engine.flow.define('boss', { music: 'fight' }); engine.flow.define('hush', { music: null }); });
      await sleep(400);
      check('rules pick calm first', await ev(() => engine.audio.music.current) === 'calm');
      await ev(() => engine.flow.go('boss')); await sleep(800);   // hold 0, interval 0.1: the rules would have switched back long ago
      check('flow state music stays after the rules ran', await ev(() => engine.audio.music.current) === 'fight');
      await ev(() => engine.flow.go('hush')); await sleep(800);
      check('flow music: null stays silent under rules', await ev(() => engine.audio.music.current) === null);
      await ev(() => engine.flow.go('playing')); await sleep(800);
      check('leaving the state hands the rules back', await ev(() => engine.audio.music.current) === 'calm');
      const r = await ev(async () => {
        const m = engine.audio.music, o = {};
        const w = await __t.warns(() => { m.play('fight'); });
        o.warn = w.warns.filter(x => /music-rules-override/.test(x)).length;
        await new Promise(r => setTimeout(r, 600)); o.play = m.current; o.ov = m.state.override;
        m.stop(); await new Promise(r => setTimeout(r, 600)); o.stop = m.current;
        m.override(false).remove(); await new Promise(r => setTimeout(r, 600)); o.back = m.current;
        return o;
      });
      check('[guard] play() under rules is an override and says so once with a code', r.warn === 1 && r.play === 'fight' && r.ov === 'fight', JSON.stringify(r));
      check('stop() under rules holds the silence until the override handle is removed', r.stop === null && r.back === 'calm', JSON.stringify(r));
    },
  },
  {
    name: 'Audio owners: unloading flow in a state with music hands the rules back, and a later override is not taken',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.ready, null, READY);
      await ev(() => { engine.flow.define('boss', { music: 'fight' }); engine.flow.go('boss'); });
      await sleep(300);
      const held = await ev(() => engine.audio.music.current);
      await ev(() => engine.unuse('flow')); await sleep(800);
      const back = await ev(() => engine.audio.music.current);
      await ev(() => { engine.use(__flow()); engine.flow.define('boss2', { music: 'fight' }); engine.flow.go('boss2'); });
      await sleep(300);
      const late = await ev(() => { engine.audio.music.override('calm'); engine.unuse('flow'); return engine.audio.music.state.override; });
      await sleep(800);
      check('flow music holds the track while the state stands', held === 'fight', held);
      check('unloading flow gives the music rules back', back === 'calm' && await ev(() => engine.audio.music.state.override) !== 'fight', back);
      check('a later override is not removed by the unload', late === 'calm', String(late));
      await ev(() => { engine.audio.music.override(false).remove(); engine.use(__flow()); });   // leave the page as it was
    },
  },
  {
    name: 'Audio owners: bus volumes are shared values; the player slider multiplies the game volume and nothing is written back on unload',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.ready, null, READY);
      const r = await ev(() => {
        const e = engine, a = e.audio, o = {};
        e.settings.set('vol.music', 0.3); a.setVolume('music', 0.6);
        o.mul = a.levels.music; o.shared = Object.keys(e.describe().shared ?? {}).filter(k => /audio\.volume\.music|render\.adaptive/.test(k));
        a.setVolume('music', 0.2); o.mul2 = a.levels.music;
        e.settings.reset('vol.music'); o.reset = a.levels.music;   // the player slider back to 1: the game value alone
        e.settings.set('vol.music', 0.5);
        e.unuse('settings'); o.afterUnuse = a.levels.music;       // the game 0.2 stays, the player entry is gone
        e.view.adaptive.on = true; o.on = e.view.adaptive.on;
        return o;
      });
      check('slider 0.3 x game 0.6 = 0.18 (D1: multiply), and the game later value is also scaled', Math.abs(r.mul - 0.18) < 1e-6 && Math.abs(r.mul2 - 0.06) < 1e-6, JSON.stringify(r));
      check('reset hands the game value back', Math.abs(r.reset - 0.2) < 1e-6, JSON.stringify(r));
      check('unloading settings keeps the game value (nothing is written back)', Math.abs(r.afterUnuse - 0.2) < 1e-6, JSON.stringify(r));
      check('describe().shared lists the volume point', r.shared.includes('audio.volume.music'), JSON.stringify(r.shared));
    },
  },
  {
    name: "Audio owners: the adaptive switch is the game's alone: settings have no row for it, a preset leaves it, unloading settings changes nothing",
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.ready, null, READY);
      const r = await ev(() => {
        const e = engine, a = e.view.adaptive, o = {};
        a.on = true; o.start = a.on;
        // the player no longer has an adaptive switch: auto quality is the quality row's 'auto', the rest of the ladder is the player's pinned levels
        try { e.settings.set('adaptive', false); o.row = 'no throw'; } catch (err) { o.row = err.code; }
        o.afterRow = a.on;
        e.settings.applyPreset('low'); o.preset = a.on;
        e.settings.applyPreset('auto'); o.auto = a.on;
        a.on = false; o.gameOff = a.on;
        e.unuse('settings'); a.on = true; o.after = a.on;
        o.point = e.mod.has('render.adaptive');
        return o;
      });
      check('settings have no adaptive row: writing it throws, the switch stays the game\'s', r.start === true && r.row === 'settings-row' && r.afterRow === true, JSON.stringify(r));
      check('a preset or auto does not write the game\'s adaptive switch; unload leaves the game in charge', r.preset === false && r.auto === true && r.gameOff === false && r.after === true && r.point, JSON.stringify(r));
    },
  },
];
