// The camera stack (engine.cameras over the shared 'camera' stack, core/ops/holds.js): the highest priority is live, the latest among equals, and the stack is one per player.
// Run: npm test -- "camera priority" / "camera tie" / "camera stack per player"
const PAGE = '/tests/threads/';


export const specs = [
  {
    name: 'camera priority wins: a higher-priority camera is live whatever came last, and the one below is back when it leaves',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine, THREE } = threedogThreads, E = mk(createEngine, 'cs-prio');
        const rig = () => ({ camera: new THREE.PerspectiveCamera(), update() {} });
        const lo = E.cameras.add(rig()), hi = E.cameras.add(rig(), { priority: 100 }), later = E.cameras.add(rig());   // later: priority 0, newer, but below the cutscene
        const out = { first: E.cameras.live() === hi };
        const row = E.mod.get('camera').row(hi.player);
        out.owner = row.writer === hi.id && row.also.some(h => h.owner === later.id && h.hidden);
        try { later.set({ blend: 9, priority: NaN }); } catch (x) { out.edit = x.code; }
        out.kept = later.priority === 0 && later.blend == null;
        hi.remove(); hi.set({ priority: 200 }); out.afterHi = E.cameras.live() === later;
        later.remove(); lo.remove(); out.none = E.cameras.live();
        const bad = (() => { try { E.cameras.add(rig(), { priority: 'high' }); return null; } catch (x) { return x.code; } })();
        return { ...out, bad, left: E.cameras.list().length, holds: !!E.describe().holds?.camera };
      });
      check('the named writer controls the output, failed edits leave both fields intact', r.owner && r.edit === 'mod-owner' && r.kept, JSON.stringify(r));
      check('highest priority live', r.first === true, JSON.stringify(r));
      check('leaving falls back to the latest of the rest', r.afterHi === true, JSON.stringify(r));
      check('empty stack: no live camera', r.none === null, JSON.stringify(r));
      check('a priority that is not a number is refused', r.bad === 'mod-owner' && !r.left && !r.holds, JSON.stringify(r));
    },
  },
  {
    name: 'camera tie latest wins: equal priority, the newest camera is live; setting it again makes it newest',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine, THREE } = threedogThreads, E = mk(createEngine, 'cs-tie');
        const rig = () => ({ camera: new THREE.PerspectiveCamera(), update() {} });
        const a = E.cameras.add(rig(), { priority: 5 }), b = E.cameras.add(rig(), { priority: 5 });
        const out = { two: E.cameras.live() === b };
        a.set({ priority: 5 }); out.again = E.cameras.live() === a;
        const point = E.mod.get('camera');
        const observer = point.watch(() => { if (point.value(a.player)?.priority === 7) throw new Error('cannot apply shot'); });
        try { b.set({ priority: 7 }); } catch (x) { out.rejected = x.message; }
        observer.remove();
        out.kept = b.priority === 5 && E.cameras.live() === a;
        E.cameras.add(rig(), { priority: 4 }); out.below = E.cameras.live() === a;
        return out;
      });
      check('a failed takeover preserves the previous order of equal priorities', r.rejected === 'cannot apply shot' && r.kept, JSON.stringify(r));
      check('newest of equals', r.two === true, JSON.stringify(r));
      check('a set() is the newest', r.again === true, JSON.stringify(r));
      check('a lower priority never takes over', r.below === true, JSON.stringify(r));
    },
  },
  {
    name: 'camera stack per player: one stack per player id, cameras.live() reads the local one, a world record of that name does not end it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine, THREE } = threedogThreads, E = mk(createEngine, 'cs-per');
        const rig = () => ({ camera: new THREE.PerspectiveCamera(), update() {} });
        const mine = E.cameras.add(rig(), { name: 'mine' }), other = E.cameras.add(rig(), { name: 'other', player: 'p2', priority: 50 });
        const out = { local: E.cameras.live() === mine, p2: E.cameras.live('p2') === other };
        E.events.emit('world:remove', { id: 'p2' });   // a record named like a player does not end the player's stack
        out.kept = E.mod.get('camera').size('p2');
        const holds = E.describe().holds;
        out.shown = [holds?.camera?.length, holds?.['camera[p2]']?.[0]?.priority];
        E.cameras._frame(0);
        const next = E.cameras.add(rig(), { player: 'p2', priority: 80, blend: 1 });
        E.cameras._frame(0.1);
        out.cut = E.cameras.live('p2') === next && !E.cameras.list().some(c => c.blending);
        next.remove();
        mine.remove(); out.afterMine = E.cameras.live(); out.otherLive = E.cameras.live('p2') === other;
        return out;
      });
      check('live() is the local player stack, not the higher priority of another player', r.local === true, JSON.stringify(r));
      check('the other player has its own live camera', r.p2 === true, JSON.stringify(r));
      check('the second view cuts directly to its rig without a stranded blend', r.cut, JSON.stringify(r));
      check('world:remove leaves a player stack', r.kept === 1, JSON.stringify(r));
      check('describe().holds lists both', r.shown[0] === 1 && r.shown[1] === 50, JSON.stringify(r));
      check('leaving the local stack does not touch the other', r.afterMine === null && r.otherLive === true, JSON.stringify(r));
    },
  },
  {
    name: 'camera settings page: hidden while no camera is added, shown with one; pose and a cutscene show as the live camera by name and priority',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'cs-settings'), out = {};
        E.use(T.world(), T.colliders(), T.characters(), T.timeline(), T.settings({ sections: ['camera'] }));
        await E.start(); E.dev.halt();
        const shown = () => E.settings._visibleSections().map(([k]) => k).includes('camera');
        out.none = shown();
        const h = E.cameras.add({ camera: new T.THREE.PerspectiveCamera(), update() {} });
        out.one = shown();
        const pose = E.dev.pose({ position: [10, 4, 12], target: [0, 1, 0] });
        out.pose = [E.cameras.live()?.name, E.cameras.live()?.priority];
        const shot = E.timeline.play([{ camera: { to: { position: [40, 10, 0], lookAt: [0, 0, 0] }, duration: 0.5 } }], { actors: [] });
        out.underPose = E.cameras.live()?.name;   // the pose (1000) stays above the cutscene (100)
        pose.remove();
        E.dev.step(0.1);
        out.cut = E.cameras.live()?.priority;
        h.remove();
        return out;
      });
      check('the camera page is hidden with no camera handle and shown with one', r.none === false && r.one === true, JSON.stringify(r));
      check('dev.pose is the live camera named pose at priority 1000, above a cutscene', r.pose[0] === 'pose' && r.pose[1] === 1000 && r.underPose === 'pose', JSON.stringify(r));
      check('the cutscene is the live camera at priority 100 once the pose is removed', r.cut === 100, JSON.stringify(r));
    },
  },
  {
    name: 'topDownRig rotate actions belong to the live rig: declared when it becomes live, gone when it is removed, never declared by a rig that was never live',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'cs-rotate'), out = {};
        E.use(T.world(), T.colliders(), T.characters({ npcs: false }));
        await E.start(); E.dev.halt();
        const has = () => ['rotateLeft', 'rotateRight'].filter(a => E.input.actions.has(a)).length;
        const top = E.cameras.add({ camera: new T.THREE.PerspectiveCamera(), update() {} }, { priority: 50 });
        const never = E.cameras.add(T.topDownRig(), { priority: 1 });   // below the other one: it is never live
        E.dev.step(0.1);
        out.never = has();
        never.remove(); out.neverRemoved = has();
        const live = E.cameras.add(T.topDownRig(), { priority: 60, blend: 0 });
        E.dev.step(0.1);
        out.live = has();
        live.remove(); E.dev.step(0.1);
        out.removed = has();
        top.remove();
        return out;
      });
      check('a top-down rig that is not live declares no actions, and removing it leaks none', r.never === 0 && r.neverRemoved === 0, JSON.stringify(r));
      check('the live top-down rig declares rotateLeft and rotateRight, and removing it takes them away', r.live === 2 && r.removed === 0, JSON.stringify(r));
    },
  },
];
