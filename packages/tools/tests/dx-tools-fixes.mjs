// Pure-Node regressions for CLI/MCP argument parsing, errorlog codes, describe/pick structured data,
// content-write --expect=k=v, Describe/describeText 'spatial', pageFns narrowed describe, and catalog core docs.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { ENGINE, ROOT } from '../paths.mjs';
import { parseOptions } from '../lib/cli-args.mjs';
import { errorsCommand, errorCount, errorsSince } from '../threedog/errorlog.mjs';
import { JS_TOOL } from '../threedog/mcp-tools.mjs';
import { execute } from '../threedog/dispatch.mjs';
import { run as bridgeRun, options } from '../threedog/commands.mjs';
import { ev } from '../threedog/pageFns.mjs';
import { main as contentMain } from '../content-write.mjs';
import { catalogCommand } from '../threedog/catalog.mjs';
import { writeMcpConfigs } from '../lib/scaffold.mjs';
import { hintProblems, installCalls } from '../lib/default-layer.mjs';
import { publicItems } from '../api-count.mjs';
import { rows as taskRows } from '../apidoc/tables.mjs';
import R38 from '../rules/R38-option-docs.mjs';
import { toolFieldGaps } from './mcp.mjs';

const eng = f => import(pathToFileURL(join(ENGINE, f)).href);
const [{ describeApi }, { describeText }] = await Promise.all(['core/inspect/Describe.js', 'core/inspect/describeText.js'].map(eng));

export const name = 'dx tools fixes: passthrough --, errorlog code, JS_TOOL --help guard, describe/pick data, spatial table, expect=, narrowed pageFns';

const throws = fn => { try { fn(); return ''; } catch (e) { return e.message; } };

export async function run({ check }) {
  // 1. cli-args passthrough keeps '--' for sub-parsers; non-passthrough drops it
  const pass = parseOptions(['-w', 'g', '--', '--help', '--max'], { positional: true, passthrough: true, workspace: true });
  const plain = parseOptions(['-w', 'g', '--', '--help'], { positional: true, workspace: true });
  check('cli-args: passthrough keeps "--" in rest, plain mode drops it',
    pass.rest.join(',') === '--,--help,--max' && plain.rest.join(',') === '--help',
    JSON.stringify({ pass: pass.rest, plain: plain.rest }));

  // 2. errorlog: extracts known error code via hintFor instead of first [word] prefix
  const tmp = mkdtempSync(join(tmpdir(), 'td-dx-'));
  try {
    mkdirSync(join(tmp, '.threedog'));
    const blk = (t, msg) => `[browser error] ${t}\npage| /index.html\npage| ${msg}\npage| at f (main.js:1:1)\n\n`;
    writeFileSync(join(tmp, '.threedog/errors.log'), '# Browser error log\n'
      + blk('12:00:01', '[engine] tick threw: time.every(0): seconds must be > 0 [time-interval]')
      + blk('12:00:02', "Cannot read properties of undefined (reading 'give')")
      + blk('12:00:03', '[threedog] plain notice without a code'));
    const er = errorsCommand(tmp, ['latest', '3'], {});
    const codes = er.data.errors.map(e => e.code);
    check('errorlog: extracts trailing known code and hint id, ignores [engine]/[threedog] prefix',
      codes[0] === 'time-interval' && codes[1] === 'not-installed' && codes[2] === null,
      JSON.stringify(codes));

    // 3. JS_TOOL puts '--' before code; dispatch only checks '--help' before '--'; commands strips separator
    const jsArgs = JS_TOOL.args({ code: '--help', max: 200 });
    check('JS_TOOL: places options before "--" and code after',
      jsArgs.join(',') === '--max,200,--,--help', JSON.stringify(jsArgs));
    const helpRes = await execute(tmp, 'js', ['--help']);
    const codeHelpRes = await execute(tmp, 'js', JS_TOOL.args({ code: '--help' }));
    check('dispatch: js --help prints help, js -- --help is not hijacked by help',
      helpRes.ok && /evaluate an expression/.test(helpRes.text) && !codeHelpRes.ok && codeHelpRes.code === 'no-server',
      JSON.stringify({ help: helpRes.code, codeHelp: codeHelpRes.code }));
    let sawSrc = null;
    const jsDriver = {
      async evaluate(src, arg) { sawSrc = arg?.src; return { logs: [], text: '42' }; },
    };
    const jsRun = await bridgeRun(jsDriver, 'js', ['--max', '200', '--', '--max']);
    check('commands js: separator "--" is stripped and "--max" after it reaches the page as code',
      jsRun.ok && sawSrc === '--max', JSON.stringify({ ok: jsRun.ok, sawSrc }));

    // 4. MCP toolFieldGaps still 0 with updated JS_TOOL
    const gaps = toolFieldGaps();
    check('MCP toolFieldGaps stays empty after JS_TOOL update', !gaps.length, gaps.join('; '));

    // 5. describe --full/--all --max, describe <path> structured data, pick data
    const longObj = { items: Array.from({ length: 40 }, (_, i) => ({ id: 'item-' + i, value: i })) };
    const longJson = JSON.stringify(longObj, null, 1);
    const descDriver = { async evaluate(src, arg) { return arg.full || arg.all ? 'A'.repeat(800) : longJson; } };
    const fullDef = await bridgeRun(descDriver, 'describe', ['--full']);
    const fullCap = await bridgeRun(descDriver, 'describe', ['--full', '--max', '50']);
    const pathCut = await bridgeRun(descDriver, 'describe', ['world']);
    check('describe --full: uncut by default, cut when --max is explicitly passed',
      fullDef.text.length === 800 && /cut at 50 of 800/.test(fullCap.text),
      `def=${fullDef.text.length}, cap=${fullCap.text.slice(-40)}`);
    check('describe <path>: keeps full parsed data even when text is truncated at 500 chars',
      /cut at 500 of/.test(pathCut.text) && pathCut.data?.items?.length === 40,
      JSON.stringify({ cut: /cut at 500/.test(pathCut.text), len: pathCut.data?.items?.length }));
    const pickHit = await bridgeRun({ async evaluate() { return { ok: true, text: '✓ crate', thing: { id: 'crate-1', kind: 'prop' } }; } }, 'inspect', ['pixel', '10,20']);
    const pickMiss = await bridgeRun({ async evaluate() { return { ok: false, text: 'Nothing' }; } }, 'inspect', ['pixel', '10,20']);
    check('inspect pixel: returns thing in data on hit and null on miss',
      pickHit.data?.id === 'crate-1' && pickMiss.data === null,
      JSON.stringify({ hit: pickHit.data, miss: pickMiss.data }));

    // 6. tolerance and limit option validation
    check('options: rejects invalid --tolerance and --limit, accepts --tolerance 0',
      /tolerance/.test(throws(() => options('describe', ['--diff', 'a', '--tolerance', 'abc'])))
      && /tolerance/.test(throws(() => options('describe', ['--diff', 'a', '--tolerance', '-1'])))
      && options('describe', ['--diff', 'a', '--tolerance', '0']).opt.tolerance === 0
      && /--limit/.test(throws(() => options('inspect', ['scene', '--limit', '0'])))
      && /--limit/.test(throws(() => options('inspect', ['scene', '--limit', 'abc'])))
      && options('inspect', ['scene', '--limit', '12']).opt.limit === 12);

    // 7. content-write: --expect=k=v form works
    const game = join(tmp, 'game');
    mkdirSync(join(game, 'content'), { recursive: true });
    writeFileSync(join(game, 'package.json'), '{"name":"g","type":"module","private":true}\n');
    writeFileSync(join(game, 'main.js'), '\n');
    writeFileSync(join(game, 'content/templates.js'), "export default { crate: { model: 'crate' } };\n");
    writeFileSync(join(game, 'content/props.js'), "export default [\n  { id: 'c1', template: 'crate', x: 1, z: 2 },\n];\n");
    const log = console.log; console.log = () => {};
    let rcOk, rcBad;
    try {
      rcBad = await contentMain('set', ['c1', 'x=9', '--expect=x=99', '--dir', game]);
      rcOk = await contentMain('set', ['c1', 'x=9', '--expect=x=1', '--dir', game]);
    } finally { console.log = log; }
    check('content-write: supports --expect=k=v (refuses mismatch, writes match)',
      rcBad === 1 && rcOk === 0 && readFileSync(join(game, 'content/props.js'), 'utf8').includes('x: 9'),
      JSON.stringify({ rcBad, rcOk }));

    // 8. Describe STANDARD & describeText TABLES include 'spatial'
    const { describe } = describeApi({ _modules: new Map() });
    check("Describe.add('spatial', ...) is rejected as a reserved standard section",
      /already taken/.test(throws(() => describe.add('spatial', () => ({})))));
    const dt = describeText({
      time: { real: 1, halted: false, headless: true },
      loading: { done: true, failed: [], warnings: [] },
      player: null,
      camera: { type: 'follow', x: 0, y: 0, z: 0, focus: { x: 0, z: 0 } },
      ui: { windows: [] },
      nearby: [], nearbyRadius: 30,
      modules: [], perf: { drawCalls: 0, triangles: 0 },
      spatial: { groundHolder: null, voidY: -10, waterLevel: 0, waterBodies: 0, ownWater: 0 },
    });
    check('describeText folds spatial into Engine tables instead of a module line',
      /Engine tables .*spatial 5/.test(dt) && !/^spatial:/m.test(dt), dt);

    // 9. pageFns: backend calls describe('renderer'); describe <path> narrows by first segment and avoids double describe on error
    const calls = [];
    const fakePage = {
      evaluate(src, arg) {
        const fakeWin = {
          engine: {
            dev: { state: { applied: true } },
            describe(only) {
              calls.push(only);
              if (only === 'renderer') return { renderer: { backend: 'webgl2' } };
              if (only === 'player') return { player: { x: 3, y: 0, z: 4 } };
              if (only === 'nope') return { unknownSections: ['nope'], sections: ['time', 'player'] };
              return { time: {}, player: { x: 3, y: 0, z: 4 } };
            },
          },
        };
        return new Function('window', `return (${src})(arguments[1]);`)(fakeWin, arg);
      },
    };
    const bk = await ev(fakePage, 'backend', {});
    const px = await ev(fakePage, 'describe', { path: 'player.x' });
    const missErr = await ev(fakePage, 'describe', { path: 'nope' }).then(() => '', e => e.message);
    check("pageFns: backend queries describe('renderer'), path queries first segment once without second full describe on miss",
      bk.backend === 'webgl2' && px === '3' && /top-level keys: time, player/.test(missErr)
      && calls.join(',') === 'renderer,player,nope',
      JSON.stringify({ bk, px, missErr, calls }));

    // 10. catalog core: no (no doc) when metadata.core.params is populated (verify via catalogCommand with core params)
    const { metadata } = await import('threedog/metadata');
    const coreRes = catalogCommand({
      data: { id: 'core', kind: 'core', ops: [], saves: [], params: { canvas: { type: 'object', optional: true }, fov: { type: 'number', default: 55 } }, queries: { describe: null, extra: [], api: [] }, problems: [] },
      ids: [], ops: [],
    }, 'core', {}, ROOT);
    if (metadata.core?.params) {
      check('catalog core: merges core option docs from metadata.core.params with 0 (no doc)',
        !coreRes.text.includes('(no doc)') && coreRes.data.problems.length === 0, coreRes.text);
    } else {
      // Before npm run map regenerates metadata.generated.js, verify metadata.mjs itself generates core.params
      const metaSrc = readFileSync(join(ROOT, 'packages/tools/metadata.mjs'), 'utf8');
      check('metadata.mjs extracts core.params from api/engine.md for catalog core',
        metaSrc.includes("pageOf('engine')") && /data: \{ core,/.test(metaSrc));
    }

    // 11. errorCount / errorsSince(dir, prevCount) fast path and new-error detection
    const elogDir = join(tmp, 'elog');
    mkdirSync(join(elogDir, '.threedog'), { recursive: true });
    check('errorCount: absent log returns 0 and errorsSince returns []', errorCount(elogDir) === 0 && errorsSince(elogDir, 0).length === 0);
    const logPath = join(elogDir, '.threedog/errors.log');
    writeFileSync(logPath, '# log\n[browser warning] 12:00:00\npage| /\npage| mild warn\n\n');
    check('errorCount: warnings do not count as errors', errorCount(elogDir) === 0 && errorsSince(elogDir, 0).length === 0);
    writeFileSync(logPath, '# log\n' + blk('12:00:01', 'first boom'));
    const c1 = errorCount(elogDir);
    writeFileSync(logPath, '# log\n' + blk('12:00:01', 'first boom') + blk('12:00:02', 'second boom [time-interval]'));
    const delta = errorsSince(elogDir, c1);
    check('errorsSince(dir, prevCount): returns only newly arrived errors',
      c1 === 1 && errorCount(elogDir) === 2 && delta.length === 1 && delta[0].code === 'time-interval',
      JSON.stringify({ c1, c2: errorCount(elogDir), delta }));

    // 12. step changeLine + structured data, and single-IPC pressStep / opStep runtime reuse
    let stepCalls = 0;
    const stepRes = await bridgeRun({
      async evaluate(src, arg) {
        stepCalls++;
        return {
          moved: arg.seconds, short: false, state: 'running', text: 'Player (2.0, 0.0)\nRun state: halted',
          before: { player: { x: 0, z: 0 }, vars: { coins: 1 } },
          after: { player: { x: 2, z: 0 }, vars: { coins: 2 } },
          runtime: { ready: true, mode: 'halted', tick: 60, headless: true, blockedBy: [], run: null },
        };
      },
    }, 'step', ['1']);
    const quietStep = await bridgeRun({
      async evaluate(src, arg) {
        return {
          moved: arg.seconds, short: false, state: 'running', text: 'Player (0.0, 0.0)\nRun state: halted',
          before: { vars: { coins: 1 } }, after: { vars: { coins: 1 } },
          runtime: { ready: true, mode: 'halted', tick: 60, headless: true, blockedBy: [], run: null },
        };
      },
    }, 'step', ['1']);
    let pressIpc = 0, opIpc = 0;
    const pressRes = await bridgeRun({
      async evaluate() {
        pressIpc++;
        return { moved: 0.1, short: false, stopped: false, blocked: [], text: 'Pressed interact', before: { vars: { n: 0 } }, after: { vars: { n: 1 } }, runtime: { ready: true, mode: 'halted', tick: 6, headless: true, blockedBy: [], run: null } };
      },
    }, 'press', ['interact']);
    const opRes = await bridgeRun({
      async evaluate() {
        opIpc++;
        return { ok: true, text: '✓ shop.buy', before: { vars: { gold: 10 } }, after: { vars: { gold: 5 } }, runtime: { ready: true, mode: 'halted', tick: 6, headless: true, blockedBy: [], run: null } };
      },
    }, 'op', ['shop.buy', 'n=1']);
    check('step / press / op: 1 IPC with runtime, step prints changeLine only on business change and returns structured data',
      stepCalls === 1 && /Changed: .*coins/.test(stepRes.text) && stepRes.data?.moved === 1 && !!stepRes.data?.changed && stepRes.runtime?.tick === 60
      && !/Changed:/.test(quietStep.text) && quietStep.data?.changed === undefined
      && pressIpc === 1 && /Changed: .*n: 0 -> 1/.test(pressRes.text) && pressRes.runtime?.tick === 6
      && opIpc === 1 && /Changed: .*gold: 10 -> 5/.test(opRes.text) && opRes.runtime?.tick === 6,
      JSON.stringify({ stepText: stepRes.text, quietText: quietStep.text, pressIpc, opIpc }));

    // 13. writeMcpConfigs: Claude Code (.mcp.json), Cursor (.cursor/mcp.json), VS Code (.vscode/mcp.json) + non-destructive merge
    const mcpDir = join(tmp, 'mcp-proj');
    mkdirSync(join(mcpDir, '.vscode'), { recursive: true });
    writeFileSync(join(mcpDir, '.vscode/mcp.json'), JSON.stringify({ servers: { other: { type: 'stdio', command: 'echo' } } }));
    const m1 = writeMcpConfigs(mcpDir, 'node_modules/@threedog/tools/bin/threedog.mjs');
    const claudeCfg = JSON.parse(readFileSync(join(mcpDir, '.mcp.json'), 'utf8'));
    const cursorCfg = JSON.parse(readFileSync(join(mcpDir, '.cursor/mcp.json'), 'utf8'));
    const vscodeCfg = JSON.parse(readFileSync(join(mcpDir, '.vscode/mcp.json'), 'utf8'));
    const m2 = writeMcpConfigs(mcpDir, 'other/bin.mjs');
    const m3 = writeMcpConfigs(mcpDir, 'other/bin.mjs', { force: true });
    check('writeMcpConfigs: generates all 3 agent MCP configs, preserves existing servers, uses VS Code servers+stdio schema, respects force',
      m1.made.length === 3 && claudeCfg.mcpServers?.threedog?.args?.[0] === 'node_modules/@threedog/tools/bin/threedog.mjs'
      && cursorCfg.mcpServers?.threedog?.command === 'node'
      && vscodeCfg.servers?.threedog?.type === 'stdio' && vscodeCfg.servers?.other?.command === 'echo'
      && m2.kept.length === 3 && m3.made.length === 3
      && JSON.parse(readFileSync(join(mcpDir, '.vscode/mcp.json'), 'utf8')).servers.threedog.args[0] === 'other/bin.mjs',
      JSON.stringify({ m1: m1.made.length, m2: m2.kept.length, m3: m3.made.length, vscodeCfg }));

    // 14. default-layer hintProblems accepts post + hud hints once metadata.hints includes them
    const aiText = taskRows(publicItems());
    const simHints = {
      ...metadata.hints,
      post: { use: 'engine.gfx.post.add(pass) with @threedog/post-effects (bloom, ao, lut, outline, dof)' },
      hud: { use: 'engine.hud: marker(target, opts), counter(id, opts), bar(id, opts)' },
    };
    const hp = hintProblems(aiText, simHints, installCalls(metadata.modules));
    check('default-layer: hintProblems returns [] with post and hud hints present', hp.length === 0, hp.join(' | '));

    // 15. metadata + R38: resolves companion *Draw pages, and source JSDoc with 0 warnings
    const terDrawMod = metadata.modules.terrainDraw, dbgMod = metadata.modules.debugPanel, gridsMod = metadata.modules.grids;
    const r38Out = R38.run();
    check('metadata + R38: resolves terrainDraw companion page, grids, and debugPanel source JSDoc with 0 R38 warnings',
      !!terDrawMod?.params?.viewDistance?.desc && !!gridsMod?.params?.previewOpacity?.desc && !!dbgMod?.params?.open?.desc && r38Out.length === 0,
      JSON.stringify({ ter: !!terDrawMod?.params?.viewDistance?.desc, grids: Object.keys(gridsMod?.params ?? {}), dbg: dbgMod?.params?.open, r38: r38Out.length }));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
