// threedog mcp: an MCP (Model Context Protocol) server over stdio that wraps the dev bridge, so MCP clients (Claude Code, Cursor...) drive the running game
// natively.
//   claude mcp add threedog -- node node_modules/@threedog/tools/bin/threedog.mjs mcp          (see recipes/28-dev-tools.md section 10)
//   threedog mcp [-w game] [--page /tests/city/index.html] [--allow-js]
// One tool per bridge command; each runs the same commands.mjs code as the command line, so output and errors are identical.
// Transport: newline-delimited JSON-RPC 2.0 on stdin / stdout (the small subset MCP needs: initialize, ping, tools/list, tools/call).
//   Hand-written instead of @modelcontextprotocol/sdk, which pulls in express, hono, ajv, zod and more (several MB) for what is ~100 lines here.
// Security: this process only talks to the bridge as a local client (token from .threedog/dev.json, no Origin header); it opens no listener.
//   The js tool (arbitrary code in the page) exists only with --allow-js.
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { workspaceFor, ENGINE } from '../paths.mjs';
import { pagePath as pageArg, parseOptions } from '../lib/cli-args.mjs';
import { join } from 'node:path';
import { execute } from './dispatch.mjs';
import { label, RESULT_SHAPE, OUTPUT_SCHEMA, situationGuide, shortData } from './mcp-extra.mjs';
import { TOOLS as BASE_TOOLS, JS_TOOL } from './mcp-tools.mjs';
import { NONE } from './runtime.mjs';
import { nearest } from '../lib/text.mjs';

// stdout carries protocol messages only: anything else that prints goes to stderr
console.log = console.info = console.warn = console.error;

let pinnedDir = null, pagePath, allowJs;
try {
  const p = parseOptions(process.argv.slice(2), { workspace: true, flags: ['allow-js'], values: ['page'] });
  allowJs = !!p.opt['allow-js'];
  pagePath = p.opt.page === undefined ? undefined : pageArg(p.opt.page);
  if (p.workspace !== undefined) pinnedDir = workspaceFor(p.workspace);
} catch (e) { console.error('threedog mcp: ' + e.message); process.exit(1); }
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const TOOLS = { ...BASE_TOOLS };
if (allowJs) TOOLS.js = JS_TOOL;

// no per-tool description: ~40 copies of it pushed tools/list past 20 KB (3.0.2); the instructions say it once
const WORKSPACE_FIELD = { type: 'string' };
const withWorkspace = s => pinnedDir ? s : { ...s, properties: { ...s.properties, workspace: WORKSPACE_FIELD } };
const list = () => Object.entries(TOOLS).map(([name, t]) => ({ name, description: `${label(t.cmd || name)} ${t.description}`.trim(), inputSchema: withWorkspace(t.schema), outputSchema: OUTPUT_SCHEMA }));

const CLI_ONLY = new Set(['shot', 'content', 'tune', 'expect', 'doctor', 'perf', 'stress', 'capture', 'report', 'art', 'lib', 'examples', 'assets', 'bake', 'gallery', 'hub', 'map', 'types', 'test', 'build', 'dev', 'preview']);

/** The text also goes into structuredContent.text. Why: a client that shows structuredContent when a tool declares an outputSchema (Claude Code does)
 *  never shows content[0].text, so describe --full, shot's picture check and every other multi-line answer reached the model as only its summary line */
async function callTool(name, input = {}) {
  const r = await callToolRaw(name, input);
  r.structuredContent.text = r.content[0].text;
  return r;
}

/** A refused or failed call as a CallToolResult: the text and the summary are the reason @param {string} code @param {string} msg */
const failed = (code, msg) => ({ content: [{ type: 'text', text: '✗ ' + msg }], structuredContent: { ok: false, code, summary: msg, runtime: NONE, data: null }, isError: true });
/** Run one tool → MCP CallToolResult. Bridge failures (no dev server, page error, ✗ results) come back as isError with the CLI's text */
async function callToolRaw(name, input = {}) {
  const t = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!t) {
    const cliHint = name === 'js' ? ' (js needs threedog mcp --allow-js)' : CLI_ONLY.has(name) ? ` ("${name}" is a CLI command: run npx threedog ${name})` : '';
    return { content: [{ type: 'text', text: `No tool "${name}"${cliHint}. Available: ${Object.keys(TOOLS).join(', ')}` }],
      structuredContent: { ok: false, code: 'command-error', summary: `No tool "${name}"`, runtime: NONE, data: null }, isError: true };
  }
  // an argument the tool does not take is refused, not dropped: {nope: 1} to how answered the category list as if nothing was asked. A schema that
  // takes any key (state's free settings) lets everything through
  const schema = withWorkspace(t.schema), known = Object.keys(schema.properties ?? {});
  const unknown = schema.additionalProperties ? [] : Object.keys(input ?? {}).filter(k => !known.includes(k));
  if (unknown.length) {
    const close = [...new Set(unknown.flatMap(k => nearest(k, known, 1)))], msg = `${name} takes no argument ${unknown.map(k => `"${k}"`).join(', ')}${close.length ? ` (did you mean ${close.map(k => `"${k}"`).join(', ')}?)` : ''}. It takes: ${known.join(', ') || 'nothing'}`;
    return failed('command-error', msg);
  }
  // missing required arguments are rejected up front instead of crashing inside t.args() or parseOptions with a raw TypeError
  const missing = (schema.required ?? []).filter(k => input?.[k] === undefined || input?.[k] === null || input?.[k] === '');
  if (missing.length) return failed('command-error', `${name} requires ${missing.map(k => `"${k}"`).join(', ')}. It takes: ${known.join(', ')}`);
  const { workspace: wsArg, ...toolInput } = input ?? {};
  let dir;
  try {
    dir = pinnedDir ?? workspaceFor(wsArg, { live: !t.run });
  } catch (e) {
    return failed('blocked', e.message);
  }
  if (t.run) {   // static (STATIC_TOOLS): read the files, never touch the dev server
    try {
      const r = await t.run(dir, toolInput);
      return { content: [{ type: 'text', text: r.text }], structuredContent: { ok: r.ok, code: r.ok ? 'ok' : 'blocked', summary: r.text.split('\n')[0].replace(/^[✓✗]\s*/, ''),
        runtime: NONE, data: r.data ?? null }, isError: !r.ok };
    } catch (e) {
      return failed('command-error', e.message);
    }
  }
  let png;
  try {
    // play's page (a path with the game's URL parameters) opens the headless page there; the bridge keeps it for the tools that name no page
    const page = name === 'play' && toolInput.page ? pageArg(toolInput.page) : pagePath;
    const { text, ...structured } = await execute(dir, t.cmd || name, t.args(toolInput), { page, onShot: b => { png = b; } });
    structured.data = shortData(structured.data, t.cmd || name);
    const content = [{ type: 'text', text }];
    if (png) content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
    return { content, structuredContent: structured, isError: !structured.ok };
  } catch (e) {
    return failed('command-error', e.message);
  }
}

// ── JSON-RPC over stdio ───────────────────────────────
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const INSTRUCTIONS = RESULT_SHAPE + ' Drives the threedog game running under `npm run dev` (the dev bridge). At a multi-game repo root every tool takes workspace: the game folder name or path. No game running: call play. Then status or describe; change state with op (op with no name lists what ' +
  'is possible); step / press advance game time and pause a real page (resume restores it); errors reads new page errors. If a tool cannot reach the game it ' +
  'names the cause and the next step (play starts the server). how and check need no game. ' + situationGuide(join(ENGINE, 'docs', 'recipes', '28-dev-tools.md'));   // the same list as recipe 28 §18 (one source)

let queue = Promise.resolve();   // tool calls run one at a time, in order: they drive one shared game
async function handle(m) {
  const reply = result => m.id !== undefined && send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: PROTOCOLS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : PROTOCOLS[0],
      capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'threedog', version: VERSION }, instructions: INSTRUCTIONS });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: list() });
    case 'tools/call': return reply(await callTool(m.params?.name, m.params?.arguments));
    default:
      if (m.id !== undefined && m.method) send({ id: m.id,
        error: { code: -32601, message: `Method not found: ${m.method}` } });   // notifications (no id) are ignored
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let m;
  try { m = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  for (const one of Array.isArray(m) ? m : [m]) {
    const run = () => handle(one).catch(e => one?.id !== undefined
      && send({ id: one.id, error: { code: -32603, message: String(e?.message || e) } }));
    if (one?.method === 'tools/call') queue = queue.then(run);
    else run();
  }
}).on('close', () => queue.then(() => process.exit(0)));
