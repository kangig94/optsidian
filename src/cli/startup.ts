import { isMainThread } from 'node:worker_threads';
import { activeVaultPath } from '../native/obsidian.js';
import { parseArgs } from './args.js';

// On Windows, ignore executables in the caller's working directory.
process.env.NoDefaultCurrentDirectoryInExePath = '1';
export const argv = commandFirst(process.argv.slice(2));

// Start native discovery before the CLI loads its command and daemon modules.
// Never carry the path across requests.
function startDiscovery() {
  if (!isMainThread || !['read', 'search'].includes(argv[0]) || process.env.OPTSIDIAN_VAULT_PATH) return;
  const args = parseArgs(argv);
  if (
    args.values.has('vault') ||
    args.values.has('vault-path') ||
    args.flags.has('vault-path') ||
    args.raw.includes('--help') ||
    args.values.get('help') === 'true'
  )
    return;
  return activeVaultPath(process.env);
}

export const activeVault = startDiscovery();

// The native CLI takes `vault=<name>` before the command; accept that order for every command.
function commandFirst(argv: string[]): string[] {
  const at = argv.findIndex((token) => !token.startsWith('vault='));
  return at > 0 ? [argv[at], ...argv.slice(0, at), ...argv.slice(at + 1)] : argv;
}
