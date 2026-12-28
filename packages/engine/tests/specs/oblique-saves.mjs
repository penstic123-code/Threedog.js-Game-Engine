// Exercise two maps on one origin and the same browser store.
export const specs = [{
  name: 'oblique saves: switching styles keeps both autosaves and resumes the default RPG',
  url: '/oblique2d.html',
  async run({ page, ev, check }) {
    const visit = async style => {
      const url = new URL(page.url());
      url.searchParams.set('style', style);
      await page.goto(url.href);
      await page.waitForFunction(() => window.engine?.dev.state.applied, null, { timeout: 60000 });
    };
    const save = () => ev(async () => {
      await engine.saves.whenReady;
      const empty = engine.saves.list().length === 0;
      await engine.session.newGame();
      engine.events.emit('page:hidden');
      await engine.saves.flush();
      await engine.session.quit();
      return { empty, prefix: engine.storageKey(''), savedAt: engine.saves.list()[0]?.savedAt, slot: engine.saves.list()[0]?.slot };
    });
    const resume = expected => ev(async stamp => {
      await engine.saves.whenReady;
      const slot = engine.saves.list()[0]?.slot;
      return slot === 'auto' && stamp === engine.saves.list()[0]?.savedAt && await engine.session.load(slot);
    }, expected.savedAt);
    const town = await save();
    check('default keeps the original save namespace and writes auto', town.prefix === 'threedog-oblique2d-' && town.slot === 'auto', JSON.stringify(town));
    await visit('brawler');
    const street = await save();
    check('brawler starts empty on the same origin and writes its own auto', street.empty && street.prefix !== town.prefix && street.slot === 'auto', JSON.stringify(street));
    await visit('rpg');
    check('explicit RPG resumes the default save', await resume(town));
    await visit('brawler');
    check('brawler can resume after visiting RPG', await resume(street));
  },
}];
