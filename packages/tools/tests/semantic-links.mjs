import { shownDestinations } from '../lib/semantic-how-adapter.mjs';

export const name = 'semantic links: deduplicate exact scoped schema and card destinations offline';

export function run({ check }) {
  const shown = shownDestinations('--schema ecosystem.packages.@threedog/synth. --schema ecosystem.kits.@threedog/kits/rpg; --card live, recipes/scene.md');
  check('scoped package and kit names survive trailing punctuation', shown.has('native:ecosystem.packages.@threedog/synth') && shown.has('native:ecosystem.kits.@threedog/kits/rpg'));
  check('card and recipe destinations keep their own namespace', shown.size === 4 && shown.has('card:live') && shown.has('card:scene'));
}
