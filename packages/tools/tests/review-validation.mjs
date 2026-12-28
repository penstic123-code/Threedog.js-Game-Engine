import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { inspectAudioFile } from '../assets-audio.mjs';
import { missingAssetFiles } from '../content-check/load.mjs';
import { evaluate } from '../expect/evaluate.mjs';
import { categoryCards } from '../how-browse.mjs';
import { scanGame } from '../rules/R51-module-keys.mjs';

export const name = 'review validation: malformed media, asset winners, expectations, categories and world-only input';
export async function run({ check }) {
  const dir = mkdtempSync(join(tmpdir(), 'threedog-validation-'));
  try {
    const audio = (file, data) => {
      const path = join(dir, file);
      writeFileSync(path, data);
      return inspectAudioFile(path).errors.length;
    };
    const wav = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex');
    check('WAV requires actual sample data', !audio('ok.wav', wav) && audio('short.wav', wav.subarray(0,44)) > 0);
    check('FLAC needs STREAMINFO', audio('short.flac', 'fLaC') > 0);
    const packs = [{ models: { m: 'old.glb' } }, { base: '/models/', models: { m: { url: 'https://example.invalid/a.glb', lods: ['far.glb','https://example.invalid/b.glb'] } } }];
    const missing = missingAssetFiles(dir,{ packs });
    check('only local levels of the winning model are missing', missing.length === 1 && missing[0].includes('models/far.glb'));
    const status = (v, rule) => evaluate([{ value:'v', ...rule }], { values:{ v } })[0].status;
    check('non-finite values cannot pass a range or equal null', [NaN,Infinity,-Infinity].every(v => status(v,{ min:0 }) === 'fails' && status(v,{ is:null }) === 'fails') && status(null,{ is:null }) === 'holds' && status(0,{ max:0 }) === 'holds');
    let absent = false;
    try { absent = ['constructor','__proto__'].every(k => categoryCards(dir,k) === null); } catch {}
    check('inherited names are unknown categories', absent);
    const f = join(dir,'world.js');
    writeFileSync(f, "e.world.add({parts:{interact:{action:'open'}}}); e.world.define('q',{parts:{interact:{action:'use'}}});");
    check('world records are scanned without an engine import', scanGame([f],{}, path => ts.createSourceFile(path,readFileSync(path,'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.JS)).needs.map(n=>n.action).join() === 'open,use');
  } finally { rmSync(dir, { recursive:true, force:true }); }
}
