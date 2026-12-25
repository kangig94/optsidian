import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stopSearchDaemon } from '../../daemon/client.js';
import { UsageError } from '../../errors.js';
import { downloadVerifiedPackage, installPackage, installedPrefix } from '../../update/installer.js';
import { compareVersions, fetchRelease } from '../../update/release.js';
import { OPTSIDIAN_VERSION } from '../../version.js';
import { getValue, type ParsedArgs } from '../args.js';

export async function runUpdate(args: ParsedArgs): Promise<void> {
  const action = args.positionals[0];
  const version = getValue(args, 'version');
  if (action === undefined) {
    process.stdout.write(await update(version, process.env));
    return;
  }
  if (action !== 'check') throw new UsageError('update action must be check or version=<tag>');
  if (version !== undefined) {
    throw new UsageError('update check does not accept version=; use optsidian update version=<tag>');
  }
  process.stdout.write(await check(process.env));
}

async function check(env: NodeJS.ProcessEnv): Promise<string> {
  const latest = await fetchRelease({ env });
  const state = compareVersions(OPTSIDIAN_VERSION, latest.version) < 0 ? 'available' : 'current';
  return `current: ${OPTSIDIAN_VERSION}\nlatest: ${latest.tag}\nupdate: ${state}\n`;
}

async function update(version: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  const prefix = installedPrefix();
  const release = await fetchRelease({ tag: version, env });
  const difference = compareVersions(OPTSIDIAN_VERSION, release.version);
  // Without an explicit version, never go back to an older release.
  if (difference === 0 || (version === undefined && difference > 0)) return 'Optsidian is up to date.\n';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian-update-'));
  try {
    const packagePath = await downloadVerifiedPackage(release, dir, env);
    // A running daemon starts its workers from the files npm is about to replace.
    await stopSearchDaemon(env);
    installPackage(packagePath, prefix, env);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return `Updated Optsidian to ${release.tag}. Reconnect MCP clients to use it.\n`;
}
