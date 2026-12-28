// The one exit for errors while the native game runs (docs/plans/done/2026-12-08-single-loop-design.md section 4).
// What reaches it, and what it does, by how bad the error is:
//   material  a shader or pipeline the GPU compiler refused (NativeBackend files it in shaderFaults, with the material and mesh named): that material, on every mesh of
//             the scene, is swapped for a plain stand-in; the object is skipped for the one frame it failed in, the next frame draws the stand-in
//   pass      a compute pass whose shader was refused: it is skipped from then on (nothing to swap), told once
//   resource  a file the game needed could not be read or baked (asset-* codes: a model load that rejected, or the asset code's reportError)
//   audio     no sound device (native-audio-unavailable): the game runs on a silent (none) output, told once
//   vram      DXGI could not read the video memory budget (native-vram-unreadable): a default budget is used, logged once, no toast
//   game      any other error core reported as gameplay (engine:error), and a picture / ui module core switched off (module:disabled)
//   render    a core step that failed softly (the draw, beginFrame, stream.update: core calls host.reportSoft before its own once-per-site report), for another reason than a lost
//             device (a GPU allocation, a driver error): told once; the game goes on, a later good draw clears the count
//   frame     an error that escaped the engine tick (host.poll, present, an engine bug): same as render
//   fatal     the device was removed, or render / frame errors repeated for FAIL_FRAMES frames in a row with nothing drawn: the player is told (a system message box,
//             since a dead device cannot draw one), the loop stops, a valid playthrough gets a final autosave, then onFatal runs (default: dispose)
// Every level is told to the player (toast), written to errors.log in the save folder (JSON lines: the packaged exe has no console) and listed in describe().faults.
// A repeat of the same error is counted, not told or written again.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { DEV } from '../../engine/core/base/validate.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { toast } from '../../engine/ui/UI.js';
import { native, isDeviceLost } from './addon.js';

const FAIL_FRAMES = 60;   // frames in a row that drew nothing before the game stops instead of showing a frozen picture (1 s at 60 fps)
const KEEP = 20;          // entries describe().faults lists

const STRINGS = {
  'zh-CN': {
    'native.fault.material': '有一种材质无法显示，已用普通材质代替', 'native.fault.pass': '有一个画面效果无法运行，已跳过，详情见 errors.log',
    'native.fault.resource': '有文件无法读取，相关内容可能缺失，详情见 errors.log', 'native.fault.game': '游戏里出了一个错误，详情见 errors.log',
    'native.fault.render': '画面出了一个错误，详情见 errors.log', 'native.fault.audio': '没有可用的声音设备，游戏静音运行', 'native.fault.title': '游戏出错',
    'native.fault.fatalStopping': '游戏无法继续，现在退出', 'native.fault.fatal': '游戏无法继续，进度已保存，现在退出',
    'native.fault.fatalUnsaved': '游戏即将退出，本次自动存档未完成', 'native.fault.fatalCorrupted': '游戏状态异常，已跳过本次存档，现在退出',
  },
  en: {
    'native.fault.material': 'A material could not be drawn and is shown as a plain stand-in', 'native.fault.pass': 'A picture effect could not run and is skipped (details in errors.log)',
    'native.fault.resource': 'A file could not be read, some content may be missing (details in errors.log)', 'native.fault.game': 'An error happened in the game (details in errors.log)',
    'native.fault.render': 'The picture hit an error (details in errors.log)', 'native.fault.audio': 'No sound device was found, the game runs without sound', 'native.fault.title': 'Game error',
    'native.fault.fatalStopping': 'The game closes now because of an error', 'native.fault.fatal': 'The game cannot go on. Your progress was saved and the game closes now',
    'native.fault.fatalUnsaved': 'The final autosave did not complete. The game closes now', 'native.fault.fatalCorrupted': 'The game hit a simulation error. This save was skipped and the game closes now',
  },
};
/** the toast text of a level: the ones without a text of their own use the nearest */
const TEXT = { frame: 'render', module: 'game', fatal: 'fatalStopping' };
/** levels only written to the log and describe(): the player can do nothing about them and nothing they see is wrong */
const QUIET = new Set(['vram']);

/**
 * @param {any} engine
 * @param {{ dir: string, headless: boolean, shaderFaults: () => any[], onFatal?: (info: any) => any }} o
 *   dir: where errors.log goes (the save folder); shaderFaults: takes the pipelines the backend could not make; onFatal: what ends the game after the message (default: dispose the engine)
 */
export function createFaults(engine, { dir, headless, shaderFaults, onFatal = () => engine.dispose(), onEntry = null }) {
  engine.i18n.set(STRINGS);
  const file = join(dir, 'errors.log');
  /** @type {{ level: string, code: string, message: string, where: string, time: string, count: number }[]} */
  const list = [];
  const seen = new Map();   // level|code|first line -> its entry: a repeat is counted
  const byLevel = Object.create(null);
  const firstByLevel = Object.create(null);
  const standIns = new Map();   // broken material -> the stand-in that replaced it
  let total = 0, ending = false, dead = null, renderStreak = 0, tickStreak = 0, logError = null;

  const write = entry => {
    try { mkdirSync(dir, { recursive: true }); appendFileSync(file, JSON.stringify(entry) + '\n'); logError = null; }
    catch (e) { logError = String(e?.message ?? e); console.error(`[native] could not write ${file}: ${logError}`); }   // the log must never be the thing that throws
  };

  /** Tell the player, write the log, remember: once per distinct error. @param {string} level @param {any} err @param {string} where */
  function tell(level, err, where) {
    const message = String(err?.message ?? err), code = err?.code ?? 'native-frame-error';
    const key = `${level}|${code}|${message.split('\n')[0]}`;
    const known = seen.get(key);
    if (known) { known.count++; return known; }
    const entry = { level, code, message, where, time: new Date().toISOString(), count: 1, ...(err?.fix ? { fix: err.fix } : {}), ...(err?.at ? { at: err.at } : {}) };
    seen.set(key, entry);
    byLevel[level] = (byLevel[level] ?? 0) + 1;
    if (!firstByLevel[level]) firstByLevel[level] = entry;
    list.push(entry); if (list.length > KEEP) list.shift();
    total++;
    write(entry);
    try { onEntry?.(entry); } catch { /* mirror hook must never throw */ }
    console.error(`[native] ${level} (${where}): ${message.split('\n')[0]}`);
    // the toast part may not be there (headless, a game without ui): the log has it
    if (!QUIET.has(level)) try { toast(engine, engine.i18n.t(`native.fault.${TEXT[level] ?? level}`), { kind: 'error', ms: level === 'fatal' ? 8000 : 6000 }); }
    catch { /* no toast part */ }
    return entry;
  }

  const inScene = o => { for (let p = o; p; p = p.parent) if (p === engine.scene) return true; return false; };

  /** The plain material a broken one is replaced by: magenta in dev (it is a bug to fix), a quiet gray for the player */
  const standInFor = broken => {
    let s = standIns.get(broken);
    if (!s) { s = new MeshBasicNodeMaterial({ color: DEV ? 0xff00ff : 0x808080 }); s.name = `stand-in for ${broken.name || broken.type}`; standIns.set(broken, s); }
    return s;
  };

  /** A refused pipeline of a mesh in the scene: its material goes, on every mesh that shows it (one per frame would cost a frame each). @param {any} err @returns {boolean} whether it was swapped */
  function degradeMaterial(err) {
    const ro = err.renderObject, broken = ro?.material;
    // not the scene's: a post effect's quad, or a shadow / depth pass material no scene mesh holds. Nothing to swap
    if (!ro || !broken || !inScene(ro.object)) return false;
    const standIn = standInFor(broken);
    let swapped = 0;
    engine.scene.traverse(o => {
      if (!o.material) return;
      if (Array.isArray(o.material)) o.material = o.material.map(m => (m === broken ? (swapped++, standIn) : m));
      else if (o.material === broken) { o.material = standIn; swapped++; }
    });
    return swapped > 0;
  }

  /** Stop: tell, save, show the system message, then onFatal. Once. @param {any} err @param {string} where */
  function fatal(err, where) {
    if (ending) return;
    ending = true;   // the first log observer or toast may report another device failure
    const rt = engine._runtime, saves = engine.saves;
    let corrupted = false, transition = false;
    const stopUnsafeWrites = () => {
      corrupted ||= !!(rt.failure || rt.error);
      transition ||= !!saves?._replace.pendingReplacement;
      if ((corrupted || transition) && saves && !saves._replace.closed) saves._stopTaking(corrupted);
    };
    stopUnsafeWrites();   // no observer can start a new write of a damaged state
    const entry = tell('fatal', err, where);
    dead = entry;
    // Keep the fatal halt until disposal. The hold callback finishes an active sliced save
    // without another frame, or discards it if the state is damaged.
    try { engine.mod('halt', { owner: 'threedog:native-fatal', layer: 'system' }); }
    catch (e) { rt.halted = true; saves?._endLive(corrupted); entry.haltError = String(e?.message ?? e); }
    stopUnsafeWrites();   // an observer or a halt watcher may itself have started a replacement
    (async () => {
      entry.saved = false;
      try {
        if (corrupted) entry.saveSkipped = 'corrupted-simulation';
        else if (!saves?.files) entry.saveSkipped = 'files-disabled';
        else if (!engine.session?.playing) entry.saveSkipped = 'not-playing';
        else if (transition) entry.saveSkipped = 'state-transition';
        else entry.saved = await saves._ask(saves.autoSlot(), true) === true;
      } catch (e) { entry.saveError = String(e?.message ?? e); }
      write({ ...entry, final: true });
      const msgKey = corrupted ? 'native.fault.fatalCorrupted' : entry.saved ? 'native.fault.fatal' : 'native.fault.fatalUnsaved';
      try { if (!headless) native.messageBox(engine.i18n.t('native.fault.title'), `${engine.i18n.t(msgKey)}\n\n${entry.message.split('\n')[0]}\n${file}`); }
      catch (e) { console.error('[native] could not show fatal message:', e); }
      try { await engine.host.closeAudio?.(); } catch (e) { console.error('[native] could not close audio:', e); }
      await onFatal(entry);
    })().catch(e => console.error('[native] ending the game after a fatal error failed:', e));
  }

  // errors core reported as gameplay, and modules it switched off
  const offs = [
    engine.events.on('engine:error', info => {
      const level = String(info.code ?? '').startsWith('asset-') ? 'resource' : 'game';
      tell(level, info, info.where);
      if (level === 'game' && (engine._runtime?.busy || engine._runtime?.failure)) {
        queueMicrotask(() => {
          if (engine._runtime?.failure && engine._looping && !dead) fatal(engine._runtime.failure, info.where || 'fixed step');
        });
      }
    }),
    engine.events.on('module:disabled', ({ name, message }) => tell('module', { message: `module ${name} was disabled: ${message}`, code: 'module-disabled' }, name)),
  ];

  const faults = {
    /** Once per frame cycle, before anything draws (host.poll): the pipelines the backend could not make since last time. */
    drain() {
      for (const err of shaderFaults()) tell(degradeMaterial(err) ? 'material' : err.renderObject ? 'render' : 'pass', err, 'shader');
    },
    /** a core step failed softly (host.reportSoft: the draw, beginFrame, stream.update ...); core then goes on and nothing is presented for a failed draw. @param {any} err @param {string} key */
    softFailed(err, key) {
      if (isDeviceLost(err)) return fatal(err, key);
      tell('render', err, key);
      if (++renderStreak >= FAIL_FRAMES) fatal(codedError('native-frame-failing', `the last ${FAIL_FRAMES} draws all threw; last: ${String(err?.message ?? err).split('\n')[0]}`), key);
    },
    /** a runtime switch of the render path or upscaler failed and the game went back (engine.js switchQuality): the player is told once, errors.log has it. @param {any} err */
    switchFailed(err) { tell('render', err, 'quality-switch'); },
    /** the switch and both fallbacks failed: nothing can draw, the game stops as at a failed start. @param {any} err */
    switchFatal(err) { fatal(err, 'quality-switch'); },
    /** a draw finished: the failing-in-a-row count starts over */
    renderOk() { renderStreak = 0; },
    /** a file the game asked for could not be loaded (the caller gets the error too). @param {any} err */
    resourceFailed(err) { tell('resource', err, 'assets'); },
    /** no sound device: the game runs without sound, told once. @param {any} err */
    audioUnavailable(err) { tell('audio', err, 'audio'); },
    /** DXGI would not say how much video memory is left: streaming uses a share of the dedicated memory, logged once. @param {any} err */
    vramUnreadable(err) { tell('vram', err, 'assets'); },
    /** a damaged simulation instance cannot continue safely: preserve last good save and run fatal teardown / host recovery. @param {any} err @param {string} [where] */
    simulationFatal(err, where = 'fixed step') { fatal(err, where); },
    /** an error escaped the engine tick (the clock's catch, nativeHost.js). @param {any} err */
    tickFailed(err) {
      if (isDeviceLost(err)) return fatal(err, 'frame');
      if (engine._runtime?.failure && (err === engine._runtime.failure || err?._reported)) {
        return fatal(engine._runtime.failure, engine._runtime.error?.where || 'fixed step');
      }
      tell('frame', err, 'frame');
      if (++tickStreak >= FAIL_FRAMES) fatal(codedError('native-frame-failing', `the last ${FAIL_FRAMES} frames all threw; last: ${String(err?.message ?? err).split('\n')[0]}`), 'frame');
    },
    tickOk() { tickStreak = 0; },
    describe: () => ({ log: file, logError, count: total, byLevel: { ...byLevel }, firstByLevel: { ...firstByLevel }, stopped: dead?.message.split('\n')[0] ?? null, standIns: [...standIns.values()].map(m => m.name), last: list.slice() }),
    dispose() { for (const h of offs) h.remove(); for (const s of standIns.values()) s.dispose(); standIns.clear(); },
  };
  return faults;
}
