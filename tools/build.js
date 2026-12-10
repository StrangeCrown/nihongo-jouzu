#!/usr/bin/env node
/* Build the store package: only what ships goes into dist/.
 *
 *   node tools/build.js
 *
 * Produces dist/nihongo-jouzu-<version>.zip containing manifest.json, icons/
 * and src/ — no node_modules, no test harnesses, no screenshots, no .git.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const version = manifest.version;

const dist = path.join(root, 'dist');
const stage = path.join(dist, `nihongo-jouzu-${version}`);
const zip = path.join(dist, `nihongo-jouzu-${version}.zip`);

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copy(rel) {
  const from = path.join(root, rel);
  if (!fs.existsSync(from)) return;
  fs.cpSync(from, path.join(stage, rel), { recursive: true });
}

// files that must ship
const SHIP = ['manifest.json', 'icons', 'src'];

// sanity: nothing in src/ should be a dev artefact
const BANNED = /\.(md|map|test\.js|spec\.js)$/;

rmrf(stage);
rmrf(zip);
fs.mkdirSync(stage, { recursive: true });

for (const rel of SHIP) copy(rel);

// drop anything accidentally matching dev patterns, and the stale backups
function prune(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) prune(full);
    else if (BANNED.test(entry.name) || /\.1\.\d+\.js$/.test(entry.name)) fs.rmSync(full);
  }
}
prune(stage);

// required files
for (const required of ['manifest.json', 'src/background.js', 'src/content.js', 'src/popup.html']) {
  if (!fs.existsSync(path.join(stage, required))) {
    console.error('missing required file: ' + required);
    process.exit(1);
  }
}

// zip it (PowerShell ships with Windows; zip -r on unix)
try {
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `Compress-Archive -Path '${stage}\\*' -DestinationPath '${zip}' -Force`],
      { stdio: 'inherit' }
    );
  } else {
    execFileSync('zip', ['-rq', zip, '.'], { cwd: stage, stdio: 'inherit' });
  }
} catch (e) {
  console.error('zip step failed:', e.message);
  process.exit(1);
}

// report contents
const listing = [];
(function walk(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), rel + '/');
    else listing.push(`${rel}  ${(fs.statSync(path.join(dir, entry.name)).size / 1024).toFixed(1)} KB`);
  }
})(stage);

console.log(`\nNihongo Jouzu ${version}`);
console.log(`staged ${listing.length} files -> ${path.relative(root, zip)}`);
console.log(listing.join('\n'));
console.log(`\nzip size: ${(fs.statSync(zip).size / 1024 / 1024).toFixed(2)} MB`);