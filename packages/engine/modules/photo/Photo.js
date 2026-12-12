// Photo mode: a sharper shot, then restore. Resolution and the shadow maps of every casting DirectionalLight in the scene rise for the one frame, so normal
// frame rate is unaffected. Why every one: the sun is usually the game's own light.
// Bloom follows the game's post by default (bloom: null): a photo looks like the game; bloom: true / false forces it for the shot only. The bloom effect is found by its role (about.acts "glow"), not its name; every effect with that role follows the option and the settings bloom row.
//
// Taking a photo is the op photo.take (recipes/03-shared-ops.md): the photo key, a game's shutter button, the dev bridge and tests all run it, and
// photo.canTake (true or a reason) is its can. engine.photo.take() is the low-level capture the op calls (no checks).
// const r = engine.ops.run('photo.take');   // r.value = { url, time, position, subject } or r.code (e.g. 'noFilm')
// When the photo key's op is refused the module emits photo:denied { reason } (the game shows it; a button reads r.code itself).
// subject is what is in the middle of the frame { name, kind, distance }: NPC (kind 'npc'), named object ('object'),
// vegetation ('vegetation'; after hitting an instanced mesh, vegetation.plantOf reads the kind from the hit); null when it hits the sky or an unnamed ground.
// The photo key (action 'photo') is the game's: engine.input.bind('photo', ['KeyC', 'PadX']), presets.bindings.photo (P / gamepad RB) or [] for no key
// engine.photo.addCamera({ position, lookAt, fov }) is the photo camera: a shot rig above the game's cameras (PRIORITY.photo) that h.rig.set(...) moves and h.remove() gives back.
// Shutter sound: the game's createEngine({ audio: { sounds: { shutter } } }) supplies a file, otherwise a synthesized fallback
import * as THREE from 'three/webgpu';
import { shotRig } from '../../core/scene/shotRig.js';
import { PRIORITY } from '../../core/scene/cameras.js';
import { warnOnce } from '../../core/base/validate.js';
import { builtInSounds } from '../../core/assets/assetManifest.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { toast } from '../../ui/UI.js';
import { coded } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { setShadowUpdate, shadowsOn } from '../../render/backend.js';
import { borrowRatio, renderRatio } from '../../core/scene/pixelRatio.js';
const GROUP = 'photo';   // attachment group in engine.saves
const TAKE_KEYS = ['scale', 'shadowMapSize', 'bloom', 'quality', 'format'];
// scale multiplies the drawing buffer's pixels for the shot: 0, a negative or NaN would make an empty canvas and a 0x0 depth texture (a WebGPU validation
// error, a blank photo). A tenth is the smallest: below it a small canvas rounds to no pixels. Infinity is refused with the rest; the ratio is capped at 3 anyway
const SCALE_SPEC = { scale: { type: 'number', min: 0.1, optional: true, desc: 'Resolution multiplier, default 1.6; at least 0.1' } };
const TAKE_SCHEMA = keysSchema(TAKE_KEYS, {}, SCALE_SPEC);

export class Photo {
  constructor(engine, { scale = 1.6, shadowMapSize = 4096, bloom = null, quality = 0.92, format = 'image/jpeg', maxAlbum = 50 } = {}) {
    Object.assign(this, { engine, scale, shadowMapSize, bloom, quality, format, maxAlbum });
    this.album = [];
    this._n = 0;                        // shots taken this run (photo id = shot time + sequence number)
    this._cam = null;                   // the photo camera's handle while photo mode holds the view
    this.canTake = () => true;          // the op's can: a game returns false or a reason string (e.g. 'noFilm') to refuse
  }

  /**
   * Take the view for framing a photo: a shot rig at PRIORITY.photo (above the game's cameras, below engine.dev.pose), starting where the output camera is unless given.
   * A second call replaces the first. Returns the camera handle: h.rig.set({ position, lookAt, fov }) moves it, h.remove() gives the view back
   * @param {{ position?: any, lookAt?: any, fov?: number }} [o] @returns {any}
   */
  addCamera({ position, lookAt, fov } = {}) {
    const e = this.engine, c = e.camera;
    this._cam?.remove();
    position ??= c.position.toArray();
    lookAt ??= c.getWorldDirection(new THREE.Vector3()).add(c.position).toArray();
    return this._cam = e.cameras.addOwn(shotRig({ position, lookAt, fov }), { priority: PRIORITY.photo, name: 'photo' });
  }

  /** Capture a photo now, without checks (the op photo.take checks canTake and calls this). Returns { url, time, position, subject } */
  take(opts = {}) {
    readParams('photo.take()', TAKE_SCHEMA, opts);
    const o = this._opts(opts);
    return this._keep(this._shoot(o, () => this.engine.gfx.renderOnce()));
  }
  _opts(opts) { return { scale: this.scale, shadowMapSize: this.shadowMapSize, bloom: this.bloom, quality: this.quality, format: this.format, ...opts }; }
  /** One frame drawn by draw() at the pixel ratio times o.scale, read in the same task, with photo-sized shadows and the bloom choice (a test passes its own draw to see what is held during it) */
  _shoot(o, draw) {
    const e = this.engine, r = e.renderer;
    const glows = e.gfx.post.byRole('glow', 'bloom'), suns = [];   // the option follows every effect that declares the glow role (about.acts), whatever its name
    // Native Quality owns shadow map sizing, so avoid calling gfx.shadows.setMapSize when Quality is active.
    if (!e.quality && shadowsOn(e)) e.scene.traverse(l => { if (l.isDirectionalLight && l.castShadow && l.visible) suns.push([l, l.shadow.mapSize.x, l.shadow.mapSize.y]); });
    const forceBloom = typeof o.bloom === 'boolean' && glows.length > 0;
    let bloomHolds = [], ratioBack = null;
    // restored in finally: a throw mid-shot (a failed WebGPU frame, a tainted canvas in toDataURL) must not leave the game running at the photo's
    // pixel ratio and shadow map size with photo's bloom hold still on
    try {
      ratioBack = borrowRatio(e, Math.min(3, renderRatio(e) * o.scale));
      for (const [l, w, h] of suns) e.gfx.shadows.setMapSize(l, Math.max(w, o.shadowMapSize), Math.max(h, o.shadowMapSize));   // at least the photo size; a larger map the game uses is never lowered
      // a hold on the system layer, removed after the shot: the game's own choice stays what it was (tests/specs/render-once.mjs); a settings restriction still wins
      if (forceBloom) bloomHolds = glows.map(h => e.mod(`post.${h.name}.enabled`, { owner: 'photo', set: o.bloom, layer: 'system' }));
      setShadowUpdate(e.scene, { now: true });     // shadows may update only every few frames (engine.gfx.shadows.add({ kind: 'budget' })); force an update on the photo frame
      draw();   // the frame the player sees, post included (a fresh frame on WebGPU, engine.gfx.renderOnce); read below in the same task
      return r.domElement.toDataURL(o.format, o.quality);
    } finally {
      ratioBack?.();
      for (const [l, w, h] of suns) e.gfx.shadows.setMapSize(l, w, h);
      for (const h of bloomHolds) h.remove();
    }
  }
  _keep(url, extra = {}) {
    const e = this.engine;
    const p = e.control.position() ?? e.view.focus;   // where whoever the user controls stands (the local player)
    const shot = { url, time: e.calendar?.clock ?? '', position: p ? { x: Math.round(p.x), z: Math.round(p.z) } : null, subject: this.subject(), ...extra };
    this.album.unshift(shot); if (this.album.length > this.maxAlbum) this._drop(this.album.pop());
    this._persist(shot);
    e.events.emit('photo:taken', shot);
    e.audio.playSfx('shutter');
    return shot;
  }

  // ---------- photos are stored separately (Blob, not in the world save JSON) ----------
  /** Store into IndexedDB: convert the data: URL to a Blob; failures must be reported, never dropped silently.
   *  Afterwards the album keeps a blob: URL instead of the data: string (a full-size JPEG string is megabytes of JS heap; 50 of them add up) */
  async _persist(shot) {
    const id = shot.id = `${Date.now().toString(36)}-${this._n++}`;   // wall-clock: photo id
    const meta = { time: shot.time, position: shot.position, subject: shot.subject };
    try {
      await this.engine.saves.writeAttachment(GROUP, id, async () => {   // a function, so saves.flush() also waits for the bytes of this photo
        const blob = await (await this.engine.host.fetch(shot.url)).blob();
        if (this.album.includes(shot) && !this._signal?.aborted) shot.url = URL.createObjectURL(blob);   // still in the album: hold the bytes as a Blob from now on
        return blob;
      }, meta);
      if (!this.album.includes(shot)) this.engine.saves.eraseAttachment(GROUP, id).catch(err => this._fail(err));
    } catch (err) { this._fail(err); }
  }
  /** Photos pushed out of the album: delete from storage and release the blob: URLs created at load */
  _drop(shot) {
    if (shot.url.startsWith('blob:')) URL.revokeObjectURL(shot.url);
    if (shot.id) this.engine.saves.eraseAttachment(GROUP, shot.id).catch(err => this._fail(err));
  }
  /** At startup / after importing a save file, read the stored photos back into the album (newest first, merged with and de-duplicated against what is already there) */
  async restore() {
    let rows; try { rows = await this.engine.saves.attachments(GROUP); } catch (err) { this._fail(err); return; }
    if (this._signal?.aborted) return;   // removed while the rows were read: no Blob URLs from here on
    const have = new Set(this.album.map(s => s.id));
    for (const r of rows) if (!have.has(r.id)) this.album.push({ ...r.meta, id: r.id, url: URL.createObjectURL(r.blob), at: r.at });   // meta first: an imported file's meta.url must not replace the photo
    this.album.sort((a, b) => (b.at ?? Infinity) - (a.at ?? Infinity) || 0);   // a just-taken shot has no `at`: goes first
    while (this.album.length > this.maxAlbum) this._drop(this.album.pop());
  }
  _fail(err) {
    warnOnce(coded('save-write', `[photo] failed to save photo: ${err?.message ?? err}`), 'photo-save-fail');   // fixed key: the message names the photo id, so it would never dedupe
    if (this._toasted) return;   // every photo of a session fails alike (private mode): the player hears it once
    this._toasted = true;
    toast(this.engine, this.engine.i18n.t('saves.failed', { why: err?.message || String(err) }), { kind: 'error', ms: 5000 });
  }

  /** What is in the middle of the frame: { name, kind, distance } or null (usable without taking a photo) */
  subject() {
    const e = this.engine, skip = new Set([(e.has('sky') && e.gfx.sky)?.dome, e.players.local?.character?.root].filter(Boolean));
    const hit = e.rays.pick(0, 0, { targets: [e.scene], filter: h => !h.object.isPoints && !h.object.isSprite && !under(h.object, skip) });
    if (!hit) return null;
    const distance = Math.round(hit.distance * 10) / 10;
    if (hit.object.isInstancedMesh) {   // instanced things (vegetation): ask vegetation which kind it is; any other instanced mesh falls through to its name below
      const v = e.vegetation?.plantOf(hit);   // the plant the ray hit, from the hit itself: a lamp near a tree is not that tree, and a canopy hit far from the trunk still is
      if (v) return { name: v.species, kind: 'vegetation', distance };
    }
    // an NPC anywhere up the chain wins over a named part on the way: character bodies name their parts ('torso', 'head'), and a photo of
    // someone is a photo of that someone, not of their torso. Only without an NPC does the nearest named object count
    const npcs = e.characters?.npcs?.list() ?? [];
    for (let o = hit.object; o; o = o.parent) { const npc = npcs.find(n => n.root === o); if (npc) return { name: npc.name, kind: 'npc', distance }; }
    for (let o = hit.object; o; o = o.parent) if (o.userData.name || o.name) return { name: o.userData.name ?? o.name, kind: 'object', distance };
    return null;
  }
}

function under(o, set) { for (let p = o; p; p = p.parent) if (set.has(p)) return true; return false; }

const STRINGS = { 'zh-CN': { 'module.photo': '拍照', 'photo.action': '拍照' }, en: { 'module.photo': 'photo', 'photo.action': 'Take photo' } };

const PHOTO_PARAMS = keysSchema(['maxAlbum', ...TAKE_KEYS], {}, SCALE_SPEC);

/** Photo module. Once installed: engine.ops.run('photo.take') takes a photo through photo.canTake; engine.photo.take() captures without checks */
export function photo(all = {}) {
  readParams('photo', PHOTO_PARAMS, all);
  const opts = all;
  let ph = null;
  return {
    name: 'photo', skipKind: 'none', type: 'tool', params: PHOTO_PARAMS, options: all, label: 'Photo mode', optional: ['sky', 'calendar', 'vegetation', 'characters'],
    install(e, ctx) {
      e.i18n.set(STRINGS);
      // declared only: the game binds the key (presets.bindings.photo or its own; [] = no key), so every key in a game comes from one bindings table
      ctx.input.define('photo', { label: 'photo.action' });
      if (e.input.keysOf('photo').length) ctx.track(e.input.addTouchButton('photo', 'photo.action'));
      builtInSounds(e.assets, { shutter: (audio, p, out) => {   // sound asset 'shutter', silent until audio.sounds names it
        audio.playNoise({ dur: 0.03, type: 'highpass', freq: p.freq ?? 3000, vol: p.volume ?? 0.4, out });
        audio.playNoise({ dur: 0.05, type: 'bandpass', freq: 1800, vol: (p.volume ?? 0.4) * 0.75, delay: 0.07, out }); return 0.15;
      } });
      ph = new Photo(e, opts);
      ph._signal = ctx.signal;   // aborts when the module is removed: async work that finishes later must not create Blob URLs nobody will revoke
      ph.restore();                                  // read photos taken last time back from storage
      const allowed = () => { const r = ph.canTake(); return r === true ? true : typeof r === 'string' && r ? r : 'denied'; };
      ctx.ops.define('photo.take', {
        desc: 'Take a photo (refused when photo.canTake() returns false or a reason)',
        can: allowed,
        run: () => ph.take(),
        offers: () => [{}],
        reasons: { denied: 'photo.canTake() returned false' },
      });
      ctx.track(e.events.on('save:imported', () => { ph.restore().catch(err => reportError(e, err, 'photo restore after save:imported', { soft: true })); }));   // fire and forget on purpose: returning the Promise would fail an unrelated load   // after restoring from a save file, the attachments in the file (photos) also go into the album
      return ph;
    },
    dispose() {
      ph._cam?.remove();   // photo mode ends with the module: the view goes back
      for (const s of ph.album) if (s.url.startsWith('blob:')) URL.revokeObjectURL(s.url);   // a blob: URL holds its bytes until revoked, past the engine's life
      ph.album.length = 0;   // the album goes with the module (the stored photos stay in storage)
    },
    frame(dt, e) {
      if (!e.input.pressed('photo')) return;
      const r = e.ops.run('photo.take', {}, { source: 'player' });
      if (!r.ok && r.code !== 'halted') e.events.emit('photo:denied', { reason: r.code });
    },
    // "did the shot land and what was in it": album size and the newest shot's subject; whether it can be taken now is describe().actions (photo.take)
    describe(e) {
      const s = ph.album[0];
      return { album: ph.album.length, maxAlbum: ph.maxAlbum, keyBound: e.input.keysOf('photo').length > 0,
        last: s ? { time: s.time, position: s.position, subject: s.subject?.name ?? null } : null };
    },
  };
}

export const handRolled = 'none: a screenshot is one browser call, and a hint would add nothing to it';
