// Input contexts: menu shadows walking, no stuck hold after closing, vehicle context shadows same-key actions, blur / tab hide releases all keys.
export const specs = [
  {
    name: '输入情境：菜单遮蔽攻击、关菜单后不留按住、载具情境遮蔽同键动作、失焦与切标签页清空按住',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.step(1, { render: false }); await new Promise(r => setTimeout(r, 50)); engine.dev.step(1, { render: false });   // the sample starts with an intro cutscene (it holds an opaque context)
        const I = engine.input, o = {};
        // one fixed step's view, taken the way the engine does at the start of each step
        const fx = names => { I.beginFixed(); const v = names.map(n => [I.pressed(n), I.down(n)]); I.endFixed(); return v; };
        I.define('tAtk', { keys: ['KeyU'] });
        I.define('tOk', { keys: ['KeyU'], context: 'tmenu' });
        I.define('tUse', { keys: ['KeyF'] }); I.define('tExit', { keys: ['KeyF'], context: 'tcar' }); I.define('tWalk', { keys: ['KeyG'] });

        I._keyDown('KeyU', 'keyboard');
        o.base = fx(['tAtk', 'tOk']);                       // attack pressed; menu action not on the stack
        o.baseWhy = I.blockedBy('tOk');
        const h = I.push('tmenu');
        o.pendingEnabled = I.enabled;                        // not applied before the next fixed step
        fx([]);
        o.menu = { enabled: I.enabled, ctx: I.contexts.join(), held: I.keys.has('KeyU') };
        o.menuWhy = I.blockedBy('tAtk');
        I._keyUp('KeyU'); fx([]); I._keyDown('KeyU', 'keyboard');
        o.inMenu = fx(['tAtk', 'tOk']);                      // confirm-style key does not attack; the menu action sees it
        I._keyUp('KeyU'); fx([]);
        // hold in gameplay, open menu, close menu: nothing left held, auto-repeat does not revive it
        h.remove(); fx([]); I._keyDown('KeyU', 'keyboard'); fx(['tAtk']);
        const h2 = I.push('tmenu'); fx([]);
        h2.remove(); const after = fx(['tAtk']);
        I._keyDown('KeyU', 'keyboard');                      // keyboard auto-repeat while still physically held
        o.afterClose = { after, repeat: fx(['tAtk']) };
        I._keyUp('KeyU'); fx([]); I._keyDown('KeyU', 'keyboard');
        o.repress = fx(['tAtk']);
        I._keyUp('KeyU'); fx([]);
        // vehicle: pass context; same key F switches meaning, unrelated G keeps working
        const car = I.push('tcar', { pass: true }); fx([]);
        I._keyDown('KeyF', 'keyboard'); I._keyDown('KeyG', 'keyboard');
        o.car = { enabled: I.enabled, v: fx(['tUse', 'tExit', 'tWalk']) };
        o.carWhy = { use: I.blockedBy('tUse'), exit: I.blockedBy('tExit'), walk: I.blockedBy('tWalk'), shadowed: engine.describe().holds.shadowed ?? null };
        car.remove(); car.remove(); I._keyUp('KeyF'); I._keyUp('KeyG'); fx([]);
        o.carOut = { ctx: I.contexts.join() };
        // blur / tab hidden release everything
        I._keyDown('KeyU', 'keyboard'); I._keyDown('KeyG', 'keyboard');
        dispatchEvent(new Event('blur'));
        o.blur = I.keys.size;
        dispatchEvent(new Event('focus'));                   // back, then hide the tab (core/engine/page.js emits page:blur, Input releases)
        I._keyDown('KeyU', 'keyboard');
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
        o.hidden = I.keys.size;
        document.dispatchEvent(new Event('visibilitychange'));
        return o;
      });
      const J = JSON.stringify(r);
      check('menu pushes apply at the next fixed step', r.pendingEnabled === true && r.menu.enabled === false && r.menu.ctx === 'walk,tmenu', J);
      check('gameplay attack is pressed, menu action unreadable before the menu', r.base[0][0] && r.base[0][1] && !r.base[1][0], J);
      check('with the menu open the same key does not attack but triggers the menu action', !r.inMenu[0][0] && !r.inMenu[0][1] && r.inMenu[1][0], J);
      check('closing the menu leaves no held key (and auto-repeat does not bring it back)', !r.afterClose.after[0][1] && !r.afterClose.repeat[0][1], J);
      check('a fresh press after the menu works again', r.repress[0][0] && r.repress[0][1], J);
      check('vehicle context: F means exit, walk-F is shadowed, G still works, enabled stays true', r.car.enabled && !r.car.v[0][0] && r.car.v[1][0] && r.car.v[2][1], J);
      check('remove() twice is harmless and pops the context', r.carOut.ctx === 'walk', J);
      // blockedBy names every cause (it used to name only opaque holders, so a shadowed or switched-off action read as unblocked)
      check('blockedBy: an action whose context is not on the stack says context-off', JSON.stringify(r.baseWhy) === '["context-off:tmenu"]', J);
      check('blockedBy: an opaque menu above names the menu', JSON.stringify(r.menuWhy) === '["tmenu"]', J);
      check('blockedBy: a pass-through vehicle binding the same key says shadowed-by; readable actions say nothing', JSON.stringify(r.carWhy.use) === '["shadowed-by:tcar"]' && !r.carWhy.exit.length && !r.carWhy.walk.length, J);
      check('describe().holds.shadowed lists the shadowed action with the same causes', JSON.stringify(r.carWhy.shadowed?.tUse) === '["shadowed-by:tcar"]', J);
      check('window blur and tab hidden release all held keys', r.blur === 0 && r.hidden === 0, J);
    },
  },
  {
    name: '运行状态：每个界面件各用自己的冻结者与输入情境，关一个不放开另一个；runState 说清原因',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        // a skipped run still goes through its remaining steps (instantly, but through their awaits): the cutscene context and shot camera leave after them
        engine.timeline.skip(); engine.dev.step(1, { render: false }); await new Promise(r => setTimeout(r, 50)); engine.dev.step(1, { render: false });
        const o = {};
        engine.dev.halt('threedog'); o.test = engine.dev.runState;
        engine.dev.halt('player'); o.two = engine.dev.runState;
        engine.dev._unhalt('threedog'); o.after = engine.dev.runState; engine.dev._unhalt('player');
        engine.time.freeze('ui-help'); engine.time.freeze('ui-inventory'); engine.mod.get('freeze').release('ui-help'); o.still = engine.dev.runState;
        engine.mod.get('freeze').release('ui-inventory'); engine.dev.halt('threedog'); engine.dev._unhalt('threedog'); o.run = engine.dev.runState.state;
        const h = engine.time.freeze({ owner: 'menu' }); o.handle = engine.dev.runState.owners.join(); h.remove(); o.handleGone = engine.dev.runState.owners.join();
        engine.dev.halt({ owner: 'obj' }); engine.dev._unhalt({ owner: 'obj' }); o.objForm = engine.dev.runState.state; o.blocked = engine.dev.runState.blockedBy;
        o.desc = engine.describe().time.run.state; o.pl = engine.describe().camera.pointerLock;
        return o;
      });
      const J = JSON.stringify(r);
      check('only the bridge halted: halted', r.test.state === 'halted', J);
      check('a second halt on top lists both; ending the bridge keeps the other', r.two.state === 'halted' && r.two.owners.join() === 'threedog,player' && r.after.state === 'halted' && r.after.owners.join() === 'player', J);
      check('closing help releases only help: inventory still holds the freeze', r.still.state === 'frozen' && r.still.owners.join() === 'ui-inventory', J);
      check('freeze returns a handle: remove() releases only that owner; { owner } works for pause / resume too', r.handle === 'menu' && r.handleGone === '' && r.objForm === 'running', J);
      check('blockedBy is a list of input contexts / error / loading', Array.isArray(r.blocked), J);
      check('everyone released: running; describe carries it; the pointer-lock block always has a state', r.run === 'running' && r.desc === 'running' && typeof r.pl?.state === 'string', J);
    },
  },
  {
    name: '指针锁定：浏览器拒绝时 lastFailure 说明原因与时间、状态变 refused；画布中心有别的元素盖住时 covered 指出是谁',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.step(1, { render: false }); await new Promise(r => setTimeout(r, 50)); engine.dev.step(1, { render: false });   // intro cutscene holds the camera and input until skipped
        const c = engine.renderer.domElement, o = {}, saved = c.requestPointerLock;
        // headless Chromium may really grant or refuse a lock; stub the request so both outcomes are deterministic
        c.requestPointerLock = () => new Promise(() => {});          // a request that never answers
        const { firstPersonRig } = worldTest.rigs;
        const fp = engine.cameras.add(firstPersonRig({ pointerLock: true }), { priority: 50, blend: 0 });      // a lock is only asked for by a click (the browser needs a gesture)
        engine.dev.step(0.1, { render: false });   // the service makes it live on the next frame
        c.dispatchEvent(new MouseEvent('click', { bubbles: true }));   // the stubbed request never answers
        o.before = engine.describe().camera.pointerLock;
        c.requestPointerLock = () => Promise.reject(new Error('not allowed without a user gesture'));
        c.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await new Promise(r => setTimeout(r, 50));
        o.refused = engine.describe().camera.pointerLock;
        o.afterFailure = engine.input.swallowLockClick();
        fp.remove();
        c.requestPointerLock = undefined;
        const unsupported = engine.cameras.add(firstPersonRig({ pointerLock: true }), { priority: 50, blend: 0 });
        engine.dev.step(0.1, { render: false });
        o.noAPI = engine.input.swallowLockClick();
        c.requestPointerLock = saved;
        // an element above the canvas centre: describe names it
        const b = c.getBoundingClientRect(), cover = document.createElement('div');
        cover.id = 'test-cover'; cover.style.cssText = `position:fixed;left:${b.left}px;top:${b.top}px;width:${b.width}px;height:${b.height}px;z-index:99999`;
        document.body.appendChild(cover);
        o.covered = engine.describe().camera.pointerLock.covered;
        cover.remove();
        o.clear = engine.describe().camera.pointerLock.covered;
        unsupported.remove();
        return o;
      });
      const J = JSON.stringify(r);
      check('refusal or an unsupported canvas leaves the next press usable', r.afterFailure === false && r.noAPI === false, J);
      check('configured and asked by a click, no answer yet: requesting, no failure recorded', r.before.state === 'requesting' && r.before.lastFailure === null, J);
      check('a refused lock: state refused, lastFailure carries the reason and an age in seconds', r.refused.state === 'refused' && /user gesture/.test(r.refused.lastFailure?.reason) && typeof r.refused.lastFailure.agoSec === 'number', J);
      check('an element over the canvas centre is named in covered (#id); nothing over it gives null', r.covered === '#test-cover' && r.clear === null, J);
    },
  },
  {
    name: 'pointer lock: Esc under lock never reaches the page, so a lock the player ended opens the menu; one the engine ended does not',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.step(1, { render: false }); await new Promise(r => setTimeout(r, 50)); engine.dev.step(1, { render: false });   // intro cutscene holds
        // a stand-in lock: this test drives the events by hand (tests/specs/pointer-release.mjs has the real one). An end only counts after a start, as in a browser
        const change = () => document.dispatchEvent(new Event('pointerlockchange')), o = {};
        const locked = () => { Object.defineProperty(document, 'pointerLockElement', { value: engine.renderer.domElement, configurable: true }); change(); };
        const lost = () => { delete document.pointerLockElement; change(); };
        locked(); engine.page.releaseLock(); lost(); o.byEngine = engine.ui.isOpen('settings');
        locked(); lost(); o.byPlayer = engine.ui.isOpen('settings');
        locked(); lost(); o.again = engine.ui.isOpen('settings');   // the menu is on the stack: a second end of a lock changes nothing
        engine.ui.close('settings');
        const h = engine.time.freeze('test'); locked(); lost(); o.frozen = engine.ui.isOpen('settings'); h.remove();   // a game's own frozen screen keeps the mouse free, no menu over it
        return o;
      });
      const J = JSON.stringify(r);
      check('the engine releasing the lock opens nothing', r.byEngine === false, J);
      check('the player ending the lock opens the menu, once', r.byPlayer === true && r.again === true, J);
      check('with the game frozen nothing opens', r.frozen === false, J);
    },
  },
  {
    name: 'cutscene with possessed vehicle: default actors blocks input during cutscene (skip and natural end), explicit actors: [] stays free',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const e = window.engine, me = e.players.local, origChar = me.character, baseCam = e.cameras.live();
        const wait = n => __t.frames(n);
        await __t.until(() => e.dev.runState.state !== 'loading' && !e.timeline.playing && e.input.enabled && !e.time.frozen, 5000);
        e.dev.halt();
        const step = n => { for (let i = 0; i < n; i++) e.dev.step(1 / 60, { render: false, describe: false }); };

        const obj = new e.scene.constructor();
        obj.position.set(origChar.position.x + 10, 0, origChar.position.z);
        e.scene.add(obj);
        e.ops.allow(() => e.world.add({ id: 'ic_boat', kind: 'boat', position: obj.position.clone() }));
        const veh = e.characters.addVehicle({
          id: 'ic_boat',
          object: obj,
          speed: 0,
          camera: { distance: 12, height: 4 },
          drive() {},
          seatPosition: () => obj.position.clone(),
          exitPosition: () => obj.position.clone(),
        });

        let driveCalls = 0, leakedSkip = 0, leakedFinish = 0, bubbleAxisY = 0, mode = 'idle';
        const hold = me.possess('ic_boat', {
          drive: (_v, inp) => {
            driveCalls++;
            if (mode === 'skip' && inp.axis.y !== 0) leakedSkip++;
            if (mode === 'finish' && inp.axis.y !== 0) leakedFinish++;
            if (mode === 'bubble' && inp.axis.y > bubbleAxisY) bubbleAxisY = inp.axis.y;
            return { throttle: inp.axis.y, steer: inp.axis.x };
          },
        });
        step(4);
        const inVeh = { prio: e.cameras.live()?.priority ?? null, driveCalls };

        // 1. Default actors omitted + skip(): 'cutscene' blocks KeyW and restores vehicle camera on skip.
        const shot1 = e.timeline.play([{ camera: { to: { position: [25, 14, 25], lookAt: [0, 0, 0] }, duration: 4 } }], { skippable: true });
        step(4);
        mode = 'skip';
        e.input._keyDown('KeyW', 'keyboard');
        step(10);
        const duringSkip = {
          ctx: e.input.contexts.join(','),
          enabled: e.input.enabled,
          prio: e.cameras.live()?.priority ?? null,
          leakedSkip,
          axisY: e.input.axis.y,
        };
        e.input._keyUp('KeyW');
        mode = 'idle';
        e.timeline.skip();
        const end1 = await shot1;
        step(4);
        const afterSkip = {
          ending: end1.ending,
          ctx: e.input.contexts.join(','),
          enabled: e.input.enabled,
          prio: e.cameras.live()?.priority ?? null,
          isBaseCam: e.cameras.live() === baseCam,
        };

        // 2. Default actors omitted + natural finish: 'cutscene' blocks KeyW and releases cleanly when done.
        const shot2 = e.timeline.play([{ camera: { to: { position: [25, 14, 25], lookAt: [0, 0, 0] }, duration: 0.2 } }], { skippable: true });
        step(4);
        mode = 'finish';
        e.input._keyDown('KeyW', 'keyboard');
        step(6);
        const duringFinish = {
          ctx: e.input.contexts.join(','),
          enabled: e.input.enabled,
          prio: e.cameras.live()?.priority ?? null,
          leakedFinish,
        };
        for (let i = 0; i < 60 && e.timeline.playing; i++) step(2);
        const end2 = await shot2;
        e.input._keyUp('KeyW');
        mode = 'idle';
        step(4);
        const afterFinish = {
          ending: end2.ending,
          ctx: e.input.contexts.join(','),
          enabled: e.input.enabled,
          prio: e.cameras.live()?.priority ?? null,
          leakedFinish,
        };

        // 3. Explicit actors: [] leaves the possessed player free for bubble cutscenes.
        const shot3 = e.timeline.play([{ camera: { to: { position: [25, 14, 25], lookAt: [0, 0, 0] }, duration: 2 } }], { actors: [], skippable: true });
        step(4);
        mode = 'bubble';
        e.input._keyDown('KeyW', 'keyboard');
        step(6);
        const duringBubble = {
          ctx: e.input.contexts.join(','),
          enabled: e.input.enabled,
          prio: e.cameras.live()?.priority ?? null,
          bubbleAxisY,
        };
        e.input._keyUp('KeyW');
        mode = 'idle';
        e.timeline.skip();
        await shot3;
        step(4);

        // 4. Exit vehicle: restore original camera and character hold with zero stale drive callbacks.
        hold.remove();
        step(4);
        const callsAtExit = driveCalls;
        step(10);
        const afterExit = {
          body: me.body,
          prio: e.cameras.live()?.priority ?? null,
          isBaseCam: e.cameras.live() === baseCam,
          charHoldOwner: e.control.of(origChar)?.owner ?? null,
          staleDriveCalls: driveCalls - callsAtExit,
        };

        veh.remove();
        e.ops.allow(() => e.world.remove('ic_boat'));
        obj.removeFromParent();
        e.dev._unhalt();
        await wait(1);
        return { inVeh, duringSkip, afterSkip, duringFinish, afterFinish, duringBubble, afterExit };
      });
      const J = JSON.stringify(r);
      check('possessing vehicle activates ride camera (prio 10) and drive callback', r.inVeh.prio === 10 && r.inVeh.driveCalls > 0, J);
      check('default actors + skip: cutscene context blocks KeyW (zero leak) and restores ride camera', r.duringSkip.ctx.includes('cutscene') && !r.duringSkip.enabled && r.duringSkip.prio === 100 && r.duringSkip.leakedSkip === 0 && r.duringSkip.axisY === 0 && r.afterSkip.ending === 'skipped' && r.afterSkip.ctx === 'walk' && r.afterSkip.enabled && r.afterSkip.prio === 10 && !r.afterSkip.isBaseCam, J);
      check('default actors + natural finish: cutscene context blocks KeyW (zero leak) and releases cleanly', r.duringFinish.ctx.includes('cutscene') && !r.duringFinish.enabled && r.duringFinish.prio === 100 && r.duringFinish.leakedFinish === 0 && r.afterFinish.ending === 'finished' && r.afterFinish.ctx === 'walk' && r.afterFinish.enabled && r.afterFinish.prio === 10 && r.afterFinish.leakedFinish === 0, J);
      check('explicit actors: [] leaves possessed player input free', r.duringBubble.ctx === 'walk' && r.duringBubble.enabled && r.duringBubble.prio === 100 && r.duringBubble.bubbleAxisY > 0.5, J);
      check('exiting vehicle restores base camera and player-input hold with zero stale callbacks', r.afterExit.body === 'player' && r.afterExit.prio === 0 && r.afterExit.isBaseCam && r.afterExit.charHoldOwner === 'player-input' && r.afterExit.staleDriveCalls === 0, J);
    },
  },
];
