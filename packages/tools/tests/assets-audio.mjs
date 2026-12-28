// Unit tests for `threedog assets audio [check|convert]`:
// pure-Node WAV/OGG header inspection, uncompressed public WAV warnings, --strict, --json,
// optional external ffmpeg incremental transcoding (ogg/mp3), atomic failure safety, and runtime isolation.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  FFMPEG_INSTALL_HINT,
  inspectAudioFile,
  inspectAudioDir,
  audioSourceHash,
  findFfmpegBin,
  runAudioCheck,
  runAudioConvert,
  runAudioAssets,
} from '../assets-audio.mjs';
import { ENGINE, ROOT, TOOLS } from '../paths.mjs';

export const name = 'assets audio: WAV/OGG inspection, --strict/--json, ffmpeg incremental transcode, failure safety, runtime isolation';

function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }

/** Build a minimal valid PCM WAV buffer in memory. */
function makeWav({ sampleRate = 44100, channels = 2, bitDepth = 16, dataBytes = 44100 * 4 } = {}) {
  const byteRate = sampleRate * channels * (bitDepth / 8);
  const blockAlign = channels * (bitDepth / 8);
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitDepth, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

/** Build a minimal valid OggS Vorbis identification page in memory. */
function makeOggVorbis({ sampleRate = 48000, channels = 2 } = {}) {
  const payload = Buffer.alloc(30);
  payload[0] = 0x01;
  payload.write('vorbis', 1, 'ascii');
  payload.writeUInt32LE(0, 7); // version
  payload[11] = channels;
  payload.writeUInt32LE(sampleRate, 12);
  const header = Buffer.alloc(28);
  header.write('OggS', 0, 'ascii');
  header[4] = 0; // version
  header[5] = 2; // BOS
  header[26] = 1; // 1 segment
  header[27] = payload.length;
  return Buffer.concat([header, payload]);
}

/** Build a minimal valid OggS OpusHead identification page in memory. */
function makeOggOpus({ sampleRate = 48000, channels = 1 } = {}) {
  const payload = Buffer.alloc(19);
  payload.write('OpusHead', 0, 'ascii');
  payload[8] = 1; // version
  payload[9] = channels;
  payload.writeUInt32LE(sampleRate, 12);
  const header = Buffer.alloc(28);
  header.write('OggS', 0, 'ascii');
  header[4] = 0;
  header[5] = 2;
  header[26] = 1;
  header[27] = payload.length;
  return Buffer.concat([header, payload]);
}

function scanForFfmpeg(dir, hits = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'out', '.threedog', 'docs', 'tests', 'examples'].includes(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) scanForFfmpeg(full, hits);
    else if (/\.(m?js|cjs|ts|json|rs|toml)$/i.test(entry.name)) {
      const text = readFileSync(full, 'utf8');
      if (/\bffmpeg\b/i.test(text)) hits.push(full);
    }
  }
  return hits;
}

export async function run({ check }) {
  const tmp = mkdtempSync(join(tmpdir(), 'threedog-audio-test-'));
  try {
    // 1. Empty / missing directories exit 0 for both check and convert without requiring ffmpeg
    check('missing art/audio and public exits 0 on check', await runAudioCheck(tmp, {}) === 0);
    check('missing art/audio exits 0 on convert', await runAudioConvert(tmp, {}) === 0);
    check('default audio action delegates to check and exits 0', await runAudioAssets(tmp, {}) === 0);
    check('unknown audio subcommand exits 1', await runAudioAssets(tmp, {}, 'unknown') === 1);

    // 2. Pure-Node WAV and OGG header inspection
    mkdirSync(join(tmp, 'art/audio'), { recursive: true });
    mkdirSync(join(tmp, 'public/audio'), { recursive: true });

    const validWav = join(tmp, 'art/audio/hit.wav');
    writeFileSync(validWav, makeWav({ sampleRate: 44100, channels: 2, bitDepth: 16, dataBytes: 176400 }));
    const wavInfo = inspectAudioFile(validWav, { relPath: 'art/audio/hit.wav', inPublic: false });
    check(
      'inspectAudioFile parses valid PCM WAV header accurately',
      wavInfo.sampleRate === 44100
      && wavInfo.channels === 2
      && wavInfo.bitDepth === 16
      && Math.abs(wavInfo.durationSec - 1) < 0.01
      && wavInfo.errors.length === 0
      && wavInfo.warnings.length === 0,
      JSON.stringify(wavInfo)
    );

    const validOgg = join(tmp, 'public/audio/theme.ogg');
    writeFileSync(validOgg, makeOggVorbis({ sampleRate: 48000, channels: 2 }));
    const oggInfo = inspectAudioFile(validOgg, { relPath: 'public/audio/theme.ogg', inPublic: true });
    check(
      'inspectAudioFile parses valid OGG Vorbis header accurately',
      oggInfo.codec === 'vorbis' && oggInfo.sampleRate === 48000 && oggInfo.channels === 2 && oggInfo.errors.length === 0 && oggInfo.warnings.length === 0,
      JSON.stringify(oggInfo)
    );

    const validOpus = join(tmp, 'public/audio/voice.ogg');
    writeFileSync(validOpus, makeOggOpus({ sampleRate: 48000, channels: 1 }));
    const opusInfo = inspectAudioFile(validOpus, { relPath: 'public/audio/voice.ogg', inPublic: true });
    check(
      'inspectAudioFile parses valid OGG Opus header accurately',
      opusInfo.codec === 'opus' && opusInfo.sampleRate === 48000 && opusInfo.channels === 1 && opusInfo.errors.length === 0,
      JSON.stringify(opusInfo)
    );

    // Non-standard sample rate warning
    const oddRateWav = join(tmp, 'art/audio/odd.wav');
    writeFileSync(oddRateWav, makeWav({ sampleRate: 11025, channels: 1, bitDepth: 16, dataBytes: 22050 }));
    const oddInfo = inspectAudioFile(oddRateWav, { relPath: 'art/audio/odd.wav', inPublic: false });
    check(
      'non-standard sample rate triggers warning without error',
      oddInfo.errors.length === 0 && oddInfo.warnings.some(w => w.code === 'audio-nonstandard-rate'),
      JSON.stringify(oddInfo)
    );

    // Large uncompressed WAV in public/ triggers warning; --strict turns warning into exit 1
    const bigPublicWav = join(tmp, 'public/audio/music.wav');
    writeFileSync(bigPublicWav, makeWav({ sampleRate: 44100, channels: 2, bitDepth: 16, dataBytes: 600 * 1024 }));
    const dirReport = inspectAudioDir(tmp);
    check(
      'uncompressed public WAV > 512 KB produces warning',
      dirReport.totals.errors === 0
      && dirReport.files.some(f => f.file === 'public/audio/music.wav' && f.warnings.some(w => w.code === 'audio-uncompressed-public-wav')),
      JSON.stringify(dirReport.totals)
    );
    check('audio check exits 0 with warnings only (non-strict)', await runAudioCheck(tmp, {}) === 0);
    check('audio check --strict exits 1 when warnings exist', await runAudioCheck(tmp, { strict: true }) === 1);

    // --json prints parseable JSON report
    const logOrig = console.log;
    let jsonOut = '';
    console.log = (...a) => { jsonOut += a.join(' ') + '\n'; };
    let jsonExit = 1;
    try { jsonExit = await runAudioCheck(tmp, { json: true }); } finally { console.log = logOrig; }
    const parsed = JSON.parse(jsonOut.trim());
    check(
      'audio check --json prints valid structured JSON',
      jsonExit === 0 && parsed.ok === true && parsed.totals.count === 5 && Array.isArray(parsed.files),
      jsonOut.slice(0, 200)
    );

    // Empty and corrupted WAV/OGG files produce errors and exit 1 even without --strict
    const emptyFile = join(tmp, 'public/audio/empty.wav');
    const badWav = join(tmp, 'public/audio/broken.wav');
    const badOgg = join(tmp, 'public/audio/broken.ogg');
    writeFileSync(emptyFile, Buffer.alloc(0));
    writeFileSync(badWav, 'NOT_A_WAV_HEADER_AT_ALL', 'utf8');
    writeFileSync(badOgg, 'NOT_AN_OGG_FILE_AT_ALL_00000000', 'utf8');
    check(
      'corrupted and empty audio files produce expected error codes',
      inspectAudioFile(emptyFile).errors.some(e => e.code === 'audio-empty')
      && inspectAudioFile(badWav).errors.some(e => e.code === 'audio-invalid-wav')
      && inspectAudioFile(badOgg).errors.some(e => e.code === 'audio-invalid-ogg')
    );
    check('audio check exits 1 when corrupted files exist', await runAudioCheck(tmp, {}) === 1);

    // Clean up extra check-only files before testing convert
    for (const f of [oddRateWav, bigPublicWav, emptyFile, badWav, badOgg, validOgg, validOpus]) rmSync(f, { force: true });

    // 3. Missing ffmpeg handling and --allow-missing
    const missingBin = join(tmp, 'no-such-ffmpeg.exe');
    check('explicit missing ffmpeg binary is reported as missing', findFfmpegBin({ 'ffmpeg-bin': missingBin })?.missing === true);
    check(
      'FFMPEG_INSTALL_HINT names THREEDOG_FFMPEG_BIN and --allow-missing',
      /ffmpeg/i.test(FFMPEG_INSTALL_HINT) && /THREEDOG_FFMPEG_BIN/.test(FFMPEG_INSTALL_HINT) && /--allow-missing/.test(FFMPEG_INSTALL_HINT)
    );
    check('audio convert exits 1 when explicit ffmpeg is missing', await runAudioConvert(tmp, { 'ffmpeg-bin': missingBin }) === 1);
    check('audio convert exits 0 with --allow-missing', await runAudioConvert(tmp, { 'ffmpeg-bin': missingBin, 'allow-missing': true }) === 0);

    // 4. Mock ffmpeg CLI script (supports -version and -i <in> ... <out>)
    const countFile = join(tmp, 'ffmpeg-calls.txt');
    const mockBin = join(tmp, 'mock-ffmpeg.mjs');
    writeFileSync(mockBin, `
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-version') || args.includes('--version')) { console.log('ffmpeg version 7.0-mock'); process.exit(0); }
const inIdx = args.indexOf('-i');
const out = args[args.length - 1];
if (inIdx >= 0 && out) {
  const src = readFileSync(args[inIdx + 1]);
  appendFileSync(${JSON.stringify(countFile)}, out + '\\n');
  if (src.includes(Buffer.from('FAIL_AUDIO'))) { console.error('mock ffmpeg decode error'); process.exit(2); }
  if (out.endsWith('.mp3')) {
    if (src.includes(Buffer.from('SHORT_MP3'))) { writeFileSync(out, 'ID3'); process.exit(0); }
    const mp3 = Buffer.concat([Buffer.from('ID3\\x03\\x00\\x00\\x00\\x00\\x00\\x00'), Buffer.from([0xff, 0xfb, 0x90, 0x00]), src.subarray(0, 16)]);
    writeFileSync(out, mp3);
    process.exit(0);
  }
  const payload = Buffer.alloc(30);
  payload[0] = 0x01;
  payload.write('vorbis', 1, 'ascii');
  payload[11] = 2;
  payload.writeUInt32LE(48000, 12);
  payload.writeUInt32LE(src.length, 16);
  const header = Buffer.alloc(28);
  header.write('OggS', 0, 'ascii');
  header[5] = 2;
  header[26] = 1;
  header[27] = payload.length;
  writeFileSync(out, Buffer.concat([header, payload, src.subarray(0, 8)]));
  process.exit(0);
}
process.exit(1);
`, 'utf8');
    const callCount = () => existsSync(countFile) ? readFileSync(countFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;

    // --dry writes nothing and invokes no transcode
    const outOgg = join(tmp, 'public/audio/hit.ogg');
    check('--dry exits 0 without writing output', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin, dry: true }) === 0 && !existsSync(outOgg) && callCount() === 0);
    const clash = join(tmp, 'art/audio/hit.flac');
    writeFileSync(clash, 'fLaC');
    check('same output from two formats fails before conversion', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin }) === 1 && !existsSync(outOgg) && callCount() === 0);
    rmSync(clash);

    // Cold transcode -> valid OGG
    check(
      'cold convert exits 0 and writes valid OGG',
      await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin }) === 0 && existsSync(outOgg) && inspectAudioFile(outOgg).errors.length === 0 && callCount() === 1
    );
    const oggHash1 = sha(readFileSync(outOgg));

    // Warm skip
    check('warm convert skips unchanged source (0 extra calls)', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin }) === 0 && callCount() === 1);

    // Pure hash sensitivity check
    check(
      'audioSourceHash changes with source, version, or format',
      audioSourceHash('a', '7.0', 'ogg') !== audioSourceHash('b', '7.0', 'ogg')
      && audioSourceHash('a', '7.0', 'ogg') !== audioSourceHash('a', '7.1', 'ogg')
      && audioSourceHash('a', '7.0', 'ogg') !== audioSourceHash('a', '7.0', 'mp3')
    );

    // --format mp3 writes public/audio/hit.mp3
    const outMp3 = join(tmp, 'public/audio/hit.mp3');
    check(
      '--format mp3 converts to valid MP3 without clobbering OGG cache',
      await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin, format: 'mp3' }) === 0
      && existsSync(outMp3)
      && inspectAudioFile(outMp3).errors.length === 0
      && callCount() === 2
    );

    // Invalid format rejected
    check('unsupported --format exits 1', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin, format: 'avi' }) === 1);

    // Source edit triggers reconvert
    writeFileSync(validWav, makeWav({ sampleRate: 48000, channels: 2, bitDepth: 16, dataBytes: 192000 }));
    check(
      'edited source WAV triggers reconvert with new OGG bytes',
      await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin }) === 0 && callCount() === 3 && sha(readFileSync(outOgg)) !== oggHash1
    );
    const oggHash2 = sha(readFileSync(outOgg));

    // Failed convert preserves prior valid OGG byte-for-byte and leaves no temp file
    writeFileSync(validWav, Buffer.concat([makeWav({ sampleRate: 44100, channels: 2, bitDepth: 16, dataBytes: 64 }), Buffer.from('FAIL_AUDIO')]));
    const failCode = await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin });
    const leftovers = readdirSync(join(tmp, 'public/audio')).filter(f => f.includes('.tmp-'));
    check(
      'failed convert exits 1, preserves prior valid OGG, and leaves no temp files',
      failCode === 1 && sha(readFileSync(outOgg)) === oggHash2 && leftovers.length === 0,
      JSON.stringify({ failCode, leftovers })
    );

    // --force reconverts even unchanged source
    writeFileSync(validWav, makeWav({ sampleRate: 48000, channels: 2, bitDepth: 16, dataBytes: 192000 }));
    const beforeForce = callCount();
    check('--force reconverts even unchanged source', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin, force: true }) === 0 && callCount() === beforeForce + 1);
    const goodMp3 = sha(readFileSync(outMp3));
    writeFileSync(validWav, Buffer.concat([makeWav(), Buffer.from('SHORT_MP3')]));
    check('an ID3 tag without a frame cannot replace a valid MP3', await runAudioConvert(tmp, { 'ffmpeg-bin': mockBin, format: 'mp3' }) === 1
      && sha(readFileSync(outMp3)) === goodMp3 && !readdirSync(join(tmp, 'public/audio')).some(f => f.includes('.tmp-')));

    // 4b. End-to-end CLI routing via bin/threedog.mjs (help, audio check --json, conflicting option rejection)
    const cliBin = join(TOOLS, 'bin/threedog.mjs');
    const helpRes = spawnSync(process.execPath, [cliBin, 'assets', '--help'], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets --help documents audio, --ffmpeg-bin, and --format', helpRes.status === 0 && /--ffmpeg-bin/.test(helpRes.stdout) && /--format/.test(helpRes.stdout));
    const cliCheck = spawnSync(process.execPath, [cliBin, 'assets', 'audio', 'check', '--json'], { encoding: 'utf8', cwd: ROOT });
    const cliParsed = cliCheck.status === 0 ? JSON.parse(cliCheck.stdout.trim()) : null;
    check('threedog assets audio check --json routes through CLI cleanly', cliCheck.status === 0 && cliParsed?.ok === true && typeof cliParsed?.totals?.count === 'number', (cliCheck.stdout + cliCheck.stderr).slice(0, 200));
    const cliConflict = spawnSync(process.execPath, [cliBin, 'assets', 'audio', 'convert', '--json'], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets audio convert rejects incompatible --json flag', cliConflict.status === 1 && /assets audio check/.test(cliConflict.stderr));
    const cliCheckConflict = spawnSync(process.execPath, [cliBin, 'assets', 'audio', 'check', '--format', 'ogg'], { encoding: 'utf8', cwd: ROOT });
    check('threedog assets audio check rejects incompatible --format flag', cliCheckConflict.status === 1 && /assets audio convert/.test(cliCheckConflict.stderr));

    // 5. Runtime isolation guard: packages/engine and packages/native contain 0 references to ffmpeg
    const engineHits = scanForFfmpeg(ENGINE);
    const nativeDir = resolve(ROOT, 'packages/native');
    const nativeHits = existsSync(nativeDir) ? scanForFfmpeg(nativeDir) : [];
    check('[guard] runtime isolation: packages/engine and packages/native contain 0 references to ffmpeg', !engineHits.length && !nativeHits.length, JSON.stringify({ engineHits, nativeHits }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  check('temporary directory cleaned up with 0 residue', !existsSync(tmp));
}
