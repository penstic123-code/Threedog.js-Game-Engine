// Downloads the pinned Microsoft.Web.WebView2 NuGet package (headers + WebView2Loader.dll) into build/webview2.
import { mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.2903.40';
const out = join(dirname(fileURLToPath(import.meta.url)), '../build/webview2');
if (existsSync(join(out, 'build/native/include/WebView2.h')) && existsSync(join(out, 'build/native/x64/WebView2Loader.dll'))) {
  process.exit(0);
}
mkdirSync(out, { recursive: true });
const zip = join(out, 'webview2.zip');
const url = `https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${VERSION}`;
// curl.exe respects HTTP_PROXY / HTTPS_PROXY automatically on Windows
execFileSync('curl.exe', ['-fsSL', '-C', '-', '--retry', '20', '--retry-all-errors', '--retry-delay', '2', '-o', zip, url], { stdio: 'inherit' });
execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force '${zip}' '${out}'`], { stdio: 'inherit' });
