import { mcpEntryScript } from '../entry-scripts.js';
import { runExternalTool } from '../external-tool.js';

const SERVER_NAME = 'optsidian';
const CLIENTS = [
  { command: 'claude', scope: ['-s', 'user'] },
  { command: 'codex', scope: [] },
];

type RegistrationResult = { report: string; failed: boolean };

export function registerMcpServer(vaultPath: string | undefined): RegistrationResult {
  // `node` by name: the path of the running one can belong to a single shell session or Node version.
  const server = ['node', mcpEntryScript(), ...(vaultPath ? ['--vault-path', vaultPath] : [])];
  return forEachClient('registered', (command, scope) => {
    runExternalTool(command, ['mcp', 'remove', SERVER_NAME, ...scope]);
    return runExternalTool(command, ['mcp', 'add', SERVER_NAME, ...scope, '--', ...server]);
  });
}

export function unregisterMcpServer(): RegistrationResult {
  return forEachClient('unregistered', (command, scope) =>
    runExternalTool(command, ['mcp', 'remove', SERVER_NAME, ...scope]),
  );
}

function forEachClient(
  done: string,
  run: (command: string, scope: string[]) => ReturnType<typeof runExternalTool>,
): RegistrationResult {
  let failed = false;
  const report = CLIENTS.map(({ command, scope }) => {
    const result = run(command, scope);
    if (result.ok) return `${command}: ${done}\n`;
    if (result.missing) return `${command}: skipped, not installed\n`;
    failed = true;
    return `${command}: failed: ${result.message}\n`;
  }).join('');
  return { report, failed };
}
