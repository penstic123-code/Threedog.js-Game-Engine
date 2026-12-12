// One reading of the page, in the shape expectations look values up in: describe() as it is, plus `shot.` (the picture numbers) when a picture was taken,
// plus `seen.<target>` (engine.dev.inspect.seen(target): picture facts of one object) for each target an expectation names.
// Why no budget here: limits have one home, engine.dev.budget; expectations do not take budget.* values.
// Why seen.* is read only on demand: it casts a few hundred rays per target, and describe() runs every step.

/** The facts engine.dev.inspect.seen gives (core/inspect/InspectSeen.js); lights.<name> is one per named light. A seen.* path outside these is refused when written;
 * the engine test INSPECT-SEEN holds the same list against what the engine really returns */
export const SEEN_FACTS = ['found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow'];

/** What is wrong with a seen.* path, or null: seen.<target>.<fact>, where target is an object name or thing id without dots */
export function seenProblem(value) {
  const [, target, fact, ...more] = value.split('.');
  if (!target || !fact) return `${value}: write seen.<target>.<fact>, e.g. seen.hero.visible (facts: ${SEEN_FACTS.join(', ')}, lights.<light name>)`;
  if (fact === 'lights' ? more.length !== 1 : !SEEN_FACTS.includes(fact) || more.length) return `${value}: "${[fact, ...more].join('.')}" is no fact of engine.dev.inspect.seen (facts: ${SEEN_FACTS.join(', ')}, lights.<light name>)`;
  return null;
}

/** The targets the seen.* entries name, each once @param {{ value: string }[]} entries */
export const seenTargets = entries => [...new Set(entries.filter(e => e.value.startsWith('seen.')).map(e => e.value.split('.')[1]))];

/**
 * Page side, self-contained (it is sent as source text): the engine's describe(), whether the loop is stopped (time values like perf.fps are null then,
 * and "null" must not pass as "fine"), and engine.dev.inspect.seen for each target asked for
 * @param {string[]} [targets]
 */
export const PAGE_FACTS = (targets = []) => {
  const e = window.engine, seen = {};
  for (const t of targets) seen[t] = e.dev.inspect.seen(t);
  return { describe: e.describe(), halted: !!e.dev.halted, seen };
};

/**
 * Put one reading together
 * @param {{ describe: any, picture?: Record<string, number> | null, backend?: string | null, halted?: boolean, seen?: Record<string, any> }} r
 *   picture: the numbers of this run's picture (none when no picture was taken); backend: the word of "drawn by" for it; seen: PAGE_FACTS' seen
 * @returns {{ values: any, hasShot: boolean, halted: boolean, backend: string | null }}
 */
export function assemble({ describe, picture = null, backend = null, halted = false, seen = {} }) {
  for (const [k, has] of [['shot', picture], ['seen', Object.keys(seen).length]]) {
    if (has && k in describe) throw new Error(`describe() has its own "${k}" entry, which the ${k === 'shot' ? 'picture numbers' : 'seen.* facts'} need as their prefix: rename it with engine.describe.add`);
  }
  return { values: { ...describe, ...(picture && { shot: picture }), ...(Object.keys(seen).length && { seen }) }, hasShot: !!picture, halted, backend };
}
