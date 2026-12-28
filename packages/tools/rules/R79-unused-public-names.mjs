// R79 public names nothing uses (warning): the output of `threedog api-count --unused`, inside `check`. A public name that no engine source, example, game template,
// recipe code block or games/ folder uses is a candidate for deletion: every name an AI can see is one it may choose, and an unused one was never tested by use.
//   The ones kept on purpose (tuning options, CLI commands, error codes, the list in api-count.mjs keptWhy) are not reported. Each warning is decided at the
//   milestone review: delete the name (API change: lock + CHANGELOG, R55), or put it into the kept list there with the reason. A warning never fails the check.
// "Used" is the heuristic of api-count.mjs (name matching over the corpus; a name shared by several items must be written qualified), see docs/testing/api-count.md.
// Engine repository only.
import { apiCount } from '../api-count.mjs';

export default {
  id: 'R79', title: 'Public names nothing uses (candidates to delete)', game: false,
  async run() {
    const r = await apiCount();
    return r.unused.map(i => ({ level: 'warn', file: i.decl, line: 1, msg: `${i.group} | ${i.name} has no reference in scanned sources, examples, templates or recipe code${i.what ? ` (${i.what})` : ''}`, fix: 'delete it at the milestone review (lock + CHANGELOG), or add it to the kept list in api-count.mjs with the reason' }));
  },
};
