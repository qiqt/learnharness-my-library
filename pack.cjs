'use strict';
// Packages the plugin files, README, and sample screenshots for installation.
// Usage: node pack.cjs [output.zip]
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = __dirname;
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'manifest.json'), 'utf8'));
const outZip = path.resolve(process.argv[2] || path.join(root, `my-library-v${manifest.version}.zip`));
const stageRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mylib-pack-'));
const pluginCopy = path.join(stageRoot, 'my-library');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'data' || entry.name === '__pycache__' || entry.name.startsWith('.')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

try {
  copyDir(path.join(root, 'dist'), path.join(pluginCopy, 'dist'));
  if (fs.existsSync(path.join(root, 'README.md'))) {
    fs.copyFileSync(path.join(root, 'README.md'), path.join(pluginCopy, 'README.md'));
  }
  const screenshots = path.join('docs', 'screenshots');
  copyDir(path.join(root, screenshots), path.join(pluginCopy, screenshots));
  const zip = path.join(stageRoot, 'package.zip');
  // LearnHarness's catalog requires forward slashes even for ZIPs made on Windows.
  const archive = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'bsdtar', [
    '--format=zip', '-cf', zip, '-C', stageRoot, path.basename(pluginCopy),
  ], { encoding: 'utf8' });
  if (archive.error) throw archive.error;
  if (archive.status !== 0) throw new Error(archive.stderr || 'Could not create ZIP');
  fs.copyFileSync(zip, outZip);
  const sizeMb = (fs.statSync(outZip).size / (1024 * 1024)).toFixed(2);
  console.log(`Packed ${outZip} (${sizeMb} MB)`);
} finally {
  fs.rmSync(stageRoot, { recursive: true, force: true });
}
