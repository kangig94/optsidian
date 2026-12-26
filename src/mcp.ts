#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RuntimeError, isCliError } from './errors.js';
import { recordVaultAccess } from './core/vault-access.js';
import { createSearchDaemonClient, stopSearchDaemon } from './daemon/client.js';
import { mcpHelpText, parseMcpArgs } from './mcp/config.js';
import { registerMcpServer, unregisterMcpServer } from './mcp/registration.js';
import { createOptsidianMcpServer } from './mcp/server.js';
import { activeVaultPath, resolveObsidianVaultRoot, resolveVaultPathInput } from './native/obsidian.js';
import { OPTSIDIAN_VERSION } from './version.js';

// Windows would otherwise run a `git.exe` or `gh.exe` lying in the working directory before the one on PATH.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

async function main(): Promise<void> {
  const config = parseMcpArgs(process.argv.slice(2));
  if (config.help) {
    process.stdout.write(mcpHelpText());
    return;
  }
  if (config.version) {
    process.stdout.write(`${OPTSIDIAN_VERSION}\n`);
    return;
  }

  if (config.action === 'register') {
    const vaultPath = config.vaultPath ? resolveVaultPathInput(config.vaultPath) : undefined;
    const { report, failed } = registerMcpServer(vaultPath);
    process.stdout.write(report);
    if (failed) process.exitCode = 1;
    return;
  }
  if (config.action === 'unregister') {
    const { report, failed } = unregisterMcpServer();
    process.stdout.write(report);
    if (failed) process.exitCode = 1;
    await stopSearchDaemon();
    return;
  }

  const resolveVaultRoot = createMcpVaultResolver(config);
  const queryVault = config.vaultPath ? resolveVaultRoot : () => activeVaultPath(process.env).then(rememberVaultAccess);
  const server = createOptsidianMcpServer({ resolveVaultRoot, queryVault });
  warmBootSearchDaemon();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function createMcpVaultResolver(config: ReturnType<typeof parseMcpArgs>): () => string {
  return () => {
    if (config.vaultPath) return rememberVaultAccess(resolveVaultPathInput(config.vaultPath));
    try {
      return rememberVaultAccess(resolveObsidianVaultRoot());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new RuntimeError(
        `Vault is not configured for this MCP session. Launch the Obsidian GUI, or configure optsidian-mcp with --vault-path <path> or OPTSIDIAN_VAULT_PATH=<path>. Native resolution failed: ${reason}`,
      );
    }
  };
}

function rememberVaultAccess(vaultRoot: string): string {
  recordVaultAccess(vaultRoot);
  return vaultRoot;
}

function warmBootSearchDaemon(): void {
  void createSearchDaemonClient({ readyTimeoutMs: 1000 })
    .status({ deadlineMs: 1000 })
    .catch(() => {});
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(isCliError(error) ? error.exitCode : 1);
});
