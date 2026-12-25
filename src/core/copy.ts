import fs from 'node:fs';
import path from 'node:path';
import { UsageError } from '../errors.js';
import { isInsideDirectory, resolveVaultPath, vaultRelative, type SafePath } from './path.js';
import type { CopyParams, MutationResult } from './types.js';
import { atomicCopyFile } from './write-file.js';

export function copyVaultPath(vaultRoot: string, params: CopyParams): MutationResult {
  const source = resolveVaultPath(vaultRoot, params.from, { mustExist: true });
  const dest = resolveVaultPath(vaultRoot, params.to);
  const sourceStat = fs.statSync(source.abs);
  const destExists = fs.existsSync(dest.abs);
  if (destExists && !params.overwrite) {
    throw new UsageError(`Refusing to overwrite existing path: ${dest.rel}`);
  }
  if (sourceStat.isDirectory() && !params.recursive) {
    throw new UsageError('copy requires recursive for directories');
  }
  if (sourceStat.isDirectory() && isInsideDirectory(source.abs, dest.abs)) {
    throw new UsageError('copy cannot copy a directory into itself');
  }
  if (sourceStat.isDirectory()) {
    const entries = planDirectoryCopy(vaultRoot, source, dest);
    if (!params.dryRun) {
      fs.mkdirSync(dest.abs, { recursive: true });
      for (const entry of entries) {
        if (entry.isDirectory) fs.mkdirSync(entry.to, { recursive: true });
        else atomicCopyFile(entry.from, entry.to, Boolean(params.overwrite));
      }
    }
  } else if (!params.dryRun) {
    atomicCopyFile(source.abs, dest.abs, Boolean(params.overwrite));
  }
  return {
    ok: true,
    command: 'copy',
    dryRun: Boolean(params.dryRun),
    changes: [{ code: destExists ? 'M' : 'A', path: dest.rel, from: source.rel }],
  };
}

type PlannedCopy = { from: string; to: string; isDirectory: boolean };

/**
 * Checks the whole tree before anything is written. A link in the source could bring in a file from
 * outside the vault, and a link in the destination could lead out of it.
 */
function planDirectoryCopy(vaultRoot: string, source: SafePath, dest: SafePath): PlannedCopy[] {
  return fs.readdirSync(source.abs, { recursive: true, withFileTypes: true }).map((entry) => {
    const from = path.join(entry.parentPath, entry.name);
    if (!entry.isFile() && !entry.isDirectory()) {
      throw new UsageError(`copy supports only files and directories, not links: ${vaultRelative(vaultRoot, from)}`);
    }
    const to = resolveVaultPath(vaultRoot, path.join(dest.abs, path.relative(source.abs, from))).abs;
    return { from, to, isDirectory: entry.isDirectory() };
  });
}
