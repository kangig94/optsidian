import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Renaming onto a path is how optsidian publishes a file or directory atomically. Windows refuses
// while another process (Obsidian, a reader, a virus scanner) briefly holds the target open, so
// those sharing errors are retried for a short, bounded time. A rename that still fails leaves both
// paths untouched and throws.
const SHARING_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const MAX_ATTEMPTS = 100;
const RETRY_DELAY_MS = 5;

/**
 * `assertReplaceable` runs before every attempt, so a wait cannot hide a change to the target. A change
 * that lands during the rename itself, a millisecond or two, is still lost: no platform offers a
 * rename that also compares contents.
 */
export function replaceByRenameSync(from: string, to: string, assertReplaceable?: () => void): void {
  retryWhileShared(() => {
    assertReplaceable?.();
    fs.renameSync(from, to);
  });
}

/** Deletes a file under the same sharing rules; `assertRemovable` also runs before every attempt. */
export function removeFileSync(filePath: string, assertRemovable?: () => void): void {
  retryWhileShared(() => {
    assertRemovable?.();
    fs.unlinkSync(filePath);
  });
}

function retryWhileShared(action: () => void): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      action();
      return;
    } catch (error) {
      if (!shouldRetry(error, attempt)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_DELAY_MS);
    }
  }
}

/** For async callers: waiting must not block this process from closing its own reads of the target. */
export async function replaceByRename(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      if (!shouldRetry(error, attempt)) throw error;
      await delay(RETRY_DELAY_MS);
    }
  }
}

function shouldRetry(error: unknown, attempt: number): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return process.platform === 'win32' && attempt < MAX_ATTEMPTS && code !== undefined && SHARING_ERROR_CODES.has(code);
}
