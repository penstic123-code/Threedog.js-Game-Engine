// shots.json parser of the project hub: a file an AI is editing must give a readable message, never a crash or a different picture.
import { headlessUrl } from '../lib/page-url.mjs';
import { pointUrl, parsePoints, pointQuery, pointFile } from '../hub/points.mjs';

export const name = 'hub-points: shots.json parses strictly, names the bad point and key, one default point when the file is missing';

export async function run({ check }) {
  check('missing file → one default point', parsePoints(null).points[0].name === 'default');
  check('invalid JSON → project error, no points', !!parsePoints('[{').error && parsePoints('[{').points.length === 0);
  check('not an array → project error', !!parsePoints('{}').error);
  const r = parsePoints(JSON.stringify([{ name: 'a', play: true }, { name: 'b', colour: 1 }, { name: 'c', view: 'v' }, { play: true }, { name: 'a' }]));
  check('valid point kept', r.points.map(p => p.name).join() === 'a');
  check('unknown key named', r.pointErrors.some(e => e.name === 'b' && /colour/.test(e.message)));
  check('the old view key is refused', r.pointErrors.some(e => e.name === 'c' && /view/.test(e.message)));
  check('missing name refused', r.pointErrors.some(e => e.index === 3));
  check('duplicate name refused', r.pointErrors.some(e => e.index === 4 && /a/.test(e.message)));
  const bad = [{ page: {} }, { pos: [1] }, { play: 'false' }];
  check('invalid point values are reported at parse time', parsePoints(JSON.stringify(bad.map((p, i) => ({ name: 'test' + i, ...p })))).pointErrors.length === bad.length);
  const address = pointUrl({ page: '/map?mode=2#tab', wait: 3 });
  for (const path of [address, headlessUrl(address)]) {
    const u = new URL(path, 'http://localhost');
    check('query comes before the fragment', u.hash === '#tab' && u.searchParams.get('mode') === '2' && u.searchParams.get('wait') === '3', path);
  }
  check('bad cam and size refused', parsePoints('[{"name":"x","cam":[1,2]},{"name":"y","size":"big"}]').pointErrors.length === 2);
  check('query', pointQuery({ name: 'n', cam: [0, 12, 30, 0, 0, 0], play: true }).get('cam') === '0,12,30,0,0,0' && pointQuery({ name: 'n' }).get('wait') === '1');
  check('query keys as shot', pointQuery({ name: 'n', play: true, at: 'x' }).has('play') && pointQuery({ name: 'n' }).get('cutscene') === 'skip' && pointQuery({ name: 'n' }).get('threedog-preset') === 'high');
  const col = parsePoints('[{"name":"Start A"},{"name":"start-a"},{"name":"start a"}]');
  check('names sharing one picture file refused, both named', col.points.length === 1 && col.pointErrors.length === 2 && /start-a/.test(col.pointErrors[0].message) && /Start A/.test(col.pointErrors[0].message));
  check('UTF-8 BOM is ignored', parsePoints('\uFEFF[{"name":"a"}]').points.length === 1);
  check('falsy values are kept (time 0, play false off)', pointQuery({ name: 'n', time: 0 }).get('time') === '0' && !pointQuery({ name: 'n', play: false }).has('play'));
  check('file stem', pointFile('村口 全景/1') === '村口-全景-1');
}
