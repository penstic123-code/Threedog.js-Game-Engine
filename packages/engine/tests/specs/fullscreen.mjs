// Fullscreen (engine.page): the 'fullscreen' key acts inside the keydown only where the action is readable (not in a menu context or a text field, not on a held repeat);
// autoFullscreen spends the first gesture once; a refusal resolves false with the reason in describe().page; the settings row writes engine.page.autoFullscreen.
// requestFullscreen is stubbed on the target: a test page has no real user gesture, and what is checked is when the engine asks, not what the browser does.
// Run: npm test -- "fullscreen"
export const specs = [
  {
    name: 'fullscreen: bound key toggles only while playing (not menu / text field / repeat), first gesture enters once, refusal is silent and in describe, settings row',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.step(1, { render: false }); await new Promise(r => setTimeout(r, 50)); engine.dev.step(1, { render: false });
        const I = engine.input, page = engine.page, o = {}, target = page._fsTarget();
        let calls = 0;
        target.requestFullscreen = () => { calls++; return Promise.resolve(); };
        const h = I.bind('fullscreen', ['KeyF']);
        const press = (opts = {}, at = document.body) => at.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', bubbles: true, cancelable: true, ...opts }));
        o.target = target === document.documentElement || target.contains(engine.renderer.domElement) && target.contains(engine.ui.root);
        press(); o.playing = calls;
        press({ repeat: true }); o.repeat = calls;
        const field = document.body.appendChild(document.createElement('input'));
        press({}, field); o.field = calls; field.remove();
        const m = I.push('tmenu'); engine.dev.step(1, { render: false });
        press(); o.menu = calls; m.remove(); engine.dev.step(1, { render: false });
        h.remove();
        // first gesture: one mouse press on the game enters once; the next press does nothing
        page._gestured = false; page.autoFullscreen = true; calls = 0;
        const down = () => engine.renderer.domElement.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true }));
        down(); down(); o.auto = calls;
        page._gestured = false; page.autoFullscreen = false; calls = 0; down(); o.autoOff = calls;
        // refusal: resolves false, never throws, says why
        target.requestFullscreen = () => Promise.reject(new TypeError('Permissions check failed'));
        o.refused = await page.setFullscreen(true);
        o.error = page.fullscreenError; o.described = engine.describe().page.fullscreenError;
        delete target.requestFullscreen;
        // the real API on an automated page: whatever the browser decides, the call resolves to a boolean and leaves the game running
        const real = await page.setFullscreen(true);
        o.real = typeof real === 'boolean' && (real || typeof page.fullscreenError === 'string');
        if (page.fullscreen) await page.setFullscreen(false);
        o.err = engine.dev.error?.message ?? null;
        // settings: the stored preference is engine.page.autoFullscreen
        if (engine.settings) {
          engine.settings.set('autoFullscreen', true, { save: false }); o.setOn = page.autoFullscreen;
          engine.settings.reset('autoFullscreen'); o.setReset = page.autoFullscreen;
        }
        page._gestured = true;
        return o;
      });
      check('target holds the canvas and the UI root (or is the whole page)', r.target === true);
      check('bound key enters while playing', r.playing === 1, JSON.stringify(r));
      check('a held key repeating does not toggle again', r.repeat === 1);
      check('a text field keeps the key', r.field === 1);
      check('a menu context keeps the key', r.menu === 1);
      check('autoFullscreen: the first gesture enters, once', r.auto === 1, JSON.stringify(r));
      check('autoFullscreen off: a gesture enters nothing', r.autoOff === 0);
      check('refusal resolves false with the reason, in describe().page', r.refused === false && r.error === 'Permissions check failed' && r.described === r.error, JSON.stringify(r));
      check('the real API on an automated page degrades safely', r.real === true && r.err === null, JSON.stringify(r));
      if ('setOn' in r) check('settings row autoFullscreen writes engine.page and resets to the game default', r.setOn === true && r.setReset === false, JSON.stringify(r));
    },
  },
];
