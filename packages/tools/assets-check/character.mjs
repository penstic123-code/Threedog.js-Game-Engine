// Static character rig, animation, grounding, scale, and facing check for `threedog assets check`.
// Only activates on models with at least one skin OR a manifest entry declaring `animation` (zero noise on static props/levels).
import { sanitize, closest } from 'threedog/spelling';
import { assetFiles, isFileOf } from '../lib/asset-url.mjs';
import { winningModels } from './needs.mjs';

const MAX_BONES_WARN = 128;
const GROUND_TOLERANCE = 0.05;
const MIN_HEIGHT_WARN = 0.3;
const MAX_HEIGHT_WARN = 4.0;
const FACING_EPS = 0.02;

const ROOT_RE = /(?:^|[:._|/])(root|hips|pelvis)$/i;
const UPPER_RE = /spine|chest|torso|upper.?body|abdomen|bust/i;
const ARM_HEAD_RE = /clavicle|collar|shoulder|arm|hand|finger|thumb|wrist|neck|head|jaw|eye/i;
const LEG_RE = /thigh|up.?leg|upper.?leg|lower.?leg|lowleg|shin|calf|leg|foot|toe/i;
const FOOT_RE = /foot/i;
const NOT_FOOT_RE = /toe|end|ball|ik|target|pole|step/i;
const TOE_RE = /toe/i;
const HEAD_RE = /head|neck/i;
const FACE_RE = /nose|eye|jaw|chin|brow|mouth/i;

function sideOf(n) {
  if (/left/i.test(n) || /(^|[^a-z])l([^a-z]|$)/i.test(n) || /[a-z]L$/.test(n)) return 'L';
  if (/right/i.test(n) || /(^|[^a-z])r([^a-z]|$)/i.test(n) || /[a-z]R$/.test(n)) return 'R';
  return null;
}

const shortClip = name => String(name || '').split('|').pop();

/** Resolve winning manifest entries declaring `animation` config for local files. */
export function declaredAnimations(packs, dir) {
  return [...winningModels(packs)].flatMap(([name, m]) => {
    const files = m.animation && typeof m.animation === 'object' && m.url && assetFiles(dir, m.url, m.base);
    return files ? [{ name, url: m.url, animation: m.animation, files }] : [];
  });
}

function collectStateClips(states = {}) {
  const out = [];
  for (const [state, def] of Object.entries(states)) {
    if (!def || typeof def !== 'object') continue;
    if (typeof def.clip === 'string') out.push({ state, clip: def.clip });
    if (Array.isArray(def.blend)) for (const b of def.blend) if (typeof b?.clip === 'string') out.push({ state, clip: b.clip });
    if (Array.isArray(def.blend2d)) for (const b of def.blend2d) if (typeof b?.clip === 'string') out.push({ state, clip: b.clip });
  }
  return out;
}

function detectFacing(joints) {
  const dzList = [];
  for (const j of joints) {
    const n = sanitize(j.getName());
    const p = j.getParentNode();
    if (!p) continue;
    const pn = sanitize(p.getName());
    const isFootToe = TOE_RE.test(n) && (FOOT_RE.test(pn) || /ankle/i.test(pn));
    const isFaceCue = FACE_RE.test(n) && HEAD_RE.test(pn);
    if (!isFootToe && !isFaceCue) continue;
    const jw = j.getWorldTranslation(), pw = p.getWorldTranslation();
    const dz = jw[2] - pw[2];
    if (Math.abs(dz) > FACING_EPS * 0.5) dzList.push(dz);
  }
  if (!dzList.length) return { facing: 'neutral', dz: null };
  const avg = dzList.reduce((a, b) => a + b, 0) / dzList.length;
  return { facing: avg < -FACING_EPS ? '-Z' : avg > FACING_EPS ? '+Z' : 'neutral', dz: +avg.toFixed(4) };
}

/**
 * Inspect skins, bones, clips, manifest animation states, grounding, scale, and facing.
 * Returns null for non-character static models.
 */
export function reviewCharacter(doc, file, bounds, declaredAnims = []) {
  const root = doc.getRoot();
  const skins = root.listSkins();
  const matchingAnims = declaredAnims.filter(d => isFileOf(d.files, file));
  if (!skins.length && !matchingAnims.length) return null;

  const issues = [];
  const add = (severity, code, msg) => issues.push({ severity, code, msg });

  // 1. Skins & unique joint nodes
  const jointSet = new Set();
  for (const sk of skins) {
    const joints = sk.listJoints();
    if (!joints.length) add('error', 'empty-skin', `skin "${sk.getName() || '(unnamed)'}" has 0 joints`);
    for (const j of joints) jointSet.add(j);
  }
  const joints = [...jointSet];
  if (joints.length > MAX_BONES_WARN) {
    add('warn', 'too-many-bones', `character uses ${joints.length} unique bones (over ${MAX_BONES_WARN} recommended for web skinning); prune unused helper joints`);
  }

  // 2. Bone name sanitization & clashes (GLTFLoader strips dots: Wrist.R -> WristR)
  const sanitizedOwners = new Map();
  const dottedBones = [];
  for (const j of joints) {
    const raw = j.getName() || '(unnamed)';
    const clean = sanitize(raw);
    if (clean !== raw && raw.includes('.')) dottedBones.push(`${raw} -> ${clean}`);
    if (sanitizedOwners.has(clean)) {
      add('error', 'bone-name-clash', `bones "${sanitizedOwners.get(clean)}" and "${raw}" collide as "${clean}" after GLTFLoader name sanitizing`);
    } else {
      sanitizedOwners.set(clean, raw);
    }
  }
  if (dottedBones.length) {
    add('info', 'dotted-bone-name', `${dottedBones.length} bone(s) lose dots at runtime (e.g. ${dottedBones.slice(0, 3).join(', ')}); findBone() matches both spellings`);
  }

  // 3. Core humanoid bone groups compatible with rootMotion.js, maskLayer.js, and ik.js
  const boneNames = joints.map(j => sanitize(j.getName()));
  const groups = {
    root: boneNames.filter(n => ROOT_RE.test(n)),
    upper: boneNames.filter(n => UPPER_RE.test(n)),
    armsHead: boneNames.filter(n => ARM_HEAD_RE.test(n)),
    legs: boneNames.filter(n => LEG_RE.test(n)),
    feetL: boneNames.filter(n => FOOT_RE.test(n) && !NOT_FOOT_RE.test(n) && sideOf(n) === 'L'),
    feetR: boneNames.filter(n => FOOT_RE.test(n) && !NOT_FOOT_RE.test(n) && sideOf(n) === 'R'),
  };
  if (joints.length) {
    if (!groups.feetL.length || !groups.feetR.length) {
      add('info', 'ik-feet-names', 'addFeet() auto-detection expects left/right Foot bones (e.g. Foot.L / Foot.R); pass explicit `legs` if using custom names');
    }
    if (!groups.upper.length) {
      add('info', 'upper-mask-names', 'addLayer("upper") expects Spine/Chest/Torso bone names; pass explicit bone names if using a custom rig');
    }
  }

  // 4. Animation clips & manifest state mapping check
  const clipNames = root.listAnimations().map(a => a.getName());
  const shortClips = new Set(clipNames.map(shortClip));
  if (skins.length && !clipNames.length) {
    add('warn', 'skinned-no-clips', 'skinned model has 0 animation clips; export skeletal actions (e.g. Idle, Walk, Run) into the .glb');
  }
  for (const d of matchingAnims) {
    for (const { state, clip } of collectStateClips(d.animation.states)) {
      const hit = clipNames.includes(clip) || shortClips.has(shortClip(clip));
      if (!hit) {
        const near = closest(shortClip(clip), clipNames.map(shortClip));
        add('error', 'missing-anim-clip', `model "${d.name}" animation.states.${state} maps to missing clip "${clip}"${near ? ` (closest: "${near}")` : ''} (available: ${clipNames.join(', ') || 'none'})`);
      }
    }
  }

  // 5. Grounding & scale check (1 unit = 1 m, feet at y = 0)
  const minY = bounds ? bounds[0][1] : null;
  const maxY = bounds ? bounds[1][1] : null;
  const height = bounds ? +(maxY - minY).toFixed(3) : null;
  if (bounds && Math.abs(minY) > GROUND_TOLERANCE) {
    add('warn', 'character-not-grounded', `character base sits at y = ${minY} m (expected y = 0 m ± ${GROUND_TOLERANCE} m)`);
  }
  if (height !== null && (height < MIN_HEIGHT_WARN || height > MAX_HEIGHT_WARN)) {
    add('warn', 'character-scale', `character height is ${height} m (expected ${MIN_HEIGHT_WARN}-${MAX_HEIGHT_WARN} m at 1 unit = 1 m; check export scale)`);
  }

  // 6. Facing check (+Z convention)
  const { facing, dz } = detectFacing(joints);
  if (facing === '-Z') {
    add('warn', 'character-facing-backward', `character appears to face -Z (toe/face cue avg dz = ${dz} m); threedog characters face +Z`);
  }

  return {
    skins: skins.length,
    bones: joints.length,
    clips: clipNames,
    dottedBones,
    groups,
    minY,
    height,
    facing,
    facingDz: dz,
    issues,
  };
}

/** Console summary lines for a character model. */
export function characterLines(ch, indent = '  ') {
  if (!ch) return [];
  const L = [
    `${indent}character   skins ${ch.skins} · bones ${ch.bones} · clips ${ch.clips.length} · height ${ch.height ?? '?'} m · minY ${ch.minY ?? '?'} m · facing ${ch.facing}`,
  ];
  for (const i of ch.issues) {
    const sym = i.severity === 'error' ? '✗' : i.severity === 'warn' ? '!' : '·';
    L.push(`${indent}${sym} ${i.msg}`);
  }
  return L;
}
