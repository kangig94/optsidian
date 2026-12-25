import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import spawn from 'cross-spawn';

function run(command, args, options = {}) {
  const result = spawn.sync(command, args, { encoding: 'utf8', ...options });
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test('the packed release installs, runs from any folder, and uninstalls with npm', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian package '));
  const prefix = path.join(dir, 'prefix');
  const windows = process.platform === 'win32';
  const bin = windows ? prefix : path.join(prefix, 'bin');
  const packageRoot = path.join(prefix, windows ? '' : 'lib', 'node_modules', 'optsidian');
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  // Packs the build that is there: building again would delete `dist` under tests that run beside this one.
  run('npm', ['pack', '--ignore-scripts', '--pack-destination', dir]);

  run('npm', ['install', '--global', '--prefix', prefix, path.join(dir, `optsidian-${version}.tgz`)], { cwd: dir });

  for (const command of ['optsidian', 'optsidian-mcp']) {
    assert.equal(run(path.join(bin, command), ['--version'], { cwd: dir }).trim(), version);
  }
  assert.ok(fs.existsSync(path.join(packageRoot, 'dist', 'daemon', 'vector-store', 'process-entry.js')));
  assert.equal(fs.existsSync(path.join(packageRoot, 'node_modules')), false);

  run('npm', ['uninstall', '--global', '--prefix', prefix, 'optsidian'], { cwd: dir });
  assert.equal(fs.existsSync(packageRoot), false);
});
