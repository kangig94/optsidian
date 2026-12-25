import { UsageError } from '../errors.js';
import { OPTSIDIAN_VERSION } from '../version.js';
import { MCP_TOOL_NAMES } from '../cli/help.js';

export type McpConfig = {
  action: 'serve' | 'register' | 'unregister';
  help: boolean;
  version: boolean;
  vaultPath?: string;
};

export function parseMcpArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): McpConfig {
  let vaultPath = env.OPTSIDIAN_VAULT_PATH ? env.OPTSIDIAN_VAULT_PATH : undefined;
  let help = false;
  let version = false;

  const action = argv[0] === 'register' || argv[0] === 'unregister' ? argv[0] : 'serve';

  for (let index = action === 'serve' ? 0 : 1; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token === '--version') {
      version = true;
      continue;
    }
    if (token === '--vault-path') {
      const value = argv[index + 1];
      if (!value) throw new UsageError('--vault-path requires a value');
      vaultPath = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--vault-path=')) {
      const value = token.slice('--vault-path='.length);
      if (!value) throw new UsageError('--vault-path requires a value');
      vaultPath = value;
      continue;
    }
    throw new UsageError(`Unknown optsidian-mcp argument: ${token}`);
  }

  return { action, help, version, vaultPath };
}

export function mcpHelpText(): string {
  return `optsidian-mcp ${OPTSIDIAN_VERSION}

Usage:
  optsidian-mcp [--version] [--vault-path <path>]   Run the MCP server over stdio
  optsidian-mcp register [--vault-path <path>]      Add the server to the Claude and Codex CLIs
  optsidian-mcp unregister                          Remove it from them and stop the background daemon

Vault resolution:
  --vault-path <path>   Fixed vault root for all mutation tool calls
  OPTSIDIAN_VAULT_PATH Fixed vault root for all mutation tool calls
  OPTSIDIAN_OBSIDIAN_BIN Override native obsidian binary path

Tools:
  ${MCP_TOOL_NAMES.join(', ')}

Detailed CLI help:
  optsidian --help
  optsidian <command> --help
`;
}
