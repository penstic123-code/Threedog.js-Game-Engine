// engine.dev.inspect.seen(target): picture facts of one object without pixels. Each fact is built once so it holds and once so it fails,
// and a failing fact must carry its reason code (what `threedog expect seen.<target>.<fact>` prints when it fails).
// the facts `threedog expect` accepts for seen.* (SEEN_FACTS in @threedog/tools expect/facts.mjs): a fact added here must be added there
const SEEN_FACTS = ['found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow'];

export const specs = [
  {
    name: 'INSPECT-SEEN 画面断言：在画面里、没被挡、阴影落地、灯照到、没被隐藏，各有过与不过',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const E = engine, THREE = __threedogThree, scene = E.scene, cam = E.camera, R = E.renderer;
        E.dev.halt();
        const fog0 = scene.fog, shadows0 = R.shadowMap.enabled; scene.fog = null; R.shadowMap.enabled = true;
        cam.position.set(0, 5, 8); cam.lookAt(0, 5, 0); cam.updateMatrixWorld(true);
        // only this test's objects and lights: whatever the page has (ground, sky, default lights) is hidden for the run and put back after
        const others = scene.children.filter(o => o.visible), G = new THREE.Group(); G.name = 'seen-root';
        for (const o of others) o.visible = false;
        scene.add(G);
        const std = () => new THREE.MeshStandardMaterial();
        const add = (name, o, x, y, z) => { o.name = name; o.position.set(x, y, z); G.add(o); return o; };
        const hero = add('seen-hero', new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), std()), 0, 5, 0); hero.castShadow = true;
        const ground = add('seen-ground', new THREE.Mesh(new THREE.PlaneGeometry(40, 40), std()), 0, 0, 0); ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true;
        // the sun comes in low from +x so the lid above the hero (below) blocks the torch but not the sun; a wider shadow camera holds the long shadow
        const sun = add('seen-sun', new THREE.DirectionalLight(0xffffff, 2), 30, 10, 0); sun.castShadow = true; sun.target.position.set(0, 0, 0); G.add(sun.target);
        Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20 }); sun.shadow.camera.updateProjectionMatrix();
        const torch = add('seen-torch', new THREE.PointLight(0xffaa66, 5, 6), 0, 8, 0);
        const S = () => E.dev.inspect.seen('seen-hero'), out = {};
        const pick = (s, ...k) => Object.fromEntries(k.map(n => [n, n.startsWith('why.') ? s.why[n.slice(4)]?.code ?? null : s[n]]));
        scene.updateMatrixWorld(true);
        out.base = pick(S(), 'found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow');
        out.baseKeys = Object.keys(S()).filter(k => !['target', 'why', 'text', 'lights'].includes(k));
        out.torchOn = S().lights['seen-torch'];
        out.text = S().text.split('\n')[0];
        out.byObject = E.dev.inspect.seen(hero).found;
        // covered: an opaque wall between the camera and the hero, then the same wall see-through
        const wall = add('seen-wall', new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.2), std()), 0, 5, 4); scene.updateMatrixWorld(true);
        const cov = S(); out.covered = { visible: cov.visible, code: cov.why.visible?.code, names: /seen-wall/.test(cov.why.visible?.text ?? ''), screen: cov.screen };
        wall.material.transparent = true; wall.material.opacity = 0.5; out.glass = S().visible;
        G.remove(wall);
        // off screen
        const away = add('seen-away', new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), std()), 800, 5, 0); scene.updateMatrixWorld(true);
        out.away = pick(E.dev.inspect.seen('seen-away'), 'inView', 'screen', 'visible', 'drawn', 'why.inView', 'why.visible');
        G.remove(away);
        // hidden
        hero.visible = false; out.hidden = pick(S(), 'drawn', 'why.drawn', 'screen'); hero.visible = true;
        // not found
        out.nope = pick(E.dev.inspect.seen('seen-nope'), 'found', 'drawn', 'screen', 'why.found', 'why.visible');
        // shadow: receiver off, caster off, shadows off
        ground.receiveShadow = false; out.recOff = pick(S(), 'shadow', 'why.shadow'); ground.receiveShadow = true;
        hero.castShadow = false; out.castOff = pick(S(), 'shadow', 'why.shadow'); hero.castShadow = true;
        R.shadowMap.enabled = false; out.shadowsOff = pick(S(), 'shadow', 'why.shadow'); R.shadowMap.enabled = true;
        // shadow lands on nothing: the ground moved away
        ground.position.y = -1000; ground.visible = false; scene.updateMatrixWorld(true); out.noRec = pick(S(), 'shadow', 'why.shadow'); ground.visible = true; ground.position.y = 0;
        // lights: out of range, blocked by a caster, an unlit material
        torch.distance = 1; let s = S(); out.torchFar = { reach: s.lights['seen-torch'], code: s.why['lights.seen-torch']?.code };
        torch.distance = 6; torch.castShadow = true;
        const lid = add('seen-lid', new THREE.Mesh(new THREE.BoxGeometry(3, 0.2, 3), std()), 0, 6.5, 0); lid.castShadow = true; scene.updateMatrixWorld(true);
        out.noReception = S().lights['seen-torch'];
        hero.receiveShadow = true;
        s = S(); out.blocked = { reach: s.lights['seen-torch'], code: s.why['lights.seen-torch']?.code, names: /seen-lid/.test(s.why['lights.seen-torch']?.text ?? ''), sun: s.lights['seen-sun'] };
        G.remove(lid); torch.castShadow = false; hero.receiveShadow = false;
        const m0 = hero.material; hero.material = new THREE.MeshBasicMaterial(); out.unlit = pick(S(), 'lit', 'why.lit'); hero.material = m0;
        // 单张图挂着引擎的框边渐隐节点（或缓存节点）时框仍是死的：框外的投影物不投影；只有级联跟着视野走
        const sc = sun.shadow.camera, box0 = { left: sc.left, right: sc.right, top: sc.top, bottom: sc.bottom };
        Object.assign(sc, { left: -1, right: 1, top: 1, bottom: -1 }); sc.updateProjectionMatrix();
        sun.shadow.shadowNode = { isFadeShadowNode: true }; out.fadeOut = pick(S(), 'shadow', 'why.shadow');
        sun.shadow.shadowNode = { lights: [] }; out.cascOut = pick(S(), 'shadow');
        delete sun.shadow.shadowNode; Object.assign(sc, box0); sc.updateProjectionMatrix();
        scene.fog = fog0; R.shadowMap.enabled = shadows0; scene.remove(G); for (const o of others) o.visible = true; E.dev._unhalt();
        return out;
      });
      const b = r.base;
      check('过：正面的盒子 found / drawn / inView 为真，占屏 > 0.3%，可见比例 1，被灯照到，阴影落在地面上', b.found && b.drawn && b.inView && b.screen > 0.003 && b.visible === 1 && b.lit === 2 && b.shadow === 1 && r.torchOn === 1, JSON.stringify(r.base) + ' torch ' + r.torchOn);
      check('给出的事实就是 threedog expect 认的那张表（tools 的 SEEN_FACTS）', JSON.stringify(r.baseKeys) === JSON.stringify(SEEN_FACTS), r.baseKeys.join());
      check('传 Object3D 与传名字同样能找到；text 首行汇总', r.byObject && /^seen-hero: ✓ drawn/.test(r.text), r.text);
      check('不过：不透明墙挡在前面 → visible 降到 0.2 以下，原因 seen-covered 并点名墙；占屏不变（挡住不等于不在画面里）', r.covered.visible < 0.2 && r.covered.code === 'seen-covered' && r.covered.names && r.covered.screen > 0.003, JSON.stringify(r.covered));
      check('过：半透明墙不算挡', r.glass === 1, String(r.glass));
      check('不过：视锥外 → inView false、screen 0、visible 0，原因是 inspect scene 的 outside-frustum', !r.away.inView && r.away.screen === 0 && r.away.visible === 0 && !r.away.drawn && r.away['why.inView'] === 'outside-frustum' && r.away['why.visible'] === 'outside-frustum', JSON.stringify(r.away));
      check('不过：visible=false → drawn false，原因 hidden-self，占屏 0', !r.hidden.drawn && r.hidden['why.drawn'] === 'hidden-self' && r.hidden.screen === 0, JSON.stringify(r.hidden));
      check('不过：找不到的名字 → found false，各事实都带 seen-not-found', !r.nope.found && !r.nope.drawn && r.nope.screen === 0 && r.nope['why.found'] === 'seen-not-found' && r.nope['why.visible'] === 'seen-not-found', JSON.stringify(r.nope));
      check('不过：地面 receiveShadow=false → shadow 0，原因 seen-receiver-off', r.recOff.shadow === 0 && r.recOff['why.shadow'] === 'seen-receiver-off', JSON.stringify(r.recOff));
      check('不过：目标 castShadow=false → seen-caster-off；渲染器关阴影 → seen-shadows-off（开关之外还看阴影落没落地）', r.castOff.shadow === 0 && r.castOff['why.shadow'] === 'seen-caster-off' && r.shadowsOff.shadow === 0 && r.shadowsOff['why.shadow'] === 'seen-shadows-off', JSON.stringify([r.castOff, r.shadowsOff]));
      check('不过：下面没有接收面 → shadow 0，原因 seen-shadow-no-receiver', r.noRec.shadow === 0 && r.noRec['why.shadow'] === 'seen-shadow-no-receiver', JSON.stringify(r.noRec));
      check('不过：点光 distance 不够 → lights.seen-torch 0，原因 seen-light-out-of-range', r.torchFar.reach === 0 && r.torchFar.code === 'seen-light-out-of-range', JSON.stringify(r.torchFar));
      check('不接收阴影的目标仍受到点光照明', r.noReception === 1, String(r.noReception));
      check('不过：投影的盖子挡在点光和目标之间 → 0，原因 seen-light-blocked 并点名盖子；太阳仍照到', r.blocked.reach === 0 && r.blocked.code === 'seen-light-blocked' && r.blocked.names && r.blocked.sun === 1, JSON.stringify(r.blocked));
      check('不过：单张图挂着渐隐节点、目标在阴影框外 → shadow 0，原因 seen-shadow-out-of-range；换成级联节点（跟着视野）则不按框算', r.fadeOut.shadow === 0 && r.fadeOut['why.shadow'] === 'seen-shadow-out-of-range' && r.cascOut.shadow === 1, JSON.stringify([r.fadeOut, r.cascOut]));
      check('不过：不受光的材质 → lit 0，原因 seen-unlit-material', r.unlit.lit === 0 && r.unlit['why.lit'] === 'seen-unlit-material', JSON.stringify(r.unlit));
    },
  },
];
