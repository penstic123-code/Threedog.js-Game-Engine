import { Box2, Vector2 } from 'three';
import { requireLayout, number } from './layoutGeometry.js';

const esc = s => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const round = n => Math.round(n * 100) / 100;
const palette = ['#62998a', '#ab8057', '#708bb3', '#91a454', '#966d97', '#6295a3'];

export function layoutSvg(shapes, issues, obstructions, { width = 1200, height = 800, layers, labels = false, colors = {} } = {}) {
  number(width, 'SVG width', 64);
  number(height, 'SVG height', 64);
  requireLayout(!layers || Array.isArray(layers), 'SVG layers must be an array of layer names');
  const bounds = new Box2(), groups = new Map(), flagged = new Set();
  for (const shape of shapes) {
    bounds.union(shape.bounds);
    if (!groups.has(shape.layer)) groups.set(shape.layer, []);
    groups.get(shape.layer).push(shape);
  }
  const endpoints = new Set(), markers = [];
  for (const issue of issues) {
    if (issue.code === 'unreachable') { endpoints.add(issue.from); endpoints.add(issue.to); }
    flagged.add(issue.id);
    if (issue.other) flagged.add(issue.other);
  }
  for (const { road, by } of obstructions) {
    flagged.add(road);
    for (const id of by) flagged.add(id);
  }
  const size = bounds.getSize(new Vector2()), center = bounds.getCenter(new Vector2());
  const scale = Math.min((width - 48) / Math.max(size.x, 1), (height - 48) / Math.max(size.y, 1));
  const x = p => round(width / 2 + (p.x - center.x) * scale);
  const y = p => round(height / 2 + (p.z - center.y) * scale);
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">`,
    `<title>Layout · ${shapes.length} footprints · ${issues.length} issues · +Z down</title>`, '<rect width="100%" height="100%" fill="#f6f5ef"/>'];
  let index = 0;
  for (const [layer, rows] of groups) {
    const fill = Object.hasOwn(colors, layer) ? colors[layer] : palette[index++ % palette.length];
    requireLayout(typeof fill === 'string' && /^#[a-f\d]{6}$/i.test(fill), 'SVG colors must use #rrggbb');
    if (layers && !layers.includes(layer)) continue;
    out.push(`<g data-layer="${esc(layer)}" fill="${fill}" fill-opacity=".42" stroke-linejoin="round">`);
    for (const shape of rows) {
      const { id, points, radius } = shape, bad = flagged.has(id), color = bad ? '#c23b29' : fill;
      const p = shape.center ?? shape.lines[0].at(0.5, points[0].clone());
      out.push(`<g data-id="${esc(id)}" data-issue="${bad}" stroke="${color}" stroke-width="${bad ? 2.5 : 1}"><title>${esc(layer)} · ${esc(id)}</title>`);
      if (shape.rect) out.push(`<polygon points="${points.map(v => x(v) + ',' + y(v)).join(' ')}"/>`);
      else if (points.length === 2) {
        const [a, b] = points;
        if (endpoints.size) for (const [node, at] of [[shape.from, a], [shape.to, b]]) {
          if (endpoints.delete(node)) markers.push(`<circle data-node="${esc(node)}" cx="${x(at)}" cy="${y(at)}" r="5" fill="#f6f5ef" stroke="#c23b29" stroke-width="2"><title>${esc(node)}</title></circle>`);
        }
        out.push(`<line x1="${x(a)}" y1="${y(a)}" x2="${x(b)}" y2="${y(b)}" stroke-linecap="round" stroke-width="${Math.max(1, round(2 * radius * scale))}" stroke-opacity=".75"/>`);
      } else out.push(`<circle cx="${x(p)}" cy="${y(p)}" r="${Math.max(2, round(radius * scale))}"/>`);
      if (labels) out.push(`<text x="${x(p)}" y="${y(p)}" text-anchor="middle" fill="#192f32" fill-opacity="1" stroke="#f6f5ef" stroke-width="3" paint-order="stroke" font-family="sans-serif" font-size="12">${esc(id)}</text>`);
      out.push('</g>');
    }
    out.push('</g>');
  }
  return out.concat(markers, '</svg>').join('\n');
}
