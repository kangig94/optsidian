import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let launcher;

/**
 * Writes a Node script and returns the path that spawns it. Windows runs programs, not scripts, so
 * there the path is a small launcher beside the script.
 */
export function writeFakeExecutable(file, source) {
  fs.writeFileSync(file, source);
  fs.chmodSync(file, 0o755);
  if (process.platform !== 'win32') return file;
  launcher ??= compileLauncher();
  const executable = `${path.resolve(file)}.exe`;
  fs.copyFileSync(launcher, executable);
  return executable;
}

// Compiled once per test process with the C# compiler that ships with Windows.
function compileLauncher() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian-fake-launcher-'));
  const nodeInstall = path.join(dir, 'node-install.cs');
  fs.writeFileSync(nodeInstall, `static class NodeInstall { public const string Path = @"${process.execPath}"; }\n`);
  const output = path.join(dir, 'launcher.exe');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('./fake-executable.cs', import.meta.url));
  const result = spawnSync(compiler, ['/nologo', `/out:${output}`, source, nodeInstall], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Cannot compile the fake launcher: ${result.stdout ?? result.error}`);
  return output;
}
