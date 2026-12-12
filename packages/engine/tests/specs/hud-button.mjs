// hud.add button: a clickable HUD button. The click must not reach the game (no pointer.down / click on the canvas input), the label goes through engine.i18n.t, the button gives focus back.
export const specs = [
  {
    name: 'hud.add button: click runs once, never reaches the game input, label is translated, focus is returned to the game',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        engine.i18n.set({ en: { 'wave.start': 'Start wave' }, 'zh-CN': { 'wave.start': '开始下一波' } });
        engine.i18n.setLocale('en');
        let runs = 0;
        const wave = engine.hud.add({ kind: 'button', id: 'wave', label: 'wave.start', run: () => { runs++; }, anchor: 'bottom' });
        engine.dev.step(0.1);
        const b = document.querySelector('.threedog-hud-button');
        const o = { exists: !!b, text: b?.textContent, auto: b && getComputedStyle(b).pointerEvents };
        b.focus();
        for (const t of ['pointerdown', 'pointerup']) b.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: 'mouse', pointerId: 1 }));
        b.click();
        o.runs = runs; o.down = engine.input.pointer.down; o.clicked = engine.input.pointer.clicked; o.focused = document.activeElement === b;
        engine.i18n.setLocale('zh-CN'); engine.dev.step(0.1);
        o.zh = document.querySelector('.threedog-hud-button')?.textContent;
        wave.remove();
        o.gone = !document.querySelector('.threedog-hud-button');
        try { engine.hud.add({ kind: 'button', id: 'bad', label: 'x' }); } catch (e) { o.err = e.message; }
        return o;
      });
      check('the button shows the translated label and takes mouse events', r.exists && r.text === 'Start wave' && r.auto === 'auto', JSON.stringify(r));
      check('a click runs the callback once and the game input sees nothing', r.runs === 1 && !r.down && !r.clicked, JSON.stringify(r));
      check('focus is not left on the button (Space / Enter go to the game)', !r.focused, JSON.stringify(r));
      check('the label follows a language change, remove() takes the button away, no run is an error', /开始下一波/.test(r.zh ?? '') && r.gone && /run/.test(r.err ?? ''), JSON.stringify(r));
    },
  },
  {
    name: 'hud.add hint: shows key · label from input.label, follows rebind and device, button action shows its key',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        engine.i18n.setLocale('en');
        engine.input.define('hintJump', { label: 'Jump', keys: ['Space', 'PadA'] });
        const hj = engine.hud.add({ kind: 'hint', id: 'hj', action: 'hintJump', label: 'Jump' });
        const hb = engine.hud.add({ kind: 'button', id: 'hb', label: 'Go', run() {}, action: 'hintJump' });
        const txt = sel => document.querySelector(sel)?.textContent;
        engine.dev.step(0.1);
        const o = { first: txt('.threedog-hud-hint'), btn: txt('.threedog-hud-button') };
        engine.input.bind('hintJump', ['KeyJ'], { layer: 'settings' }); engine.dev.step(0.1);
        o.rebound = txt('.threedog-hud-hint');
        engine.input.bind('hintJump', null, { layer: 'settings' }); engine.input.lastDevice = 'pad'; engine.dev.step(0.1);
        o.pad = txt('.threedog-hud-hint');
        try { engine.hud.add({ kind: 'hint', id: 'x', action: 'nope' }); } catch (e) { o.err = e.message; }
        // an action that goes away while its hint shows (a module's action handle removed): the hint loses its key, the frame does not throw
        const gone = engine.input.define('hintGone', { label: 'Gone', keys: ['KeyG'] });
        const hg = engine.hud.add({ kind: 'hint', id: 'hg', action: 'hintGone', label: 'Gone' }); engine.dev.step(0.1);
        o.goneBefore = [...document.querySelectorAll('.threedog-hud-hint')].map(x => x.textContent).find(t => /Gone/.test(t));
        gone.remove();
        try { engine.dev.step(0.1); } catch (e) { o.goneErr = e.message; }
        o.goneAfter = [...document.querySelectorAll('.threedog-hud-hint')].map(x => x.textContent).find(t => /Gone/.test(t));
        // a declared action with no key: the same 'No key' text the interaction prompt shows (one key-text helper for both)
        engine.input.define('hintNone', { label: 'None' }); const hn = engine.hud.add({ kind: 'hint', id: 'hn', action: 'hintNone', label: 'None' }); engine.dev.step(0.1);
        o.none = [...document.querySelectorAll('.threedog-hud-hint')].map(x => x.textContent).find(t => /None/.test(t));
        for (const h of [hj, hb, hg, hn]) h.remove();
        return o;
      });
      check('the hint shows the key of the action and its label; a button with action shows it too', /^.+ · Jump$/.test(r.first ?? '') && /^.+ · Go$/.test(r.btn ?? ''), JSON.stringify(r));
      check('a rebind and a switch to the pad change the shown key', /J/.test(r.rebound ?? '') && r.pad !== r.rebound && r.pad !== r.first, JSON.stringify(r));
      check('an unknown action is an error', /not an input action/.test(r.err ?? ''), JSON.stringify(r));
      check('a hint whose action was removed shows its label alone, without an error', / · Gone$/.test(r.goneBefore ?? '') && r.goneAfter === 'Gone' && !r.goneErr, JSON.stringify(r));
      check('a declared action with no key shows the input.noKey text, as the interaction prompt does', r.none === 'No key · None', JSON.stringify(r));
    },
  },
  {
    name: 'hud ttl: a counter fades after ttl and is removed, a changed set restarts it, no ttl stays, a bad ttl is an error',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        await engine.session.newGame();   // ttl is a timer: it counts fixed steps, which the title screen freezes
        const q = id => [...document.querySelectorAll('.threedog-hud-counter')].find(el => el.textContent.includes(id));
        const ttlA = engine.hud.add({ kind: 'counter', id: 'ttlA', label: 'ttlA', ttl: 1, fade: 1 });
        engine.hud.add({ kind: 'counter', id: 'keepB', label: 'keepB' });
        engine.dev.step(0.1);
        const o = { shown: !!q('ttlA') };
        engine.dev.step(0.5); ttlA.set({ label: 'ttlA', ttl: 1, fade: 1 });   // unchanged: no restart
        engine.dev.step(0.9);                                                                         // 1.5 s in: halfway through the fade
        o.mid = +q('ttlA')?.style.opacity;
        ttlA.set({ label: 'ttlA', value: 1, ttl: 1, fade: 1 });              // changed: back to full, restarts
        o.restart = q('ttlA')?.style.opacity;
        engine.dev.step(0.1); engine.dev.step(2.2);
        o.gone = !q('ttlA'); o.kept = !!q('keepB') && q('keepB').style.opacity === '';
        try { engine.hud.add({ kind: 'counter', id: 'bad', label: 'x', ttl: -1 }); } catch (e) { o.err = e.message; }
        return o;
      });
      check('a ttl counter shows, fades in the second half, a changed set restores it, then it is removed', r.shown && r.mid > 0 && r.mid < 1 && r.restart === '' && r.gone, JSON.stringify(r));
      check('a counter without ttl is untouched and a negative ttl is an error', r.kept && /ttl/.test(r.err ?? ''), JSON.stringify(r));
    },
  },
];
