
// Read-only visual trial audit. Pass a fresh output directory and one or more directories
// containing day.png and night.png. Never infer artistic quality from image statistics.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

const [output, ...directories] = process.argv.slice(2);
if (!directories.length) throw Error('usage: node tools/visual-trials.mjs <new-output> <trial> ...');
await mkdir(output);
const trials = [], layers = [];
const width = 512, height = 288;
const seen = new Set();
for (const [index, directory] of directories.entries()) {
  const trial = { directory: resolve(directory), frames: {}, errors: [] };
  trials.push(trial);
  for (const [row, key] of ['day', 'night'].entries()) {
    try {
      const data = await readFile(join(directory, key + '.png'));
      const image = sharp(data);
      const info = await image.metadata();
      if (info.format !== 'png' || info.width !== 1280 || info.height !== 720)
        trial.errors.push(key + ' expected 1280x720 PNG');
      const pixels = await image.clone().ensureAlpha().raw().toBuffer();
      const hash = createHash('sha256').update(pixels).digest('hex');
      if (seen.has(hash)) trial.errors.push(key + ' duplicates an earlier frame');
      seen.add(hash);
      trial.frames[key] = { width: info.width, height: info.height, pixelSha256: hash };
      layers.push({ left: index * width, top: row * height,
        input: await image.resize(width, height, { fit: 'contain' }).png().toBuffer() });
    } catch (error) {
      trial.errors.push(key + ' ' + error.message);
    }
  }
}
await writeFile(join(output, 'trials.json'), JSON.stringify(trials, null, 2) + '\n');
await sharp({ create: { width: width * trials.length, height: height * 2, channels: 3, background: '#222' } })
  .composite(layers).png().toFile(join(output, 'comparison.png'));
for (const trial of trials) {
  console.log(trial.directory, trial.errors.length ? trial.errors : 'two distinct frames');
  if (trial.errors.length) process.exitCode = 1;
}
