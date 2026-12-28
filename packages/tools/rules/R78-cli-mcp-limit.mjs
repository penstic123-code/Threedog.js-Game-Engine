// R78 the command line stays small and the MCP tools are a subset of it (error).
//   1. The CLI has at most CLI_MAX distinct commands: the vite commands, `map`, the SCRIPTS table and the bridge commands of threedog/command-table.mjs
//      (bin/threedog.mjs TOOL_COMMANDS, the R55 lock scope, excluding existing Native forwards). A new command must replace one or fold into one as an option (`threedog lib list`, not `lib-list`).
//   2. Every MCP tool is a CLI command: the tool's `cmd` (default its name) is a command, or a command followed by a sub-word (`picture_compare` and
//      `picture-compare` are `threedog picture compare`, `lib_list` is `threedog lib list`). A tool with no command behind it would be a second tool set
//      that no human can run and no doc describes.
// CLI_MAX is 39, the design's number and today's count. Lower it when a command goes; never raise it without the owner.
// Engine repository only (the tool tables belong to this package).
import { TOOL_COMMANDS } from '../bin/threedog.mjs';
import { TOOLS } from '../threedog/mcp-tools.mjs';

export const CLI_MAX = 39;

/** The tools whose command is not a CLI command @param {Record<string, { cmd?: string }>} tools @param {Set<string>} cli */
export function strayTools(tools, cli) {
  return Object.entries(tools).filter(([name, t]) => {
    const c = t.cmd || name;
    return !cli.has(c) && !cli.has(c.split(/[-_]/)[0]);
  }).map(([name]) => name);
}

export function limitProblems(cli, tools, max = CLI_MAX) {
  const out = [], at = { file: 'packages/tools/threedog/command-table.mjs', line: 1 };
  if (cli.size > max) out.push({ level: 'error', ...at, msg: `${cli.size} CLI commands, the limit is ${max}`, fix: 'fold the new command into an existing one as a sub-word or option; raise the limit only with the owner' });
  for (const n of strayTools(tools, cli)) out.push({ level: 'error', file: 'packages/tools/threedog/mcp-tools.mjs', line: 1, msg: `MCP tool '${n}' has no CLI command behind it`, fix: 'add the CLI command first (the table in threedog/command-table.mjs or bin/threedog.mjs), then the tool; or set `cmd` to the command it calls' });
  return out;
}

export default {
  id: 'R78', title: 'At most 39 tool commands; MCP tools are a subset of them', game: false,
  async run() { return limitProblems(TOOL_COMMANDS(), TOOLS); },
};
