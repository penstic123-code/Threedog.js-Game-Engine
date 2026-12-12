// URL parameters of the showcase page. `query` is the page's query with a time word (?time=golden) turned into the HH:MM the engine's own URL state
// reads; main.js hands it to engine.host.setParams before start.
//   cam    a view name (views.js)                        default lobby_sunpatch
//   time   afternoon | golden | blue | night, or HH:MM   default: the view's own time; `loop` runs the clock from LOOP.from to LOOP.to (views.js) and starts over
//   preset low | medium | high                                    the graphics preset (engine.settings.preset) once the page is up; headless shots use `shot --preset`
import { pageParams } from 'threedog';
import { TIMES, VIEWS, VIEW_NAMES, LOOP } from './views.js';

const q = pageParams();
const camAsked = q.get('cam'), badCam = camAsked && !VIEWS[camAsked] && !/^-?[\d.]+,/.test(camAsked) ? camAsked : null;   // a "x,y,z,tx,ty,tz" pose is the engine's own ?cam=
const cam = camAsked && VIEWS[camAsked] ? camAsked : 'lobby_sunpatch';
const timeAsked = q.get('time');
const loop = timeAsked === 'loop';
const named = timeAsked && TIMES[/** @type {keyof typeof TIMES} */ (timeAsked)];
const badTime = timeAsked && !loop && !named && !/^\d{1,2}:\d{2}$/.test(timeAsked) ? timeAsked : null;
const clock = loop ? LOOP.from : named ? named.clock : badTime ? TIMES[VIEWS[cam].time].clock : timeAsked ?? TIMES[VIEWS[cam].time].clock;
// the engine reads ?time= itself (scenario state), so the URL carries the clock, never the word
if (loop || named || badTime || !timeAsked) q.set('time', clock);
if (badCam) q.delete('cam');

/** the query with the words turned into what the engine's URL state reads: main.js hands it to engine.host.setParams before start */
export const query = q;
export const params = Object.freeze({
  cam, clock, loop, badCam, badTime,
  preset: ['low', 'medium', 'high'].includes(q.get('preset') ?? '') ? /** @type {'low' | 'medium' | 'high'} */ (q.get('preset')) : null,
  /** the name the clock came from, for describe() */
  timeName: loop ? 'loop' : named ? timeAsked : Object.keys(TIMES).find(k => TIMES[/** @type {keyof typeof TIMES} */ (k)].clock === clock) ?? 'custom',
});
export { VIEW_NAMES };
