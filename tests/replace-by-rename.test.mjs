import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { removeFileSync, replaceByRename } from '../src/replace-by-rename.ts';
import { atomicWriteFile } from '../src/core/write-file.ts';

const sharingLocksExist = process.platform === 'win32';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian-replace-'));
}

test('a save waits out a reader that holds the target open', async () => {
  const root = tempRoot();
  const source = path.join(root, 'next.md');
  const target = path.join(root, 'note.md');
  fs.writeFileSync(source, 'new');
  fs.writeFileSync(target, 'old');
  const reader = fs.openSync(target, 'r');
  // Timers fire in expiry order, so the reader lets go before the retries run out.
  setTimeout(() => fs.closeSync(reader), 20);

  await replaceByRename(source, target);

  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
});

test(
  'a save blocked for good keeps the original, removes its temp file, and throws',
  {
    skip: !sharingLocksExist,
  },
  () => {
    const root = tempRoot();
    const target = path.join(root, 'note.md');
    fs.writeFileSync(target, 'old');
    const reader = fs.openSync(target, 'r');
    try {
      assert.throws(() => atomicWriteFile(target, 'new'), { code: 'EPERM', syscall: 'rename' });
    } finally {
      fs.closeSync(reader);
    }

    assert.equal(fs.readFileSync(target, 'utf8'), 'old');
    assert.deepEqual(fs.readdirSync(root), ['note.md']);
  },
);

test('a deletion waits out a program that holds the file', { skip: !sharingLocksExist }, () => {
  const target = path.join(tempRoot(), 'note.md');
  fs.writeFileSync(target, 'old');
  let blockedAttempts = 3;

  // Node itself always shares deletion, so the refusal of a program that does not is simulated.
  removeFileSync(target, () => {
    if (blockedAttempts-- > 0) throw Object.assign(new Error('held open'), { code: 'EBUSY' });
  });

  assert.equal(fs.existsSync(target), false);
});

test('a save onto an unreplaceable target leaves no temp file behind', () => {
  const root = tempRoot();
  const target = path.join(root, 'folder');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.md'), 'keep');

  assert.throws(() => atomicWriteFile(target, 'new'), { syscall: 'rename' });

  assert.deepEqual(fs.readdirSync(root), ['folder']);
  assert.deepEqual(fs.readdirSync(target), ['keep.md']);
});

test('a save never overwrites a change made after the note was read', () => {
  const root = tempRoot();
  const target = path.join(root, 'note.md');
  fs.writeFileSync(target, 'typed by the user');

  assert.throws(() => atomicWriteFile(target, 'computed from old', 'old'), /File changed while it was being updated/);

  assert.equal(fs.readFileSync(target, 'utf8'), 'typed by the user');
  assert.deepEqual(fs.readdirSync(root), ['note.md']);
});

test('a save meant for a new note never replaces one that appeared meanwhile', () => {
  const target = path.join(tempRoot(), 'note.md');
  fs.writeFileSync(target, 'typed by the user');

  assert.throws(() => atomicWriteFile(target, 'new note', null), /Refusing to overwrite existing path/);

  assert.equal(fs.readFileSync(target, 'utf8'), 'typed by the user');
});

// Another process has to hold the note, because a waiting save blocks this one.
async function holdOpenBriefly(target, flags, whileOpen = '') {
  const holder = spawn(process.execPath, [
    '-e',
    `const fs = require('node:fs');
     const fd = fs.openSync(process.argv[1], '${flags}');
     console.log('open');
     setTimeout(() => { ${whileOpen} setTimeout(() => fs.closeSync(fd), 30); }, 15);`,
    target,
  ]);
  await once(holder.stdout, 'data');
}

test('a note save waits out another process that is reading the note', { skip: !sharingLocksExist }, async () => {
  const target = path.join(tempRoot(), 'note.md');
  fs.writeFileSync(target, 'old');
  await holdOpenBriefly(target, 'r');

  atomicWriteFile(target, 'new', 'old');

  assert.equal(fs.readFileSync(target, 'utf8'), 'new');
});

test('a note save that waits for another writer keeps what it saved', { skip: !sharingLocksExist }, async () => {
  const target = path.join(tempRoot(), 'note.md');
  fs.writeFileSync(target, 'old');
  await holdOpenBriefly(target, 'r+', "fs.writeSync(fd, 'typed by the user');");

  assert.throws(() => atomicWriteFile(target, 'computed from old', 'old'), /File changed while it was being updated/);

  assert.equal(fs.readFileSync(target, 'utf8'), 'typed by the user');
});
