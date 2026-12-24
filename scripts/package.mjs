#!/usr/bin/env node
// Builds the copy of the app that is shared with customers, from the last build in dist:
//
//   release/EduCore-Offline/             the folder a customer extracts
//     EduCore.cmd                        double-click to open the app (launcher/EduCore.cmd)
//     README.html                        how to run it, in Arabic (launcher/README.html)
//     app/                               the built app (dist/EduCore-Offline/browser)
//     launcher/server.ps1                serves app/ on this computer and opens its window
//   release/EduCore-Offline-<date>.zip   the same folder, zipped, ready to send
//
// The copy holds the app's files only, never anyone's data: each computer keeps its data in the
// browser profile the launcher opens, so every customer starts with an empty centre.
//
//   npm run package             builds the app, then runs this
//   node scripts/package.mjs    this alone, from the existing build

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const build = join(root, 'dist', 'EduCore-Offline');
const app = join(build, 'browser');
const release = join(root, 'release');
const name = 'EduCore-Offline';
const target = join(release, name);

function fail(message) {
  console.error(message);
  process.exit(1);
}

for (const file of ['index.html', 'ngsw.json', 'sqlite3.wasm', '_headers']) {
  if (!existsSync(join(app, file))) {
    fail(`No complete build in ${app} (${file} is missing). Run "npm run package".`);
  }
}

const read = (file) => readFileSync(join(root, file), 'utf8').replace(/^\uFEFF/, '');
const crlf = (text) => text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
const bom = '\uFEFF';

// Which build this is: the day, and the commit ("+" when the tree had changes not committed).
const now = new Date();
const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
  .map((n) => String(n).padStart(2, '0'))
  .join('-');
let commit = '';
try {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  commit = git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? '+' : '');
} catch {
  // Not a git checkout: the day alone names the build.
}
const version = commit ? `${day} ${commit}` : day;

rmSync(target, { recursive: true, force: true });
mkdirSync(join(target, 'launcher'), { recursive: true });
cpSync(app, join(target, 'app'), { recursive: true });
const licenses = join(build, '3rdpartylicenses.txt');
if (existsSync(licenses)) {
  cpSync(licenses, join(target, 'app', '3rdpartylicenses.txt'));
}

// The Windows files get Windows line ends. cmd.exe reads its file in the console's code page, so
// EduCore.cmd stays plain ASCII; the script and the page are UTF-8 with a byte order mark, which
// Windows PowerShell 5.1 needs to read the Arabic messages.
const launcherCmd = read('launcher/EduCore.cmd');
if (/[^\x00-\x7f]/.test(launcherCmd)) {
  fail('launcher/EduCore.cmd must be plain ASCII.');
}
writeFileSync(join(target, 'EduCore.cmd'), crlf(launcherCmd), 'ascii');
writeFileSync(join(target, 'launcher', 'server.ps1'), bom + crlf(read('launcher/server.ps1')));
const readme = read('launcher/README.html');
if (!/\{\{\s*version\s*\}\}/.test(readme)) {
  fail('launcher/README.html has no {{ version }} placeholder.');
}
writeFileSync(
  join(target, 'README.html'),
  bom + crlf(readme.replace(/\{\{\s*version\s*\}\}/, version)),
);

// Nothing that could hold someone's data or a secret goes out with the copy.
const files = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else {
      files.push(full);
    }
  }
};
walk(target);
const forbidden = files.filter((f) =>
  ['.sqlite3', '.sqlite', '.db', '.pem', '.key', '.env'].includes(extname(f).toLowerCase()),
);
if (forbidden.length) {
  fail(
    `Refusing to package data or key files:\n${forbidden.map((f) => relative(target, f)).join('\n')}`,
  );
}

const zip = join(release, `${name}-${day}.zip`);
rmSync(zip, { force: true });
// Windows' own tar.exe (bsdtar) writes ZIP files; Git's GNU tar on the PATH does not.
const windowsTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
if (process.platform === 'win32' && existsSync(windowsTar)) {
  execFileSync(windowsTar, ['-a', '-c', '-f', zip, '-C', release, name], { stdio: 'inherit' });
} else {
  execFileSync('zip', ['-r', '-q', zip, name], { cwd: release, stdio: 'inherit' });
}

const sha256 = createHash('sha256').update(readFileSync(zip)).digest('hex');
console.log(`Version: ${version}`);
console.log(`Folder:  ${target} (${files.length} files)`);
console.log(`ZIP:     ${zip} (${(statSync(zip).size / 1024 / 1024).toFixed(1)} MB)`);
console.log(`SHA-256: ${sha256}`);
