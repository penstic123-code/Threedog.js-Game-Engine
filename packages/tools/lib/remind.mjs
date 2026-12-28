// The one exit for reminders a tool volunteers (R40 bypass hints today; the shot line, expectations and tool pointers later). No tool volunteers a reminder any other way.
// Why one function: each tool printing its own reminders gave each its own count, format and wording, and a reminder nobody reads changes nothing.
//
// Line prefixes, the same in every tool:
//   ✗  must be fixed (an error; a failed expectation is one too)
//   !  a reminder: the tool saw something and says which engine part covers it. Never changes an exit code, a test, a build or a shot
//   ?  a value is gone (used by expectations)
//
// A reminder line is one line:  ! <file>:<line>  <what was seen> → <the engine thing to use, then how to switch it off or a command to copy>
// Two classes, counted on their own lines: "core-invariant" (determinism, timing, randomness, input, saves, loops, broken switches) is listed first so L1 invariants
// are never crowded out; "optional-preset" (L3 optional gameplay/UI/helper presets that custom games may skip) follows.
// remind() only returns text: it has no way to set an exit code, so a reminder cannot fail anything.

import { metadata } from 'threedog/metadata';

/** Reminder lines per place: a check lists a few and counts the rest; a shot gets one line */
export const BUDGET = { check: 5, shot: 1 };

/** L3 optional gameplay/UI/helper preset hint kinds, derived from metadata.hints: listed after core-invariant and worded as optional pointers */
export const OPTIONAL_PRESETS = new Set(Object.entries(metadata.hints).filter(([, h]) => h.layer === 'optional-preset').map(([k]) => k));

const CORE_PRIORITY = new Set(['random', 'timers', 'loop', 'switch']);

/** One reminder of each kind before a second of any: five timer hints in the first file walked must not hide another kind in the next */
export function kindsFirst(list) {
  const seen = new Map(), turn = list.map(r => { const n = seen.get(r.kind) ?? 0; seen.set(r.kind, n + 1); return n; });
  return list.map((r, i) => [r, turn[i]]).sort((a, b) => a[1] - b[1]).map(([r]) => r);
}

/**
 * @param {{ kind?: string, file?: string, line?: number, message: string, short?: string, fix?: string }[]} items reminders (lib/result.mjs items)
 * @param {{ where?: 'check'|'shot', max?: number, rest?: string }} [o] max: lines to list (default the place's BUDGET); rest: how to get the others, shown in the "more" line
 * @returns {{ lines: string[], hidden: number, core: number, optional: number }} lines: the reminder lines, then one count line per class, then the "more" line
 */
export function remind(items, { where = 'check', max = BUDGET[where], rest } = {}) {
  const coreRaw = items.filter(i => !OPTIONAL_PRESETS.has(i.kind));
  const core = kindsFirst([...coreRaw.filter(i => CORE_PRIORITY.has(i.kind)), ...coreRaw.filter(i => !CORE_PRIORITY.has(i.kind))]);
  const optional = kindsFirst(items.filter(i => OPTIONAL_PRESETS.has(i.kind)));
  const shown = [...core, ...optional].slice(0, max), hidden = core.length + optional.length - shown.length;
  const lines = shown.map(i => `! ${i.line ? `${i.file}:${i.line}` : i.file ?? ''}  ${i.message} → ${i.short ?? i.fix}`);
  const listed = list => shown.filter(i => list.includes(i)).length;
  // the count lines are for a list (check, 5 lines); a shot gets exactly one reminder line, so there they would be a second and third line
  if (max > 1) {
    if (core.length) lines.push(`  core-invariant: ${core.length} (${listed(core)} listed)`);
    if (optional.length) lines.push(`  optional-preset: ${optional.length} (${listed(optional)} listed)`);
    if (hidden) lines.push(`  …${hidden} more${rest ? ` (${rest})` : ''}`);
  }
  return { lines, hidden, core: core.length, optional: optional.length };
}
