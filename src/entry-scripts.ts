import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Every process optsidian starts runs a file located beside the running module. Nothing here looks
// at the working directory: whoever created that folder would choose the code that runs.
const runningModule = new URL(import.meta.url);
const fromSource = runningModule.pathname.endsWith('.ts');

/** The CLI, which also hosts the search daemon and its workers. */
export function cliEntryScript(): string {
  if (fromSource) return fileURLToPath(new URL('./cli.ts', runningModule));
  // Bundled, the running module is the CLI itself unless it is the MCP server installed beside it.
  const runsMcpServer = path.basename(fileURLToPath(runningModule)).startsWith('optsidian-mcp');
  return fileURLToPath(runsMcpServer ? new URL('optsidian', runningModule) : runningModule);
}

export function mcpEntryScript(): string {
  return fileURLToPath(new URL(fromSource ? './mcp.ts' : 'optsidian-mcp', runningModule));
}

export function vectorProcessEntryScript(): string {
  const script = `./daemon/vector-store/process-entry.${fromSource ? 'ts' : 'js'}`;
  return fileURLToPath(new URL(script, runningModule));
}

/** Node flags needed to run `script`; TypeScript sources load through this install's own tsx. */
export function scriptExecArgv(script: string): string[] {
  return script.endsWith('.ts') ? ['--import', import.meta.resolve('tsx')] : [];
}
