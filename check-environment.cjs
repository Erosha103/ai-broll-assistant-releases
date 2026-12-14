"use strict";
// Read-only preflight. No server start, model calls, credential reads or downloads.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveCodexExecutable, windowsRuntimeCompatibility } = require('./helper/codex-app-server');
const checks = [];
function add(name, ok, detail) { checks.push({ name, ok, detail }); }
function version(name, executable, args, valid = () => true) {
  try {
    const output = execFileSync(executable, args, { encoding: 'utf8', timeout: 10000,
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 128 * 1024 }).trim().split(/\r?\n/)[0];
    add(name, valid(output), output);
  } catch (_) { add(name, false, 'Missing or could not run. See docs/INSTALL-WINDOWS.md.'); }
}
add('Windows', process.platform === 'win32', process.platform);
const nativeWindowsSupported = process.platform === 'win32' && windowsRuntimeCompatibility().supported;
add('Codex runtime selection', nativeWindowsSupported,
  nativeWindowsSupported ? 'Native Windows App Server over stdio. Use Check Codex to verify a session without a local execution environment.'
    : 'This package targets Windows 10 22H2 or Windows 11. See docs/WINDOWS-COMPATIBILITY.md.');
add('Node', Number(process.versions.node.split('.')[0]) >= 20, process.version);
version('Python for speech', process.env.AIBROLL_PYTHON || path.join(__dirname, 'helper', '.venv', 'Scripts', 'python.exe'), ['--version'],
  value => /^Python 3\.(10|11|12|13)\./.test(value));
version('FFmpeg', process.env.AIBROLL_FFMPEG || 'ffmpeg', ['-version']);
version('FFprobe', process.env.AIBROLL_FFPROBE || 'ffprobe', ['-version']);
try { version('Codex CLI', resolveCodexExecutable().path, ['--version']); }
catch (_) { add('Codex CLI', false, 'Check the Codex executable path used by the installed Helper.'); }
const chrome = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find(file => fs.existsSync(file));
add('Chrome for Web B-roll', Boolean(chrome), chrome ? 'System installation found.' : 'Supported system Chrome path not found.');
add('CEP manifest', fs.existsSync(path.join(__dirname, 'extension', 'AI-BRoll-Assistant', 'CSXS', 'manifest.xml')), 'File presence only. Check the AEFT range and exact After Effects version separately.');
for (const check of checks) console.log(`${check.ok ? 'OK' : 'MISSING'} | ${check.name}: ${check.detail}`);
console.log('Not checked: account access, runtime isolation, model weights, Magnific credits, AE/capture execution.');
console.log('No account data was read. No model/API request was sent.');
process.exitCode = checks.every(check => check.ok) ? 0 : 1;
