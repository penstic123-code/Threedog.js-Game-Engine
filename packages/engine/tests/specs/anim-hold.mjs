// anim.hold(): who keeps the animation off the bones (a ragdoll). Each holder gets its own handle; the mixer, masks and IK stay off until every handle is removed,
// so the first holder to give back cannot start the animation under a holder that still has the bones. Page: the King model of tests/anim.

export const specs = [
  {
    name: 'anim.hold: two holders keep the animation off; the one that returns first does not restart it, the last does; remove twice is safe',
    url: '/tests/anim/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready === true, null, { timeout: 20000 });
      const r = await ev(() => {
        engine.dev.halt();
        const a = engine.players.local.character.anim, bones = [], out = {};
        a.root.traverse(o => { if (o.isBone) bones.push(o); });
        const pose = () => bones.flatMap(b => b.quaternion.toArray());
        const same = (x, y) => x.every((n, i) => Math.abs(n - y[i]) < 1e-6);
        // sync() puts the idle clip at a gameplay time; update() applies it (the mixer writes a bone only when the clip's value changed, so the clip time must move)
        const at = t => { a.sync('idle', t); for (let i = 0; i < 2; i++) a.update(1 / 30); };
        at(0.3);
        const p0 = pose(), h1 = a.hold(), h2 = a.hold();
        at(0.9); out.heldTwo = a.held && same(pose(), p0);                         // physics owns the bones: the mixer wrote nothing
        h1.remove(); h1.remove(); at(1.2); out.afterFirst = a.held && same(pose(), p0);   // one holder is left: still off; removing the same handle twice takes nothing more
        h2.remove(); at(1.5); out.afterLast = !a.held && !same(pose(), p0);        // nobody holds: the animation writes the bones again
        engine.dev._unhalt();
        return out;
      });
      check('with two holders the animation writes nothing', r.heldTwo, JSON.stringify(r));
      check('the first holder returning does not restart it (and its handle is safe to remove twice)', r.afterFirst, JSON.stringify(r));
      check('the last holder returning lets the animation write the bone again', r.afterLast, JSON.stringify(r));
    },
  },
];
