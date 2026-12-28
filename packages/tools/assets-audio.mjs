// Offline audio asset quality check (pure Node, zero external deps) and optional dev-only ffmpeg batch transcode:
//   threedog assets audio [check|convert] [-w game] [--dry] [--force] [--allow-missing] [--ffmpeg-bin <path>] [--format ogg|mp3] [--json] [--strict]
//
// Runtime isolation boundary: ffmpeg is an optional dev-only external subprocess; it is NEVER bundled,
// linked, imported, or invoked at runtime by packages/engine, packages/native, or any game dist/.
import {
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  unlinkSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from 'node:fs';
import { resolve, extname, join, relative, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { findExecutable } from './lib/proc.mjs';
import { publishTemp, writeAtomic } from './lib/atomic.mjs';

const AUDIO_EXTS = new Set(['.wav', '.ogg', '.mp3', '.flac', '.m4a']);
const CONVERT_SOURCE_EXTS = new Set(['.wav', '.flac']);
const STANDARD_SAMPLE_RATES = new Set([22050, 24000, 32000, 44100, 48000, 96000]);
const PUBLIC_WAV_WARN_BYTES = 512 * 1024;
const HEADER_PROBE_BYTES = 65536;
const SKIP_DIRS = new Set(['node_modules', '.threedog', 'dist']);

export const FFMPEG_INSTALL_HINT = [
  'ffmpeg CLI is not installed (optional dev-only external subprocess; never bundled in engine/native/dist).',
  'Install options:',
  '  - Windows:        winget install Gyan.FFmpeg',
  '  - macOS / Linux:  brew install ffmpeg  |  sudo apt install ffmpeg',
  '  - Custom binary:  set THREEDOG_FFMPEG_BIN=<path> or pass --ffmpeg-bin <path>',
  'Pass --allow-missing to skip audio transcoding without failing when ffmpeg is not available.',
].join('\n');

function readHeadBytes(filePath, maxBytes = HEADER_PROBE_BYTES, offset = 0) {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, offset);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function parseWav(buf, totalSize, info, filePath) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    info.errors.push({ code: 'audio-invalid-wav', message: 'invalid WAV header (expected RIFF/WAVE)' });
    return;
  }
  let offset = 12;
  let fmtFound = false;
  let byteRate = 0;
  let dataSize = null;
  const end = buf.readUInt32LE(4) + 8;
  if (end > totalSize) {
    info.errors.push({ code: 'audio-invalid-wav', message: 'truncated WAV container' });
    return;
  }
  while (offset + 8 <= end) {
    // Seek past long metadata chunks without buffering the recording.
    const header = offset + 24 <= buf.length ? buf.subarray(offset) : readHeadBytes(filePath, 24, offset);
    const chunkId = header.toString('ascii', 0, 4);
    const chunkSize = header.readUInt32LE(4);
    if (offset + 8 + chunkSize > end) {
      info.errors.push({ code: 'audio-invalid-wav', message: 'truncated WAV chunk' });
      return;
    }
    const payloadPos = 8;
    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || header.length < 24) {
        info.errors.push({ code: 'audio-invalid-wav', message: 'truncated WAV fmt chunk' });
        return;
      }
      const formatTag = header.readUInt16LE(payloadPos);
      info.codec = formatTag === 1 ? 'pcm' : formatTag === 3 ? 'ieee-float' : formatTag === 0xfffe ? 'extensible' : `wav-0x${formatTag.toString(16)}`;
      info.channels = header.readUInt16LE(payloadPos + 2);
      info.sampleRate = header.readUInt32LE(payloadPos + 4);
      byteRate = header.readUInt32LE(payloadPos + 8);
      info.bitDepth = header.readUInt16LE(payloadPos + 14);
      fmtFound = true;
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      if (fmtFound) break;
    }
    const step = 8 + chunkSize + (chunkSize & 1);
    if (fmtFound && dataSize !== null) break;
    offset += step;
  }
  if (!fmtFound || !info.channels || !info.sampleRate) {
    info.errors.push({ code: 'audio-invalid-wav', message: 'missing or malformed WAV fmt chunk' });
    return;
  }
  if (!dataSize) info.errors.push({ code: 'audio-invalid-wav', message: 'missing or empty WAV data chunk' });
  else if (byteRate > 0) info.durationSec = Number((dataSize / byteRate).toFixed(3));
}

function parseOgg(buf, info) {
  if (buf.length < 28 || buf.toString('ascii', 0, 4) !== 'OggS') {
    info.errors.push({ code: 'audio-invalid-ogg', message: 'invalid OGG header (expected OggS capture pattern)' });
    return;
  }
  const segCount = buf[26];
  const payloadPos = 27 + segCount;
  if (payloadPos + 16 > buf.length) {
    info.errors.push({ code: 'audio-invalid-ogg', message: 'truncated OGG identification page' });
    return;
  }
  if (buf[payloadPos] === 0x01 && buf.toString('ascii', payloadPos + 1, payloadPos + 7) === 'vorbis') {
    info.codec = 'vorbis';
    info.channels = buf[payloadPos + 11];
    info.sampleRate = buf.readUInt32LE(payloadPos + 12);
  } else if (buf.toString('ascii', payloadPos, payloadPos + 8) === 'OpusHead') {
    info.codec = 'opus';
    info.channels = buf[payloadPos + 9];
    info.sampleRate = buf.readUInt32LE(payloadPos + 12) || 48000;
  } else {
    info.errors.push({ code: 'audio-invalid-ogg', message: 'unrecognized OGG stream header (expected Vorbis or Opus)' });
    return;
  }
  if (!info.channels || !info.sampleRate) {
    info.errors.push({ code: 'audio-invalid-ogg', message: 'invalid OGG channel count or sample rate' });
  }
}

function parseFlac(buf, info) {
  if (buf.length < 4 || buf.toString('ascii', 0, 4) !== 'fLaC') {
    info.errors.push({ code: 'audio-invalid-flac', message: 'invalid FLAC header (expected fLaC magic)' });
    return;
  }
  // The first block must be a complete 34-byte STREAMINFO.
  if (buf.length < 42 || (buf[4] & 0x7f) !== 0 || buf.readUIntBE(5, 3) !== 34) {
    info.errors.push({ code: 'audio-invalid-flac', message: 'missing or truncated FLAC STREAMINFO' });
    return;
  }
  info.codec = 'flac';
  info.sampleRate = buf.readUIntBE(18, 3) >> 4;
  info.channels = ((buf[20] >> 1) & 7) + 1;
  info.bitDepth = (((buf[20] & 1) << 4) | (buf[21] >> 4)) + 1;
  if (!info.sampleRate || info.bitDepth < 4) info.errors.push({ code: 'audio-invalid-flac', message: 'invalid FLAC sample rate or bit depth' });
}

function parseMp3(buf, info, filePath) {
  const bad = () => info.errors.push({ code: 'audio-invalid-mp3', message: 'missing or invalid MPEG Layer III frame header' });
  // ID3v2 is metadata. Skip its syncsafe size, including a possible v2.4 footer, and inspect the first frame even after large cover art.
  if (buf.toString('ascii', 0, 3) === 'ID3') {
    const size = buf.subarray(6, 10);
    if (buf.length < 10 || buf[3] < 2 || buf[3] > 4 || size.some(x => x >= 128)) return bad();
    const start = 10 + size.reduce((n, x) => n * 128 + x, 0) + (buf[3] === 4 && (buf[5] & 16) ? 10 : 0);
    if (start + 4 > info.size) return bad();
    buf = start + 4 <= buf.length ? buf.subarray(start) : readHeadBytes(filePath, 4, start);
  }
  if (buf.length < 4 || buf[0] !== 0xff || (buf[1] & 0xe6) !== 0xe2 || (buf[1] & 0x18) === 8
    || (buf[2] & 0xf0) === 0xf0 || (buf[2] & 0x0c) === 0x0c) return bad();
  info.codec = 'mp3';
}

function parseM4a(buf, info) {
  if (buf.length < 8 || buf.toString('ascii', 4, 8) !== 'ftyp') {
    info.errors.push({ code: 'audio-invalid-m4a', message: 'invalid M4A header (expected ISO BMFF ftyp box)' });
    return;
  }
  info.codec = 'm4a';
}

/** Inspect a single audio file with pure Node header parsing (WAV, OGG, FLAC, MP3, M4A). */
export function inspectAudioFile(filePath, opts = {}) {
  const ext = extname(filePath).toLowerCase();
  const relPath = opts.relPath || filePath;
  const inPublic = Boolean(opts.inPublic);
  const info = {
    file: relPath,
    ext,
    size: 0,
    codec: 'unknown',
    sampleRate: null,
    channels: null,
    bitDepth: null,
    durationSec: null,
    errors: [],
    warnings: [],
  };

  if (!existsSync(filePath)) {
    info.errors.push({ code: 'audio-missing', message: 'audio file does not exist' });
    return info;
  }
  info.size = statSync(filePath).size;
  if (info.size === 0) {
    info.errors.push({ code: 'audio-empty', message: 'empty audio file (0 bytes)' });
    return info;
  }

  const head = readHeadBytes(filePath);
  if (ext === '.wav') parseWav(head, info.size, info, filePath);
  else if (ext === '.ogg') parseOgg(head, info);
  else if (ext === '.flac') parseFlac(head, info);
  else if (ext === '.mp3') parseMp3(head, info, filePath);
  else if (ext === '.m4a') parseM4a(head, info);

  if (info.errors.length === 0) {
    if (ext === '.wav' && inPublic && info.size > PUBLIC_WAV_WARN_BYTES) {
      info.warnings.push({
        code: 'audio-uncompressed-public-wav',
        message: `uncompressed WAV (${Math.round(info.size / 1024)} KB > 512 KB) in public/ — keep sources in art/audio/ and run \`threedog assets audio convert\``,
      });
    }
    if (info.sampleRate && !STANDARD_SAMPLE_RATES.has(info.sampleRate)) {
      info.warnings.push({
        code: 'audio-nonstandard-rate',
        message: `non-standard sample rate ${info.sampleRate} Hz (prefer 44100 or 48000 Hz)`,
      });
    }
  }
  return info;
}

function walkAudioFiles(rootDir, exts, out = []) {
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) walkAudioFiles(full, exts, out);
    else if (exts.has(extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** Scan <dir>/art/audio/ and <dir>/public/ for audio files and return a structured quality report. */
export function inspectAudioDir(dir) {
  const root = resolve(dir);
  const targets = [
    ...walkAudioFiles(join(root, 'art/audio'), AUDIO_EXTS).map(p => ({ full: p, inPublic: false })),
    ...walkAudioFiles(join(root, 'public'), AUDIO_EXTS).map(p => ({ full: p, inPublic: true })),
  ].sort((a, b) => relative(root, a.full).localeCompare(relative(root, b.full)));

  const files = targets.map(({ full, inPublic }) => inspectAudioFile(full, {
    relPath: relative(root, full).split('\\').join('/'),
    inPublic,
  }));
  const totals = {
    count: files.length,
    errors: files.reduce((s, f) => s + f.errors.length, 0),
    warnings: files.reduce((s, f) => s + f.warnings.length, 0),
    bytes: files.reduce((s, f) => s + f.size, 0),
  };
  return { dir: root, files, totals };
}

/** Deterministic SHA-256 cache key combining audio source bytes, ffmpeg version, and target format. */
export function audioSourceHash(sourceBytes, toolVersion = 'unknown', format = 'ogg') {
  return createHash('sha256')
    .update(String(format).toLowerCase())
    .update('\0')
    .update(String(toolVersion))
    .update('\0')
    .update(sourceBytes)
    .digest('hex');
}

/** Locate an optional ffmpeg binary via --ffmpeg-bin, THREEDOG_FFMPEG_BIN, or PATH. */
export function findFfmpegBin(opt = {}, env = process.env) {
  const configured = opt['ffmpeg-bin'] || env.THREEDOG_FFMPEG_BIN;
  return findExecutable('ffmpeg', '-version', configured);
}

/** Run pure-Node audio asset quality inspection on <dir>/art/audio/ and <dir>/public/. */
export async function runAudioCheck(dir, opt = {}) {
  const report = inspectAudioDir(dir);
  const strict = Boolean(opt.strict);
  const ok = report.totals.errors === 0 && (!strict || report.totals.warnings === 0);

  if (opt.json) {
    console.log(JSON.stringify({ ok, ...report }));
    return ok ? 0 : 1;
  }
  if (!report.files.length) {
    console.log(`✓ No audio files in art/audio/ or public/ under ${dir}: nothing to check.`);
    return 0;
  }
  for (const f of report.files) {
    const meta = [
      `${(f.size / 1024).toFixed(1)} KB`,
      f.codec !== 'unknown' ? f.codec : null,
      f.sampleRate ? `${f.sampleRate} Hz` : null,
      f.channels ? `${f.channels}ch` : null,
      f.bitDepth ? `${f.bitDepth}-bit` : null,
      f.durationSec != null ? `${f.durationSec}s` : null,
    ].filter(Boolean).join(', ');
    const mark = f.errors.length ? '✗' : f.warnings.length ? '!' : '✓';
    console.log(`${mark} ${f.file} (${meta})`);
    for (const e of f.errors) console.error(`    ✗ [${e.code}] ${e.message}`);
    for (const w of f.warnings) console.warn(`    ! [${w.code}] ${w.message}`);
  }
  console.log(`\nAudio check: ${report.totals.count} file(s), ${report.totals.errors} error(s), ${report.totals.warnings} warning(s)`);
  return ok ? 0 : 1;
}

function buildFfmpegInvocation(bin, srcFile, tmpOut, format) {
  const scriptMode = /\.(mjs|cjs|js)$/i.test(bin);
  const codecArgs = format === 'mp3'
    ? ['-c:a', 'libmp3lame', '-q:a', '4']
    : ['-c:a', 'libvorbis', '-q:a', '5'];
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', srcFile, ...codecArgs, tmpOut];
  return scriptMode ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}

/** Incrementally transcode <dir>/art/audio/*.{wav,flac} to <dir>/public/audio/*.{ogg|mp3} via optional ffmpeg. */
export async function runAudioConvert(dir, opt = {}) {
  const format = String(opt.format || 'ogg').toLowerCase();
  if (format !== 'ogg' && format !== 'mp3') {
    console.error(`✗ Unsupported --format "${opt.format}": expected "ogg" or "mp3"`);
    return 1;
  }
  const srcRoot = resolve(dir, 'art/audio');
  const outRoot = resolve(dir, 'public/audio');
  const metaDir = resolve(dir, '.threedog');
  const cacheFile = resolve(metaDir, 'audio-cache.json');
  const dryRun = Boolean(opt.dry);
  const forceAll = Boolean(opt.force);
  const allowMissing = Boolean(opt['allow-missing']);

  const sources = walkAudioFiles(srcRoot, CONVERT_SOURCE_EXTS).sort();
  if (!sources.length) {
    console.log(`✓ No .wav/.flac files in ${srcRoot}: nothing to convert.`);
    return 0;
  }

  // One cache entry per destination. Two formats of the same source stem cannot both publish that file.
  const targets = new Map();
  for (const srcPath of sources) {
    const relSrc = relative(srcRoot, srcPath).replace(/\\/g, '/');
    const relOut = `public/audio/${relSrc.slice(0, -extname(relSrc).length)}.${format}`, key = relOut.toLowerCase();
    if (targets.has(key)) {
      console.error(`✗ ${relSrc} and ${targets.get(key).relSrc} both produce ${relOut}. Rename one first.`);
      return 1;
    }
    targets.set(key, { srcPath, relSrc, relOut });
  }
  const tool = findFfmpegBin(opt);
  if (!tool || tool.missing) {
    if (tool?.missing) console.error(`✗ Configured ffmpeg binary could not be executed: ${tool.explicit}`);
    console.error((allowMissing ? '! ' : '✗ ') + FFMPEG_INSTALL_HINT);
    return allowMissing ? 0 : 1;
  }

  let cache = {};
  try { cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { cache = {}; }
  if (!dryRun) {
    mkdirSync(outRoot, { recursive: true });
    mkdirSync(metaDir, { recursive: true });
  }

  let converted = 0;
  let skipped = 0;
  let failed = 0;
  console.log(`${dryRun ? 'Dry run (nothing written): ' : ''}${sources.length} audio source(s) -> .${format} using ${tool.bin} (${tool.version})`);

  for (const [cacheKey, { srcPath, relSrc, relOut }] of targets) {
    const outPath = resolve(dir, relOut);
    const bytes = readFileSync(srcPath);
    const digest = audioSourceHash(bytes, tool.version, format);

    const outValid = existsSync(outPath) && inspectAudioFile(outPath).errors.length === 0;
    if (!forceAll && cache[cacheKey] === digest && outValid) {
      console.log(`  unchanged  art/audio/${relSrc} -> ${relOut}`);
      skipped++;
      continue;
    }
    if (dryRun) {
      console.log(`  would convert  art/audio/${relSrc} -> ${relOut}`);
      converted++;
      continue;
    }

    mkdirSync(dirname(outPath), { recursive: true });
    const tmpPath = join(dirname(outPath), `.${basename(outPath)}.tmp-${randomUUID()}.${format}`);
    const { cmd, args } = buildFfmpegInvocation(tool.bin, srcPath, tmpPath, format);
    const startMs = Date.now();
    const res = spawnSync(cmd, args, { encoding: 'utf8', shell: false, timeout: 120000 });
    const ok = !res.error && res.status === 0 && existsSync(tmpPath) && inspectAudioFile(tmpPath).errors.length === 0;
    if (!ok) {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
      const detail = res.error?.message
        || (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')
        || `exit ${res.status} (invalid or missing .${format} output)`;
      console.error(`✗ art/audio/${relSrc}: convert failed (${detail}); existing ${relOut} preserved`);
      failed++;
      continue;
    }
    try {
      publishTemp(tmpPath, outPath);
    } catch (err) {
      console.error(`✗ art/audio/${relSrc}: could not replace ${relOut} (${err.message})`);
      failed++;
      continue;
    }
    cache[cacheKey] = digest;
    converted++;
    console.log(`✓ art/audio/${relSrc} -> ${relOut} (${statSync(outPath).size} B, ${Date.now() - startMs} ms)`);
  }

  if (!dryRun && converted) writeAtomic(cacheFile, JSON.stringify(cache, null, 2) + '\n');
  console.log(`\nAudio convert: ${converted} converted, ${skipped} unchanged, ${failed} failed`);
  return failed ? 1 : 0;
}

/** Entry point for `threedog assets audio [check|convert]`. */
export async function runAudioAssets(dir, opt = {}, action = 'check') {
  const mode = action || 'check';
  if (mode === 'check') return runAudioCheck(dir, opt);
  if (mode === 'convert') return runAudioConvert(dir, opt);
  console.error(`✗ unknown assets audio subcommand "${mode}": expected "check" or "convert"`);
  return 1;
}
