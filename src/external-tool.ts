import os from 'node:os';
import spawn from 'cross-spawn';

export type ToolResult = { ok: true } | { ok: false; missing: boolean; message: string };

/**
 * Runs a command the user installed. On Windows many of those are `.cmd` files, which only cmd.exe
 * can start; cross-spawn escapes every argument for it. It also looks in the working directory before
 * PATH, so the command runs from the home directory, where no vault or repository can plant one.
 */
export function runExternalTool(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): ToolResult {
  const result = spawn.sync(command, args, { cwd: os.homedir(), encoding: 'utf8', env, windowsHide: true });
  if (result.error) {
    const missing = (result.error as NodeJS.ErrnoException).code === 'ENOENT';
    return { ok: false, missing, message: missing ? `${command} was not found on PATH` : result.error.message };
  }
  if (result.status === 0) return { ok: true };
  const output = (result.stderr || result.stdout).trim();
  return { ok: false, missing: false, message: output || `${command} exited with status ${result.status}` };
}
