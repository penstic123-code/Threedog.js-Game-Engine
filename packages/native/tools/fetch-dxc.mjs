// Downloads the Microsoft.Direct3D.DXC NuGet package (headers + dxcompiler.dll + dxil.dll) into build/dxc. Same source Lucent uses.
import { mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.9.2609.5';
const out = join(dirname(fileURLToPath(import.meta.url)), '../build/dxc');
if (existsSync(join(out, 'build/native/bin/x64/dxcompiler.dll'))) process.exit(0);
mkdirSync(out, { recursive: true });
const zip = join(out, 'dxc.zip');
// 与 fetch-webview2 一样用 curl 带重试和断点续传（本机连 NuGet/GitHub 常断线）
execFileSync('curl.exe', ['-fsSL', '-C', '-', '--retry', '20', '--retry-all-errors', '--retry-delay', '2', '-o', zip, `https://www.nuget.org/api/v2/package/Microsoft.Direct3D.DXC/${VERSION}`], { stdio: 'inherit' });
execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force '${zip}' '${out}'`]);
