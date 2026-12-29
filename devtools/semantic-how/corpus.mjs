// Deterministic corpus extractor for optional offline semantic retrieval (§2.8 A).
// Sources: the same Native schema, cards, recipe sections and examples used by how.
// Never ingests game source, private assets, transcripts, or evaluation queries.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilityCards } from '../../packages/tools/how-browse.mjs';
import { docEntries } from '../../packages/tools/how.mjs';
import { listExamples } from '../../packages/tools/examples.mjs';
import { docReadCommand } from 'threedog/error-hints';
import { NATIVE_HINT_PLATFORM } from '../../packages/tools/lib/native-hint-platform.mjs';
import { describeCapabilities } from '../../packages/native/src/capabilities.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../..');
export const ENGINE_DOCS = resolve(REPO_ROOT, 'packages/engine/docs');

const limit = JSON.parse(readFileSync(resolve(HERE, 'MODEL-MANIFEST.json'), 'utf8')).model.maxSequenceLength - 2;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// WordPiece emits at most one piece per normalized code point. Keep extraction independent of model installation.
function segments(text) {
  const chars = Array.from(text.normalize('NFC'));
  const rows = [];
  let start = 0;
  while (start < chars.length) {
    let end = start, boundary = start, cost = 0;
    while (end < chars.length) {
      const ch = chars[end];
      cost += Array.from(ch.toLowerCase()).length;
      if (cost > limit) break;
      end++;
      if (/[.!?。！？]/.test(ch)) boundary = end;
    }
    if (end < chars.length && boundary > start) end = boundary;
    const part = chars.slice(start, end).join('').trim();
    if (part) rows.push(part);
    start = end;
  }
  return rows;
}

const EXCLUDED_CHAIN_KEYS = new Set(['gfxFx', 'gfxHelpers', 'ray']);

function flattenChain(obj, prefix = '', out = []) {
  if (typeof obj === 'string') {
    out.push({ path: prefix, text: obj });
    return out;
  }
  if (Array.isArray(obj)) {
    if (obj.every(v => typeof v === 'string')) {
      out.push({ path: prefix, text: obj.join(', ') });
    }
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const key of Object.keys(obj).sort()) {
      const next = prefix ? `${prefix}.${key}` : key;
      if (!prefix && EXCLUDED_CHAIN_KEYS.has(key)) continue;
      flattenChain(obj[key], next, out);
    }
  }
  return out;
}

const PURE_EXAMPLE_RE = /^(?:import\s|npm(?:\.cmd)?\s|node\s)/i;
const SHORT_ENUM_RE = /^[a-z0-9_-]+(?:,\s*[a-z0-9_-]+)*$/i;

// Verified bilingual topic descriptions derived strictly from existing capability/schema concepts (zero heldout leakage).
const NATIVE_TOPIC_ALIASES = {
  'services.batching': ['static batching', 'instanced mesh', 'draw call reduction', '静态合批', '实例化', '减少绘制调用'],
  'services.loop': ['fixed step loop', 'onFixed', 'onFrame', '固定步长', '主循环'],
  'services.gameplay': ['players', 'vars', 'ops', 'cameras', 'rules', '玩法服务'],
  'services.state': ['saves', 'session', 'save slots', '存档', '会话'],
  'services.rays': ['raycast', 'picking', 'camera blocker', '射线检测', '拾取'],
  'services.stream': ['world streaming', 'teleport', 'chunks', '流式加载', '分块世界'],
  'services.jobs': ['main thread generator jobs', 'time slicing', '分帧任务'],
  'services.threads': ['worker threads', 'background compute', '后台线程'],
  'services.data': ['columnar ecs', 'gpu compute columns', '列式数据'],
  'services.assets': ['model loading', 'shared asset cache', 'gltf', '模型加载', '资产复用'],
  'services.lighting': ['daylight', 'sun', 'ambient', 'managed scene lighting', '默认光照', '日光'],
  'quality.ddgi': ['rayquery ddgi', 'diffuse global illumination', '全局光照', '漫反射探针'],
  'quality.exposure': ['fixed exposure', 'ev100', 'auto exposure', '曝光', '固定曝光'],
  'quality.usage': ['quality preset', 'upscaler', 'rt toggle', '画质档位', '超分'],
  'renderProfile.usage': ['render profile', 'pbr-daylight', 'stylized-toon', 'unlit-flat', '渲染配置', '色调映射'],
  'renderProfile.world': ['sun direction', 'fog', 'sky time of day', '太阳方向', '雾效', '天空'],
  'lighting.inspect': ['inspectLighting', 'light inputs', 'missing normals', '光照检查'],
  'post.add': ['post processing effect', 'hdr slot', 'ldr slot', '后处理效果'],
  'post.usage': ['needsBuffers', 'depth buffer', 'normal buffer', '后处理缓冲'],
  'material.bands': ['toon bands', 'cel shading', '卡通分阶', '色阶'],
  'material.unlit': ['unlit material', 'MeshBasicNodeMaterial', '无光照材质'],
  'material.wind': ['wind sway', 'foliage wind', '风摆动'],
  'geometry.shape': ['procedural geometry', 'extrude', 'lathe', 'tube', '程序化几何'],
  'geometry.mergeColored': ['merge geometries', 'vertex colors', '合并几何'],
  'geometry.bakeVertexAO': ['vertex ambient occlusion', '顶点环境光遮蔽'],
  'geometry.generators': ['procedural trees', 'modular building', 'dungeon', '程序化建筑', '程序化树木'],
  'ui': ['webview2 hud', 'custom html ui', '自定义界面'],
  'input.action': ['input binding', 'key pressed', '按键绑定'],
  'handoff.observe': ['multi-step observation', 'observe-steps', '状态观测'],
  'handoff.compare': ['compare observations', 'diff replay', '观测对比'],
  'handoff.pixel': ['pixel inspection', 'surface aov', '像素诊断'],
  'handoff.bench': ['benchmark frame time', 'frameP95Ms', '性能基准'],
};

/** Extract deterministic corpus with retained, excluded, and merged provenance lists. */
export function buildCorpus({ docsDir = ENGINE_DOCS } = {}) {
  const retained = [];
  const excluded = [];
  const merged = [];
  const seenByTarget = new Map();

  // 1. Native static capability schema leaves
  const caps = describeCapabilities(null, { help: false });
  const leaves = flattenChain(caps.chain);
  const { topics } = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/native/bin/control.generated.json'), 'utf8'));
  for (const leaf of leaves) {
    const text = leaf.text.trim();
    if (!text) {
      excluded.push({ source: 'native-schema', path: leaf.path, reason: 'empty-text' });
      continue;
    }
    if (SHORT_ENUM_RE.test(text) && text.length < 40) {
      excluded.push({ source: 'native-schema', path: leaf.path, reason: 'enum-or-token-list-only' });
      continue;
    }
    if (PURE_EXAMPLE_RE.test(text) && text.length < 140 && !leaf.path.startsWith('services.') && !leaf.path.startsWith('handoff.')) {
      excluded.push({ source: 'native-schema', path: leaf.path, reason: 'command-or-code-snippet-only' });
      continue;
    }
    const id = `native:${leaf.path}`;
    const aliases = NATIVE_TOPIC_ALIASES[leaf.path] ?? [];
    const entry = {
      id,
      target: 'native',
      platform: 'available',
      // The schema generator qualifies a chain path when an RPC owns the bare name.
      ref: Object.hasOwn(topics, 'chain.' + leaf.path) ? 'chain.' + leaf.path : leaf.path,
      title: leaf.path,
      summary: text,
      aliases,
      requires: [],
      source: 'native-schema',
    };
    retained.push(entry);
    seenByTarget.set(leaf.path, id);
  }

  // 2. Capability cards from how-browse.mjs
  const cards = capabilityCards(docsDir);
  for (const c of cards) {
    const hintMeta = NATIVE_HINT_PLATFORM[c.id] ?? null;
    const platform = hintMeta?.status ?? (c.kind === 'recipe' ? 'available' : 'conditional');
    const requires = hintMeta?.requires ?? [];
    const schemaRef = hintMeta?.schemaRef ?? null;

    if (!c.solves && !c.title) {
      excluded.push({ source: 'capability-card', path: c.id, reason: 'missing-summary' });
      continue;
    }
    if (platform === 'web-only') {
      excluded.push({ source: 'capability-card', path: c.id, reason: 'web-only-on-native' });
      continue;
    }
    if (schemaRef && seenByTarget.has(schemaRef) && c.kind === 'group') {
      const targetId = seenByTarget.get(schemaRef);
      const targetEntry = retained.find(e => e.id === targetId);
      if (targetEntry) {
        const extraAlias = [c.id, c.title].filter(Boolean);
        targetEntry.aliases = [...new Set([...targetEntry.aliases, ...extraAlias])];
        merged.push({ from: `card:${c.id}`, into: targetId, reason: 'synonymous-schema-group' });
        continue;
      }
    }

    const summaryParts = [c.title, c.solves, c.notFor ? `Does not fit: ${c.notFor}` : ''].filter(Boolean);
    retained.push({
      id: `card:${c.id}`,
      target: 'shared',
      platform,
      read: c.read,
      ref: c.id, // --card resolves IDs. A docs pointer belongs to --read.
      title: c.title || c.id,
      summary: summaryParts.join('. '),
      aliases: [c.id, c.category].filter(Boolean),
      requires,
      source: `capability-card:${c.kind}`,
    });
  }

  // Use the generated schema's actual names, including scoped packages and kits.
  for (const [ref, summary] of Object.entries(topics)) {
    if (!ref.startsWith('ecosystem.') || typeof summary !== 'string' || seenByTarget.has(ref)) continue;
    const title = ref.split('.').at(-1);
    retained.push({ id: 'native:' + ref, target: 'native', platform: 'conditional', ref, title,
      summary, aliases: [], requires: [title], source: 'optional-package' });
  }
  for (const { name, summary } of listExamples()) {
    retained.push({ id: 'example:' + name, target: 'shared', platform: 'conditional', ref: name,
      title: name.replaceAll('-', ' '), summary, aliases: [], requires: [], source: 'example' });
  }
  // Whole recipes already have cards. Index only navigable sections, without code.
  const sections = new Set();
  for (const e of docEntries(docsDir)) {
    if (e.src !== 'recipe' || !e.head) continue;
    const ref = docReadCommand(e.ref).match(/--read (\S+)/)?.[1];
    if (!ref?.includes('#') || sections.has(ref)) continue;
    sections.add(ref);
    if (/\b(?:browser|WebGL2?|DOM)\b/i.test(e.name) && !/\b(?:Native|WebView2)\b/i.test(e.name)) {
      excluded.push({ source: 'recipe', path: ref, reason: 'browser-specific-heading' });
      continue;
    }
    retained.push({ id: 'recipe:' + ref, target: 'shared', platform: 'conditional', ref, title: e.name,
      summary: e.text.slice(e.title.length).trim(), aliases: [], requires: [], source: 'recipe' });
  }

  retained.sort((a, b) => compare(a.id, b.id));
  excluded.sort((a, b) => compare(`${a.source}:${a.path}`, `${b.source}:${b.path}`));
  merged.sort((a, b) => compare(a.from, b.from));

  const rows = [];
  for (const entry of retained) {
    // Example summaries already name the technique. Keep a separate short
    // vector for its name. The worker groups both under one stable ID.
    const chunks = entry.source === 'example' ? [entry.title, ...segments(entry.summary)]
      : segments(`${entry.title}: ${entry.summary}`);
    if (entry.aliases.length) chunks.push(...segments(`${entry.title} — ${entry.aliases.join(', ')}`));
    for (let i = 0; i < chunks.length; i++) {
      const text = chunks[i];
      const textHash = createHash('sha256').update(text).digest('hex').slice(0, 16);
      rows.push({
        rowIndex: rows.length,
        id: entry.id,
        chunk: i,
        target: entry.target,
        platform: entry.platform,
        ref: entry.ref,
        title: entry.title,
        requires: entry.requires,
        text,
        textHash,
      });
    }
  }

  const corpusDigest = createHash('sha256')
    .update(JSON.stringify({ segmentation: 'nfc-codepoints-v1', limit, rows }))
    .digest('hex');

  return {
    corpusDigest,
    stats: {
      rawSchemaLeaves: leaves.length,
      rawCards: cards.length,
      retainedCount: retained.length,
      excludedCount: excluded.length,
      mergedCount: merged.length,
      rowCount: rows.length,
    },
    retained,
    excluded,
    merged,
    rows,
  };
}
