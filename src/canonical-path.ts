import fs from 'node:fs';
import path from 'node:path';

/**
 * The one spelling of an existing path. Windows paths ignore case, and only the native call returns
 * the stored spelling; without it `C:\Vault` and `c:\vault` would be two vaults.
 */
export function canonicalPath(existingPath: string): string {
  try {
    return fs.realpathSync.native(existingPath);
  } catch {
    // Some virtual drives (RAM disks, encrypted volumes) cannot answer the native call.
    return fs.realpathSync(existingPath);
  }
}

/** The same for a path that may not exist: then it is only made absolute. */
export function canonicalPathOrResolved(input: string): string {
  const resolved = path.resolve(input);
  try {
    return canonicalPath(resolved);
  } catch {
    return resolved;
  }
}
