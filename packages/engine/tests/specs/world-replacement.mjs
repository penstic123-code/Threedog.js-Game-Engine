export const specs = [
  {
    name: 'world replacement: a live title can await async model restoration without advancing a frame',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const result = await ev(async () => {
        const e = engine;
        await __t.until(() => e.dev.state.applied, 10000);
        e.world.define('reload-probe', { present: { distance: 60, build: async () => new THREE.Group() } });
        e.world.add({ id: 'reload-probe', kind: 'reload-probe', position: [1, 0, 1] });
        await e.saves.save('world-probe');
        const live = !e.halted;
        let done = false, error;
        e.saves.load('world-probe').then(ok => { done = ok; if (!ok) error = 'load failed'; }, err => { error = String(err); });
        await __t.until(() => done || error, 5000);
        return { live, done, error, attached: !!e.world.view('reload-probe') };
      });
      check('restored async model is attached before load resolves', result.live && result.done && result.attached, JSON.stringify(result));
    },
  },
];
