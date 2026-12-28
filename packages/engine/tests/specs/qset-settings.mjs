// [guard] Graphics settings are one row per precision point 'gfx.<name>' (render/graphics.js): a game's own effect joins presets, the menu and the saved
// choice like the engine's; presets are the game's table (changed, added, taken out); the quality row says 'auto', a preset, or 'custom'.
// Why: before, a fixed preset table of switches plus one 'tier' value scaled every effect together, so a player could not lower shadows alone and
// a game's own effect had no row at all.
const J = JSON.stringify;

export const specs = [
  {
    name: '[guard] settings ownership: failed and repeated rows, slider preview, hidden choices and missing storage',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, E = T.mk(T.createEngine, 'setting-owners'), out = {};
        const storageKey = E.storageKey('settings'), point = 'post.probeFx.enabled', levels = ['low', 'high'];
        const storage = E.host.storage();
        storage.setItem(storageKey, JSON.stringify({ v: 2, values: { quality: 'low', probeFx: false, 'gfx.probeFx': 'low' } }));
        try {
          E.use(T.all.settings({ sections: [{ id: 'graphics', omit: ['quality', point, 'gfx.probeFx'] }, 'controls'] }));
          await E.start();
          const S = E.settings;
          E.mod.define(point, { kind: 'value', base: true, save: false });
          E.mod.define('gfx.probeFx', { levels, unnamed: 'high', switch: point });
          out.hidden = S.get('quality') === 'auto' && E.mod.get(point).value() && !E.mod.get('gfx.probeFx').has('settings');
          S.reset();
          const saved = JSON.parse(storage.getItem(storageKey)).values;
          out.preserved = saved.probeFx === false && saved['gfx.probeFx'] === 'low' && saved.quality === 'low';
          const fails = fn => { try { fn(); return false; } catch (e) { return e.code === 'settings-row'; } };
          const flag = E.mod.define('probe.enabled', { kind: 'value', save: false, settingsSet: true }).point;
          const custom = S.define('once', false, { limits: 'probe.enabled' });
          const limited = flag.has('settings'), replacement = S.define('once', true);
          custom.remove();
          out.once = limited && !flag.has('settings') && S.get('once') === true;
          replacement.remove();
          try { S.define('detailTest', 'high', { levels, switch: null, apply() { throw Error('setup failed'); } }); }
          catch (err) { out.failed = err.message === 'setup failed' && !E.mod.has('gfx.detailTest'); }
          const row = S.define('detailTest', 'high', { levels, switch: null });
          out.duplicate = fails(() => S.define('gfx.detailTest', 'high', { levels, switch: null }));
          row.remove();
          out.released = !E.mod.has('gfx.detailTest');
          const camera = S.defineSection('camera'), sensitivity = E.mod.get('look.sensitivity'), base = sensitivity.value();
          S._handleUIAction({ type: 'rangeInput', key: 'camera.sensitivity', value: 2 });
          out.preview = sensitivity.value() === base * 2 && !('camera.sensitivity' in JSON.parse(storage.getItem(storageKey)).values);
          S._handleUIAction({ type: 'rangeChange', key: 'camera.sensitivity', value: 2 });
          camera.remove();
          out.off = sensitivity.value() === base;
          S.defineSection('camera');
          out.reinstalled = sensitivity.value() === base * 2;
          const original = E.host.storage;
          try { E.host.storage = () => null; out.unsaved = S.save() === false; }
          finally { E.host.storage = original; }
          E.unuse('settings');
          out.gone = !sensitivity.has('settings');
          return out;
        } finally { E.dispose(); storage.removeItem(storageKey); }
      });
      check('failed rows unwind, ordinary rows transfer ownership and level names stay unique', r.failed && r.duplicate && r.once && r.released, J(r));
      check('hidden choices survive reset without taking control', r.hidden && r.preserved, J(r));
      check('preview takes effect once and the tab gives it back', r.preview && r.off && r.reinstalled && r.gone, J(r));
      check('missing storage reports a failed write', r.unsaved, J(r));
    },
  },
  {
    name: "[guard] settings: a game's level row joins its presets; presets changed / added / taken out; one row moved reads 'custom'; 'auto' unpins; stored choice and old keys read back",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const presets = { low: { myGlow: 'low' }, handheld: { shadows: 'low', myGlow: 'low', renderScale: 0.5 }, ultra: null };
        const make = async () => {
          const E = T.mk(T.createEngine, 'qset-settings');
          E.use(T.all.settings({ presets }));
          const seen = [];
          E.settings.define('myGlow', 'high', { levels: ['low', 'high'], switch: null, apply: l => seen.push(l), menu: 'graphics' });
          await E.start(); E.dev.step(0.05);
          return { E, seen };
        };
        const K = T.mk(T.createEngine, 'qset-settings'), key = K.saves.storageKey('settings'); K.dispose();
        localStorage.removeItem(key);
        let { E, seen } = await make();
        out.table = Object.keys(E.settings.presets);
        out.start = { quality: E.settings.get('quality'), glow: E.gfx.quality.get('myGlow'), device: E.gfx.quality.presets()[E.gfx.quality.devicePreset]?.myGlow ?? 'high', by: E.gfx.quality.describe().myGlow?.by, seen: [...seen] };
        E.settings.applyPreset('low');
        out.low = { quality: E.settings.get('quality'), glow: E.gfx.quality.get('myGlow'), shadows: E.gfx.quality.get('shadows'), seen: seen.at(-1) };
        E.settings.set('gfx.shadows', 'high');
        out.moved = { quality: E.settings.get('quality'), shadows: E.gfx.quality.get('shadows') };
        E.settings.applyPreset('handheld');
        out.handheld = { quality: E.settings.get('quality'), glow: E.gfx.quality.get('myGlow'), shadows: E.gfx.quality.get('shadows'), scale: E.settings.get('renderScale') };
        out.stored = JSON.parse(localStorage.getItem(key));
        try { E.settings.set('gfx.myGlow', 'medium'); out.badLevel = 'no throw'; } catch (err) { out.badLevel = err.code ?? err.message; }
        out.menu = E.settings._data().body;
        E.dispose();
        // read back: the preset name is stored, and its levels come back on the next launch
        ({ E, seen } = await make());
        out.back = { quality: E.settings.get('quality'), glow: E.gfx.quality.get('myGlow'), shadows: E.gfx.quality.get('shadows') };
        E.settings.applyPreset('auto');
        out.auto = { quality: E.settings.get('quality'), by: Object.values(E.gfx.quality.describe()).map(d => d.by), stored: JSON.parse(localStorage.getItem(key)).values };
        E.dispose();
        // an older build's file: tier / adaptive / sharpen dropped, pixelRatio read as its share, a level the effect lacks lands on its nearest one
        localStorage.setItem(key, JSON.stringify({ v: 2, values: { tier: 'low', adaptive: false, sharpen: false, upscale: false, pixelRatio: 0.1, 'gfx.myGlow': 'medium' } }));
        ({ E, seen } = await make());
        out.old = { values: E.settings._changed, glow: E.gfx.quality.get('myGlow'), quality: E.settings.get('quality'), upscaler: E.mod.get('render.upscaler').value(), pick: E.settings.get('upscaler') };
        // the row leaves with its point: a point removed takes its row out of the menu
        const p = E.mod.define('gfx.tmpFx', { levels: ['low', 'high'], switch: null });
        out.rowIn = E.settings._data().body.includes('data-set="gfx.tmpFx"');
        out.readerRemove = typeof E.mod.get('gfx.tmpFx').remove;   // only the definer's handle takes a point away
        p.remove();
        out.rowOut = E.settings._data().body.includes('data-set="gfx.tmpFx"');
        out.pointGone = !E.mod.has('gfx.tmpFx');
        E.dispose();
        localStorage.removeItem(key);
        return out;
      });
      check('the table: low and high kept, handheld added, ultra taken out', J(r.table) === J(['low', 'medium', 'high', 'handheld']), J(r.table));
      check("nothing stored: the quality row is 'auto' and the game's level runs at what the device's preset gives it (its default where the preset names none)", r.start.quality === 'auto' && r.start.glow === r.start.device && r.start.by === 'device' && r.start.seen.at(-1) === r.start.device, J(r.start));
      check("low fills the game's own level and the engine's", r.low.quality === 'low' && r.low.glow === 'low' && r.low.shadows === 'low' && r.low.seen === 'low', J(r.low));
      check("one level moved: 'custom'", r.moved.quality === 'custom' && r.moved.shadows === 'high', J(r.moved));
      check('an added preset works like a default one (levels and a share)', r.handheld.quality === 'handheld' && r.handheld.glow === 'low' && r.handheld.shadows === 'low' && r.handheld.scale === 0.5, J(r.handheld));
      check('only the preset name is stored', r.stored.values.quality === 'handheld' && !('gfx.shadows' in r.stored.values), J(r.stored));
      check('a level the effect never declared throws', r.badLevel === 'shared-value', J(r.badLevel));
      check('the menu draws the quality row with auto and custom, and a row for the game point', r.menu.includes('data-value="&quot;auto&quot;"') && r.menu.includes('data-set="gfx.myGlow"') && !r.menu.includes('data-set="quality" data-value="&quot;ultra&quot;"'), r.menu.slice(0, 400));
      check('read back: the stored preset comes back with its levels', r.back.quality === 'handheld' && r.back.glow === 'low' && r.back.shadows === 'low', J(r.back));
      check("'auto': nothing pinned, nothing stored but the name", r.auto.quality === 'auto' && !r.auto.by.includes('settings') && J(r.auto.stored) === J({ quality: 'auto' }), J(r.auto));
      check('an older file: tier, adaptive and sharpen dropped, the upscale switch off becomes the upscaler method off, pixelRatio becomes renderScale, medium lands on the nearest level', !('tier' in r.old.values) && !('adaptive' in r.old.values) && !('sharpen' in r.old.values) && !('upscale' in r.old.values) && r.old.values.upscaler === 'off' && r.old.upscaler === 'off' && r.old.values.renderScale === 0.5 && r.old.glow === 'low' && r.old.values['gfx.myGlow'] === 'low', J(r.old));
      check('a removed point takes its row and itself away; a reader of the point has no remove()', r.rowIn && !r.rowOut && r.pointGone && r.readerRemove === 'undefined', J([r.rowIn, r.rowOut, r.pointGone, r.readerRemove]));
    },
  },
  {
    name: "[guard] settings: a game's post effect with levels is a row (switch + level) at run time, one without levels a switch row; removing it takes the row away; the antialias row picks a method",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const E = T.mk(T.createEngine, 'qset-post');
        localStorage.removeItem(E.saves.storageKey('settings'));
        E.use(T.all.settings({}));
        await E.start(); E.dev.step(0.05);
        const body = () => E.settings._data().body;
        // the game's own effect: number params are live uniforms, so a level writes them without rebuilding the chain
        const h = E.gfx.post.add({ name: 'myGlow', node: c => c, params: { strength: 1, samples: 16 }, levels: { low: { samples: 4 }, medium: { samples: 8 } } });
        const tint = E.gfx.post.add({ name: 'tint', node: c => c, slot: 'ldr' });
        E.dev.step(0.05);
        out.levels = E.mod.get('gfx.myGlow').levels;
        out.rows = { glowLevel: body().includes('data-set="gfx.myGlow"'), glowSwitch: body().includes('data-set="myGlow"'), tintSwitch: body().includes('data-set="tint"'), tintLevel: E.mod.has('gfx.tint'), fxaaRow: body().includes('data-set="fxaa"') };
        const pipe0 = E.gfx.post._pipe?.pipeline;
        E.settings.set('gfx.myGlow', 'low'); E.dev.step(0.05);
        out.low = { samples: h.params.samples, strength: h.params.strength, sameChain: E.gfx.post._pipe?.pipeline === pipe0, quality: E.settings.get('quality') };
        h.set({ samples: 2 }); out.gameLower = h.params.samples;   // lower than the level: the game's word stays
        h.set({ samples: 32 }); out.gameHigher = h.params.samples;  // higher: the level holds it at 4
        E.settings.set('gfx.myGlow', 'high'); out.high = h.params.samples;
        E.settings.set('myGlow', false); out.off = h.enabled;
        E.settings.set('myGlow', true); out.on = h.enabled;
        E.settings.set('tint', false); out.tintOff = tint.enabled;
        E.settings.set('antialias', 'fxaa'); E.dev.step(0.05); out.fxaa = { m: E.gfx.post.antialias, on: E.gfx.post.get('fxaa').enabled, samples: E.gfx.post._antialiasNow().samples };
        E.settings.set('antialias', 'off'); E.dev.step(0.05); out.aaOff = { m: E.gfx.post.antialias, fxaa: E.gfx.post.get('fxaa').enabled };
        try { E.gfx.post.antialias = true; out.bool = 'no throw'; } catch (err) { out.bool = err.code; }
        h.remove();
        out.gone = { point: E.mod.has('gfx.myGlow'), level: body().includes('data-set="gfx.myGlow"'), sw: body().includes('data-set="myGlow"') };
        try { E.gfx.post.add({ name: 'bad', node: c => c, params: { a: 1 }, levels: { low: { b: 0 } } }); out.bad = 'no throw'; } catch (err) { out.bad = err.code; }
        out.badLeft = E.mod.has('gfx.bad') || !!E.gfx.post.get('bad');
        E.dispose();
        return out;
      });
      check('levels: the named ones plus high (the game\'s params)', J(r.levels) === J(['low', 'medium', 'high']), J(r.levels));
      check('rows: the leveled effect has a switch and a level, the plain one only a switch, fxaa none (it is the antialias row\'s)', r.rows.glowLevel && r.rows.glowSwitch && r.rows.tintSwitch && !r.rows.tintLevel && !r.rows.fxaaRow, J(r.rows));
      check('the player\'s level writes the effect\'s params at run time, without rebuilding the chain, and reads custom', r.low.samples === 4 && r.low.strength === 1 && r.low.sameChain && r.low.quality === 'custom', J(r.low));
      check('a level only lowers: the game\'s lower value stays, a higher one is held at the level', r.gameLower === 2 && r.gameHigher === 4, J([r.gameLower, r.gameHigher]));
      check('back to high: the game\'s own value', r.high === 32, J(r.high));
      check('the switch turns each effect off and on at run time', r.off === false && r.on === true && r.tintOff === false, J([r.off, r.on, r.tintOff]));
      check('antialias row: fxaa runs FXAA with no samples; off runs neither; a boolean write throws naming the methods', r.fxaa.m === 'fxaa' && r.fxaa.on && r.fxaa.samples === 0 && r.aaOff.m === 'off' && !r.aaOff.fxaa && r.bool === 'post-effect', J([r.fxaa, r.aaOff, r.bool]));
      check('removing the effect takes its point and both controls away', !r.gone.point && !r.gone.level && !r.gone.sw, J(r.gone));
      check('levels naming a param the effect lacks throws, nothing left behind', r.bad === 'post-effect' && !r.badLeft, J([r.bad, r.badLeft]));
    },
  },
  {
    name: "[guard] qset: switches are declared, a post effect cannot take another effect's point, ultra is no post level, a take that changes nothing tells no one, a missing preset runs the nearest, switches and antialias count for 'custom'",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {}, code = f => { try { f(); return 'no throw'; } catch (err) { return err.code ?? err.message; } };
        const E = T.mk(T.createEngine, 'qset-rules');
        localStorage.removeItem(E.saves.storageKey('settings'));
        E.use(T.all.settings({}));
        await E.start(); E.dev.step(0.05);
        const q = E.gfx.quality, S = E.settings;
        out.noSwitch = code(() => E.mod.define('gfx.noSw', { levels: ['low', 'high'] }));
        out.rowNoSwitch = code(() => S.define('rowNoSw', 'high', { levels: ['low', 'high'] }));
        E.mod.define('zz.enabled', { kind: 'value', base: true, save: false });
        const zz = E.mod.define('gfx.zz', { levels: ['low', 'high'], switch: 'zz.enabled' });
        out.switchOf = [q.switchOf('gfx.zz'), q.switchOf('gfx.shadows'), q.switchOf('gfx.lightShadows')];
        out.clash = code(() => E.gfx.post.add({ name: 'zz', node: c => c, params: { a: 1 }, levels: { low: { a: 0.5 } } }));
        S.define('rowFx', 'high', { levels: ['low', 'high'], switch: null });
        out.rowFollow = code(() => E.gfx.post.add({ name: 'rowFx', node: c => c, params: { a: 1 }, levels: { low: { a: 0.5 } } }));
        out.ultra = code(() => E.gfx.post.add({ name: 'up', node: c => c, params: { a: 1 }, levels: { ultra: { a: 2 } } }));
        // empty triggers: the same value again, and an effect coming, tell the shadows point's followers nothing
        let heard = 0; const w = E.mod.get('gfx.shadows').watch(() => heard++);
        const lv = E.mod.get('gfx.shadows').value();
        E.mod('gfx.shadows', { owner: 'qsetTest', set: lv }); E.mod.get('gfx.shadows').release('qsetTest'); const same = heard;
        E.gfx.post.add({ name: 'later', node: c => c, params: { a: 1 }, levels: { low: { a: 0.5 } } }); const came = heard - same;
        S.applyPreset('high'); const first = heard; S.applyPreset('high');
        out.heard = { same, came, again: heard - first };
        w.remove(); zz.remove();
        // nearest preset, and the device's own back once the table has it again
        const dev = q.devicePreset;
        q.rebase({ table: { low: {}, ultra: {} }, preset: 'high' }); out.nearHigh = q.preset;
        q.rebase({ table: { low: {}, medium: {}, ultra: {} }, preset: 'high' }); out.nearTie = q.preset;
        q.rebase({ table: S.presets, preset: dev }); out.back = [q.preset, q.devicePreset, dev];
        // switches and the antialias method count for 'custom'; a preset turns them back
        S.applyPreset('low'); S.set('shadows', false); out.swCustom = S.get('quality');
        S.applyPreset('low'); out.swBack = [S.get('quality'), S.get('shadows')];
        S.set('antialias', 'fxaa'); out.aaCustom = S.get('quality');
        S.applyPreset('low'); out.aaBack = S.get('quality');
        E.dispose();
        return out;
      });
      check('a gfx point and a settings level row without switch throw', r.noSwitch === 'shared-value' && r.rowNoSwitch === 'module-params', J([r.noSwitch, r.rowNoSwitch]));
      check('switchOf reads the declared switch', J(r.switchOf) === J(['zz.enabled', 'shadows.enabled', 'shadows.lights']), J(r.switchOf));
      check("a post effect named like another effect's point throws; a settings.define row of its name is followed", r.clash === 'post-effect' && r.rowFollow === 'no throw', J([r.clash, r.rowFollow]));
      check('ultra in a post effect\'s levels throws', r.ultra === 'post-effect', J(r.ultra));
      check('a take of the same value, an effect coming and the same preset twice tell the point\'s followers nothing', r.heard.same === 0 && r.heard.came === 0 && r.heard.again === 0, J(r.heard));
      check('a table without the device\'s preset runs the nearest (lower on a tie); the default table gives the device\'s own back', r.nearHigh === 'ultra' && r.nearTie === 'medium' && r.back[0] === r.back[2] && r.back[1] === r.back[2], J([r.nearHigh, r.nearTie, r.back]));
      check("a switch turned off or an antialias pick reads 'custom'; the preset again turns them back", r.swCustom === 'custom' && r.swBack[0] === 'low' && r.swBack[1] === true && r.aaCustom === 'custom' && r.aaBack === 'low', J([r.swCustom, r.swBack, r.aaCustom, r.aaBack]));
    },
  },
  {
    name: '[guard] settings: the ray tracing and upscaler rows are in the menu on every backend; in a browser ray tracing and DLSS / FSR 3 are disabled with their reason and nothing throws; a pick is the settings layer of its point, a method (no preset moves it, it reads custom), saved and read back',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const K = T.mk(T.createEngine, 'qset-methods'), key = K.saves.storageKey('settings'); K.dispose();
        localStorage.removeItem(key);
        const make = async () => { const E = T.mk(T.createEngine, 'qset-methods'); E.use(T.all.settings({})); await E.start(); E.dev.step(0.05); return E; };
        let E = await make();
        const body = () => E.settings._data().body;
        out.rows = { rt: body().includes('data-set="rayTracing"'), up: body().includes('data-set="upscaler"') };   // the plain value is the one a click can reach
        out.choices = { rt: E.mod.get('render.rayTracing').choices(), up: E.mod.get('render.upscaler').choices().map(c => [c.value, !!c.why]) };
        out.disabled = (body().match(/disabled title="[^"]*3dog\.native[^"]*"/g) ?? []).length;
        out.values = [E.settings.get('rayTracing'), E.settings.get('upscaler')];
        E.settings.applyPreset('low'); out.presetKeeps = E.settings.get('quality');
        E.settings.set('upscaler', 'fsr3');
        out.picked = { point: E.mod.get('render.upscaler').value(), layer: E.mod.get('render.upscaler').has('settings'), quality: E.settings.get('quality') };
        out.stored = JSON.parse(localStorage.getItem(key)).values.upscaler;
        E.settings.applyPreset('low'); out.presetReleases = [E.mod.get('render.upscaler').value(), E.settings.get('quality')];
        E.settings.set('rayTracing', true); E.dev.step(0.05);
        out.rtPick = [E.mod.get('render.rayTracing').value(), E.settings.get('quality')];
        E.dispose();
        E = await make();
        out.back = [E.settings.get('rayTracing'), E.mod.get('render.rayTracing').value()];
        E.settings.reset('rayTracing'); out.reset = [E.mod.get('render.rayTracing').value(), E.mod.get('render.rayTracing').has('settings')];
        E.dispose();
        localStorage.removeItem(key);
        return out;
      });
      check('both rows are drawn in the browser menu', r.rows.rt && r.rows.up, J(r.rows));
      check("the browser offers the plain values (ray tracing off; upscaler auto and off, the engine's own EASU / TAAU or the browser's stretch); the rest carry the reason", J(r.choices.rt.map(c => [c.value, !!c.why])) === J([[false, false], [true, true]]) && J(r.choices.up) === J([['auto', false], ['off', false], ['dlss', true], ['fsr3', true]]), J(r.choices));
      check('the disabled buttons show the reason', r.disabled === 3, String(r.disabled));
      check('the points start at off (ray tracing) and auto (upscaler)', J(r.values) === J([false, 'auto']), J(r.values));
      check("a pick is the settings layer of its point and reads 'custom'; it is stored; a preset takes it away (quality shows the preset)", r.picked.point === 'fsr3' && r.picked.layer && r.picked.quality === 'custom' && r.stored === 'fsr3' && r.presetReleases[0] === 'auto' && r.presetReleases[1] === 'low', J([r.picked, r.stored, r.presetReleases]));
      check("ray tracing picked reads 'custom' and is the point's value; read back after a restart; reset gives the point back", r.rtPick[0] === true && r.rtPick[1] === 'custom' && r.back[0] === true && r.back[1] === true && r.reset[0] === false && r.reset[1] === false, J([r.rtPick, r.back, r.reset]));
    },
  },
  {
    name: "[guard] adaptive: auto moves an effect's cheap parameters (never its point) between the table's lowest level and the point's; a switched-off effect is no step and stays off; a fixed preset turns auto off",
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, out = {};
        const E = T.mk(T.createEngine, 'qset-adaptive');
        localStorage.removeItem(E.saves.storageKey('settings'));
        E.use(T.all.settings({ presets: { low: { myFx: 'medium', offFx: 'low' } } }));
        await E.start(); E.dev.step(0.05);
        const q = E.gfx.quality, S = E.settings, a = E.view.adaptive;
        q.rebase({ preset: 'high' });   // a known device preset: a headless page may detect 'low'
        for (const n of ['myFx', 'offFx']) E.mod.define(`${n}.enabled`, { kind: 'value', base: true, save: false });
        E.mod.define('gfx.myFx', { levels: ['low', 'medium', 'high'], switch: 'myFx.enabled' });
        E.mod.define('gfx.offFx', { levels: ['low', 'medium', 'high'], switch: 'offFx.enabled' });
        const ran = { myFx: [], offFx: [] };
        q.autoStep('gfx.myFx', { name: 'game.myFx', at: 'effects', apply: l => ran.myFx.push(l) });
        q.autoStep('gfx.offFx', { name: 'game.offFx', at: 'effects', apply: l => ran.offFx.push(l) });
        // the player's switch off is a custom picture: auto stops; switched on again it is 'auto' once more
        a.on = true;   // the game's own word: auto on (a headless page starts with it off)
        S.applyPreset('auto'); S.set('myFx', false); out.playerOff = { quality: S.get('quality'), on: a.on };
        S.set('myFx', true); out.playerOn = { quality: S.get('quality'), on: a.on };
        E.mod('offFx.enabled', { owner: 'game', set: false });   // the game turns it off in 'auto': no step, and auto never turns it on
        const win = cost => { for (let i = 0; i < 8; i++) E._adapt(0.125, cost, false, cost); };
        Object.assign(a, { on: true, target: 60, t: 0, good: 0, cooldown: 0, age: 10, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, raisedAt: {}, wait: {}, notBefore: {}, steps: null });
        out.ladder = a.steps === null ? [...a.registered.keys()] : a.steps;
        for (let i = 0; i < 12; i++) win(60);
        out.down = { running: q.running('gfx.myFx'), point: q.get('myFx'), off: q.running('gfx.offFx'), offRan: ran.offFx.length, offSwitch: E.mod.get('offFx.enabled').value(), by: q.describe().myFx.by };
        for (let i = 0; i < 120; i++) win(3);
        out.up = { running: q.running('gfx.myFx'), ran: ran.myFx.join(), offSwitch: E.mod.get('offFx.enabled').value(), held: a.held.size };
        S.applyPreset('high'); out.fixed = { on: a.on, quality: S.get('quality') };
        S.applyPreset('auto'); out.autoAgain = a.on;
        E.dispose();
        return out;
      });
      check("the player's switch off reads 'custom' and stops auto; on again reads 'auto' and auto runs", r.playerOff.quality === 'custom' && r.playerOff.on === false && r.playerOn.quality === 'auto' && r.playerOn.on === true, J([r.playerOff, r.playerOn]));
      check('heavy frames: the cheap parameters go down to the table\'s lowest level for the effect (medium), not under; the point stays the device\'s', r.down.running === 'medium' && r.down.point === 'high' && r.down.by === 'device', J(r.down));
      check('the effect the player switched off is no step and stays off', r.down.offRan === 0 && r.down.off === 'high' && !r.down.offSwitch && !r.up.offSwitch, J([r.down, r.up]));
      check('cheap frames give the level back', r.up.running === 'high' && r.up.ran === 'medium,high' && r.up.held === 0, J(r.up));
      check('a fixed preset turns auto off, auto turns it on again', r.fixed.on === false && r.fixed.quality === 'high' && r.autoAgain === true, J([r.fixed, r.autoAgain]));
    },
  },
];
