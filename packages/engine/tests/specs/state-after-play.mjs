// engine.dev.state.apply: what `threedog state` and `shot` stand on. A new run must not undo a pos given in the same call while the tool prints Set,
// and a camera pose far from the player must load the world around what it looks at.
export const specs = [{
  name: 'state.apply: pos survives the run that fresh / play starts; a camera pose moves the world focus',
  url: '/?cutscene=skip',
  async run({ check, ev }) {
    const r = await ev(async () => {
      const at = () => ({ x: Math.round(engine.players.local.character.position.x), z: Math.round(engine.players.local.character.position.z) });
      const res = await engine.dev.state.apply({ fresh: 1, play: 1, pos: '37,-41' });
      const placed = at();
      // a pose far from the player: the text a URL or `threedog state cam=` carries (and shot --cam); the world loads around what it looks at
      await engine.dev.state.apply({ cam: '300,40,300,320,0,320' });
      const focus = { x: engine.view.focus.x, z: engine.view.focus.z };
      await engine.dev.state.apply({ cam: '-120,30,-80,-100,2,-60,40' });
      const pose = { cam: engine.camera.position.toArray().map(Math.round), focus: [engine.view.focus.x, engine.view.focus.z], fov: engine.camera.fov };
      const h = engine.dev.pose({ position: [5, 6, 7], target: [0, 1, 0] });
      engine.dev.step(0.02);   // a pose from code is live on the next frame (state.apply waits for it itself)
      const object = engine.camera.position.toArray();
      h.remove();
      let bad = ''; try { engine.dev.pose({ position: [1, 2] }); } catch (err) { bad = err.code; }
      return { ok: res.ok, placed, focus, pose, object, bad };
    });
    check('[guard] applyState({ fresh, play, pos }) leaves the player at pos, not at the start of the new run', r.ok && r.placed.x === 37 && r.placed.z === -41, JSON.stringify(r));
    check('[guard] state.apply({ cam: "x,y,z,tx,ty,tz,fov" }) shows that pose: camera, focus and lens',
      r.pose.cam.join() === '-120,30,-80' && r.pose.focus.join() === '-100,-60' && r.pose.fov === 40, JSON.stringify(r.pose));
    check('dev.pose({ position, target }) takes a pose in code; a malformed one throws pose-define', r.object.join() === '5,6,7' && r.bad === 'pose-define', JSON.stringify([r.object, r.bad]));
    check('[guard] a pose moves engine.view.focus to its target, so the world loads there and not around the player', r.focus.x === 320 && r.focus.z === 320, JSON.stringify(r));
  },
}];
