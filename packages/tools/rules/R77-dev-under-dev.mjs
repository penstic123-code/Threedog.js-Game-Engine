// R77 development tools live under engine.dev (error): a public member that exists for tests, tools or debugging is declared with the `@dev` tag in its
// JSDoc (packages/engine/types/*.d.ts), and its path must start with `dev.`. Why: the top level and the module APIs are what a game author's editor lists;
// a tool mixed in there is one more name to pick from, and an AI picks it. With R73 (the list of top-level names) a tool cannot be added at the top.
// The convention: tag a member `@dev` only when it is a tool and nothing in a normal game would call it. A member that tests also read but games use
// (engine.saves.flush, engine.mod) is not a tool and takes no tag; so is data another module reads (level.heightfield). Today no member outside
// engine.dev is a tool, so the rule finds nothing; it stands guard for the next one.
// Read from the type declarations (api-count's checker pass: item.dev). Engine repository only.
import { publicItems } from '../api-count.mjs';

const GROUPS = /^(engine members|engine sub-objects|module APIs)$/;

/** @param {{ group: string, name: string, decl: string, dev?: boolean }[]} items */
export function devProblems(items) {
  return items.filter(i => i.dev && GROUPS.test(i.group) && !/^dev(\.|$)/.test(i.name))
    .map(i => ({ level: 'error', file: i.decl, line: 1, msg: `${i.name} is tagged @dev (a tool for tests / debugging) but is not under engine.dev`, fix: `move it into engine.dev (the DevApi type and core/inspect/dev.js), or drop the @dev tag if games really use it` }));
}

export default {
  id: 'R77', title: 'Members tagged @dev are under engine.dev', game: false,
  async run() { return devProblems(publicItems()); },
};
