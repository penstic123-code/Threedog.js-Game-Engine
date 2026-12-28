// Part of content validation (called by content-check.mjs): the audio table of content (content/audio.js -> { sounds, ambience, music, footsteps }).
// Content is data, so a function anywhere in it is an error (at run time the rule is dropped with a warning: core/audio/audioRules.js), and a sound
// written as a file path is an error like a model path: the file belongs in an asset pack, content names it.
const PATH = /[/\\]|\.(mp3|ogg|wav|m4a|aac|flac|webm|opus)$/i;
const COMPARE = ['gt', 'gte', 'lt', 'lte'];
const VOLUME = ['base', 'add', 'min', 'max'];
const RULE = ['sound', 'when', 'volume', 'fade', 'every', 'bus', 'reverb', 'filter'];
const SOUND_ONLY = ['sound', 'volume', 'every', 'bus'];
const FILTER_MIN = 80, FILTER_MAX = 20000;

// Shared definitions are fine. Only a reference back into the current path is cyclic.
function inspectData(v, at, err, path = new Set()) {
  if (typeof v === 'function') return at;
  if (!v || typeof v !== 'object') return;
  if (path.has(v)) { err('audio', `${at} is cyclic; content must be data`); return false; }
  path.add(v);
  let first;
  for (const [k, x] of Object.entries(v)) {
    const result = inspectData(x, `${at}.${k}`, err, path);
    if (result === false) return false;
    first ??= result;
  }
  path.delete(v);
  return first;
}

/** ctx: { c, err, warn, isObj, known, code, sounds } (code = the game's own .js source, where code-defined rules may live; sounds = asset pack sound names from assets.js) */
export function checkAudio({ c, err, warn, isObj, known, code, sounds: assetSounds = new Set() }) {
  const a = c.audio;
  if (a === undefined) return;
  if (!isObj(a)) return err('audio', 'audio must be an object { sounds, ambience, music, footsteps }');
  for (const k of Object.keys(a)) if (!['sounds', 'ambience', 'music', 'footsteps'].includes(k)) err('audio', `unknown audio key "${k}" (known: sounds, ambience, music, footsteps; levels stay in createEngine({ audio }))`);
  const f = inspectData(a, 'audio', err);
  if (f === false) return;
  if (f) err('audio', `${f} is a function; content is data: compare a measure ({ daylight: { gt: 0.15 } }), write volume as { base, add: { rain: 0.22 }, min, max }, or register a value with engine.audio.measure(name, fn) in code`);
  const table = (v, where) => {
    if (isObj(v)) return v;
    if (v !== undefined) err('audio', `${where} must be an object`);
    return {};
  };
  const sounds = table(a.sounds, 'audio.sounds'), music = table(a.music, 'audio.music'), tracks = table(music.tracks, 'audio.music.tracks');
  const named = n => typeof n === 'string' && (n in sounds || assetSounds.has(n) || new RegExp(`['"]?${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*:`).test(code));
  const srcs = v => typeof v === 'string' ? [v] : Array.isArray(v) ? v : isObj(v) ? [v.src].flat().filter(Boolean) : [];
  for (const [n, v] of Object.entries(sounds)) for (const s of srcs(v)) if (typeof s === 'string' && PATH.test(s)) err('audio',
    `audio.sounds.${n} names the file "${s}"; content names sounds only: register it in an asset pack (engine.assets.manifest({ sounds: { ${n}: '${s}' } })) and write '${n}'`);
  // the runtime throws audio-synth-gone for these (core/audio/audioVoice.js soundDef); said here too so `npm run check` catches it before a run
  for (const [n, v] of Object.entries(sounds)) if (v === 'synth' || isObj(v) && 'synth' in v) err('audio',
    `audio.sounds.${n} uses the old synth form; a synth is a sound asset (engine.assets.manifest({ sounds: { name: fn } }), engine modules' built-ins are already named): write ${n}: {} or { src: 'name', params }`);
  for (const [n, t] of Object.entries(tracks)) {
    if (t?.stems !== undefined && !Array.isArray(t.stems)) err('audio', `audio.music.tracks.${n}.stems must be a list`);
    for (const s of [typeof t === 'string' ? t : t?.url, ...(Array.isArray(t?.stems) ? t.stems : []).map(x => x?.url)]) if (typeof s === 'string' && PATH.test(s)) err('audio',
    `audio.music.tracks.${n} names the file "${s}"; register it in an asset pack's sounds and write its name`);
  }

  const checkWhen = (where, w) => {
    if (w === undefined || typeof w === 'function') return;
    if (!isObj(w)) return err('audio', `when of ${where} must be an object of condition keys / measures, got ${JSON.stringify(w)}`);
    for (const [k, v] of Object.entries(w)) if (isObj(v) && !Object.keys(v).every(x => COMPARE.includes(x))) err('audio',
      `when.${k} of ${where}: a measure is compared with { ${COMPARE.join(', ')} }, got ${JSON.stringify(v)}`);
  };
  (Array.isArray(a.ambience) ? a.ambience : a.ambience === undefined ? [] : (err('audio', 'audio.ambience must be a list of rules'), [])).forEach((r, i) => {
    const where = `ambience rule #${i + 1}`;
    if (!isObj(r)) return err('audio', `${where} must be an object { sound, when, volume, ... }`);
    for (const k of Object.keys(r)) if (!RULE.includes(k)) err('audio', `${where} has an unknown key "${k}" (known: ${RULE.join(', ')})`);
    const acoustic = r.reverb !== undefined || r.filter !== undefined;
    if (acoustic) {
      const extra = SOUND_ONLY.filter(k => k in r);
      if (extra.length) err('audio', `${where} sets reverb / filter and plays no sound, so ${extra.join(' / ')} does not belong on it`);
      if (r.reverb !== undefined) {
        if (typeof r.reverb === 'number') {
          if (!Number.isFinite(r.reverb) || r.reverb < 0 || r.reverb > 1) err('audio', `reverb of ${where} must be a number 0-1, got ${r.reverb}`);
        } else if (isObj(r.reverb)) {
          for (const k of Object.keys(r.reverb)) if (!VOLUME.includes(k)) err('audio', `reverb of ${where} has an unknown key "${k}" (known: ${VOLUME.join(', ')})`);
        } else err('audio', `reverb of ${where} must be a number 0-1 or { ${VOLUME.join(', ')} }, got ${JSON.stringify(r.reverb)}`);
      }
      if (r.filter !== undefined) {
        const badHz = v => typeof v !== 'number' || !Number.isFinite(v) || v < FILTER_MIN || v > FILTER_MAX;
        if (typeof r.filter === 'number') {
          if (badHz(r.filter)) err('audio', `filter of ${where} must be a cutoff frequency ${FILTER_MIN}-${FILTER_MAX} Hz, got ${r.filter}`);
        } else if (isObj(r.filter)) {
          const entries = Object.entries(r.filter);
          if (!entries.length) err('audio', `filter of ${where} must name at least one bus cutoff (${FILTER_MIN}-${FILTER_MAX} Hz)`);
          for (const [bus, hz] of entries) if (badHz(hz)) err('audio', `filter.${bus} of ${where} must be ${FILTER_MIN}-${FILTER_MAX} Hz, got ${JSON.stringify(hz)}`);
        } else err('audio', `filter of ${where} must be a cutoff frequency (${FILTER_MIN}-${FILTER_MAX} Hz) or { bus: Hz }, got ${JSON.stringify(r.filter)}`);
      }
    } else if (typeof r.sound !== 'string') err('audio', `${where} needs sound: a name from audio.sounds`);
    else if (!named(r.sound)) warn('audio', `${where} plays "${r.sound}", which audio.sounds does not define (sounds: ${known(sounds)}); it stays silent unless code defines it`);
    if (r.fade !== undefined && (typeof r.fade !== 'number' || !Number.isFinite(r.fade) || r.fade < 0)) err('audio', `fade of ${where} must be a non-negative number, got ${JSON.stringify(r.fade)}`);
    checkWhen(where, r.when);
    if (isObj(r.volume)) for (const k of Object.keys(r.volume)) if (!VOLUME.includes(k)) err('audio', `volume of ${where} has an unknown key "${k}" (known: ${VOLUME.join(', ')})`);
  });
  if (music.rules !== undefined && !Array.isArray(music.rules)) err('audio', 'audio.music.rules must be a list of { track, when } rules');
  (Array.isArray(music.rules) ? music.rules : []).forEach((r, i) => {
    const where = `music rule #${i + 1}`;
    if (r?.track != null && typeof r.track !== 'string') err('audio', `${where} track must be a track name (a string), got ${JSON.stringify(r.track)}`);
    else if (r?.track != null && !(r.track in tracks) && !named(r.track)) warn('audio', `${where} picks track "${r.track}", which audio.music.tracks does not define (tracks: ${known(tracks)})`);
    checkWhen(where, r?.when);
  });
  for (const [type, n] of Object.entries(table(a.footsteps, 'audio.footsteps'))) if (typeof n !== 'string' || !named(n)) warn('audio',
    `footsteps.${type} plays "${n}", which audio.sounds does not define (sounds: ${known(sounds)})`);
}
