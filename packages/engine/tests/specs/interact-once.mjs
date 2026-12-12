// The interact part on world records: what a record's kind defines (label, enabled, onUse), what the record keeps (radius, once, spent), and that a used once record is the
// save: the guards go through the op every use takes (key, click, hold, approach all end there) and through a save, because a thing that comes back after a load is silently lost
// progress.
export const specs = [
  {
    name: '[guard] interact once saved by id: a use marks the record spent, a refused use changes nothing, load and new game bring the state back',
    url: '/tests/ui/index.html?mode=default&play',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        const W = engine.world, use = id => engine.ops.run('interaction.use', { id }, { source: 'player' }), spent = id => W.get(id).interact.spent === true;
        let refuse = true;
        // authored records (initial): a new game puts them back as written. Their kind defines what a use does
        engine.ops.allow(() => {
          W.define('once-shell', { parts: { interact: { label: 'Pick', onUse: rec => (rec.refuses && refuse ? { ok: false, code: 'full' } : undefined) } } });
          W.add({ id: 'shell-a', kind: 'once-shell', position: [0.5, 0, 0], interact: { once: true } }, { initial: true });
          W.add({ id: 'shell-b', kind: 'once-shell', position: [0.6, 0, 0], interact: { once: true } }, { initial: true });
          W.add({ id: 'shell-c', kind: 'once-shell', position: [0.7, 0, 0], refuses: true, interact: { once: true } }, { initial: true });
          W.add({ id: 'shell-plain', kind: 'once-shell', position: [0.8, 0, 0] }, { initial: true });   // no once: usable again and again
        });
        const out = {};
        const first = use('shell-a');
        out.used = { ok: first.ok, spent: spent('shell-a') };
        const again = use('shell-a');
        out.again = { ok: again.ok, code: again.code };
        const no = use('shell-c');
        out.refused = { ok: no.ok, code: no.code, spent: W.get('shell-c').interact.spent === true };
        out.plain = [use('shell-plain').ok, use('shell-plain').ok, W.get('shell-plain').interact?.spent === true];
        await engine.saves.save('once-test');
        use('shell-b'); refuse = false; use('shell-c');
        out.after = { b: spent('shell-b'), c: spent('shell-c') };
        await engine.saves.load('once-test');
        out.loaded = { a: spent('shell-a'), b: W.get('shell-b').interact.spent === true, c: W.get('shell-c').interact.spent === true };
        await engine.session.newGame();
        out.fresh = { a: W.get('shell-a').interact.spent === true, b: W.get('shell-b').interact.spent === true, use: use('shell-a').ok };
        await engine.saves.erase('once-test');
        try { engine.ops.allow(() => W.add({ id: 'bad-radius', kind: 'once-shell', position: [0, 0, 0], interact: { radius: -1 } })); out.bad = 'no error'; } catch (e) { out.bad = e.code; }
        return out;
      });
      check('a use marks the record spent', r.used.ok && r.used.spent, JSON.stringify(r.used));
      check('a once record cannot be used twice', !r.again.ok && r.again.code === 'disabled', JSON.stringify(r.again));
      check('onUse returning { ok: false } leaves it unspent', !r.refused.ok && r.refused.code === 'full' && !r.refused.spent, JSON.stringify(r.refused));
      check('without once a record is used again and again and never spent', r.plain.join() === 'true,true,false', JSON.stringify(r.plain));
      check('used after the save: spent', r.after.b && r.after.c, JSON.stringify(r.after));
      check('load: the ones used after the save are back, the one used before stays spent', r.loaded.a && !r.loaded.b && !r.loaded.c, JSON.stringify(r.loaded));
      check('new game: every record is armed again', !r.fresh.a && !r.fresh.b && r.fresh.use, JSON.stringify(r.fresh));
      check('a radius that is not meters stops at world.add() naming the field', r.bad === 'interaction-option', String(r.bad));
    },
  },
  {
    name: '[guard] interact label from define: the kind gives the label (text or function of the record and actor), the record may override it, else the record name',
    url: '/tests/ui/index.html?mode=default&play',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        const W = engine.world, I = engine.interactions, label = id => I._item(W.get(id)).label('player');
        engine.ops.allow(() => {
          W.define('lb-door', { parts: { interact: { label: (rec, { actor }) => `${rec.open ? 'Close' : 'Open'} (${actor})`, radius: 4 } } });
          W.define('lb-text', { parts: { interact: { label: 'Look' } } });
          W.add({ id: 'lb-1', kind: 'lb-door', position: [0, 0, 0], open: false });
          W.add({ id: 'lb-2', kind: 'lb-text', position: [0, 0, 0] });
          W.add({ id: 'lb-3', kind: 'lb-text', position: [0, 0, 0], interact: { label: 'Read it' } });
          W.add({ id: 'lb-4', kind: 'lb-text', position: [0, 0, 0], interact: null });   // opted out
          W.add({ id: 'lb-5', kind: 'prop-without-part', name: 'A rock', position: [0, 0, 0], interact: {} });   // data only: the name is the label
        });
        const out = { door: label('lb-1'), text: label('lb-2'), override: label('lb-3'), name: label('lb-5'), radius: I._item(W.get('lb-1')).radius, optedOut: I._item(W.get('lb-4')) === null };
        engine.ops.allow(() => W.set('lb-1', { open: true }));
        out.opened = label('lb-1');
        return out;
      });
      check('a function label reads the record and the actor, and is read again after a change', r.door === 'Open (player)' && r.opened === 'Close (player)', JSON.stringify(r));
      check('a text label, a record label that wins, and the record name when nothing else says', r.text === 'Look' && r.override === 'Read it' && r.name === 'A rock', JSON.stringify(r));
      check('the kind gives the default reach and interact: null opts a record out', r.radius === 4 && r.optedOut, JSON.stringify(r));
    },
  },
  {
    name: '[guard] interact old save re-arms: a save from before the part (an `interactions` section) loads without an error, the section is ignored and the once record is armed',
    url: '/tests/ui/index.html?mode=default&play',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        const W = engine.world;
        engine.ops.allow(() => {
          W.define('old-lever', { parts: { interact: { label: 'Pull', once: true } } });
          W.add({ id: 'old-lever-1', kind: 'old-lever', position: [0.5, 0, 0] }, { initial: true });
        });
        const data = engine.saves.collect();
        // what a save from before the part had: the used once ids and the counter totals, in a section of its own
        data.parts.interactions = { spent: ['old-lever-1'], counted: { levers: 1 } };
        data.versions.interactions = 1;
        const ok = await engine.saves.apply(data, 'old-interactions');
        const rec = W.get('old-lever-1');
        return { ok, armed: rec.interact?.spent !== true, use: engine.ops.run('interaction.use', { id: 'old-lever-1' }, { source: 'player' }).ok };
      });
      check('the old save loads', r.ok === true, JSON.stringify(r));
      check('the once record the old section called used is armed again and can be used', r.armed && r.use, JSON.stringify(r));
    },
  },
];
