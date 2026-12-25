import fs from 'node:fs';
import path from 'node:path';
import { UsageError } from '../errors.js';
import { replaceByRenameSync } from '../replace-by-rename.js';

/** `expected` is what the caller last saw at the path: its text, `null` for no file, or undefined for anything. */
export function atomicWriteFile(filePath: string, contents: string, expected?: string | null): void {
  publishFile(
    filePath,
    (tmp) => {
      fs.writeFileSync(tmp, contents, 'utf8');
    },
    () => {
      if (expected === null) assertAbsent(filePath);
      else if (expected !== undefined) assertUnchanged(filePath, expected);
    },
  );
}

/** Copies contents, never a link: a link renamed over the file it names would destroy that file. */
export function atomicCopyFile(sourcePath: string, filePath: string, overwrite: boolean): void {
  publishFile(
    filePath,
    (tmp) => {
      fs.copyFileSync(sourcePath, tmp);
    },
    () => {
      if (!overwrite) assertAbsent(filePath);
    },
  );
}

export function assertUnchanged(filePath: string, expected: string): void {
  if (fs.readFileSync(filePath, 'utf8') !== expected) {
    throw new UsageError(`File changed while it was being updated; read it again and retry: ${filePath}`);
  }
}

function assertAbsent(filePath: string): void {
  if (fs.existsSync(filePath)) throw new UsageError(`Refusing to overwrite existing path: ${filePath}`);
}

function publishFile(filePath: string, fill: (tmp: string) => void, assertReplaceable: () => void): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(
    path.dirname(filePath),
    `.optsidian-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fill(tmp);
    replaceByRenameSync(tmp, filePath, assertReplaceable);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup only.
    }
    throw error;
  }
}
