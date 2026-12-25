import path from 'node:path';

/** A listenable address private to `dir`: a socket file, or on Windows a named pipe. */
export function ipcAddress(dir, name) {
  return process.platform === 'win32' ? `\\\\.\\pipe\\${path.basename(dir)}-${name}` : path.join(dir, name);
}
