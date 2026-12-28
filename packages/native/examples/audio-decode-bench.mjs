#!/usr/bin/env node
// How long decodeAudioData blocks the JS main thread for a long music file (measured with a setImmediate probe: a 1 ms timer reads 16 ms on Windows from timer resolution alone).
// Known transitional cost of native audio step 1, input for the streaming step: docs/plans/native/2026-12-09-native-audio-design.md.
//   node examples/audio-decode-bench.mjs [minutes=4] [runs=5]      needs ffmpeg on the PATH to make the test files (two detuned sine voices, stereo)
// Reports per format: wall time of the decode, and the longest event-loop stall seen between two setImmediate turns during it (= the longest frame a game would drop).
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { AudioContext } from 'node-web-audio-api';

const minutes = Number(process.argv[2] ?? 4), runs = Number(process.argv[3] ?? 5);
const dir = tempProject('decode-bench-');
const make = (name, args) => {
  const f = join(dir, name);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='0.3*sin(2*PI*330*t)+0.2*sin(2*PI*(440+30*sin(t))*t)|0.3*sin(2*PI*277*t)':d=${minutes * 60}:s=44100`, ...args, f]);
  if (r.status !== 0) { console.error(`ffmpeg failed: ${r.stderr || r.error}`); process.exit(2); }
  return f;
};
const files = { ogg: make('m.ogg', ['-c:a', 'libvorbis', '-q:a', '4']), mp3: make('m.mp3', ['-c:a', 'libmp3lame', '-q:a', '4']) };

const ctx = new AudioContext({ sinkId: { type: 'none' } });
try {
  for (const [fmt, f] of Object.entries(files)) {
    const bytes = readFileSync(f);
    const rows = [];
    for (let i = 0; i < runs; i++) {
      const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      let last = performance.now(), worst = 0;
      let probe;
      function spin() {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
        probe = setImmediate(spin);
      }
      probe = setImmediate(spin);
      const t0 = last;
      try {
        const buf = await ctx.decodeAudioData(data);
        const end = performance.now();
        rows.push({ wall: end - t0, worst: Math.max(worst, end - last), dur: buf.duration });
      } finally {
        clearImmediate(probe);
      }
    }
    const f1 = n => n.toFixed(0);
    console.log(`${fmt}: ${(statSync(f).size / 1048576).toFixed(1)} MB file, ${rows[0].dur.toFixed(0)} s audio; decode wall ms [${rows.map(r => f1(r.wall)).join(', ')}]; longest main-thread stall ms [${rows.map(r => f1(r.worst)).join(', ')}]`);
  }
} finally {
  await ctx.close();
}
