import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { writeFakeExecutable } from './helpers/fake-executable.mjs';

const mcpBin = path.resolve('dist/optsidian-mcp');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian-mcp-'));
}

function tempVault() {
  const vault = path.join(tempRoot(), 'vault');
  fs.mkdirSync(vault, { recursive: true });
  return vault;
}

async function startLatestReleaseServer(tag = 'v9.9.9') {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tag_name: tag, draft: false, assets: [] }));
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    apiBase: `http://127.0.0.1:${address.port}/releases`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

function payload(result) {
  assert.equal(typeof result.structuredContent, 'object');
  return result.structuredContent;
}

function strippedGuiEnv(overrides = {}) {
  return {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    LANG: process.env.LANG || 'en_US.UTF-8',
    LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
    ...overrides,
  };
}

function mcpProcessEnv(overrides = {}) {
  return {
    ...process.env,
    XDG_CACHE_HOME: path.join(tempRoot(), 'cache'),
    OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: path.join(tempRoot(), 'daemon'),
    OPTSIDIAN_NO_UPDATE_CHECK: '1',
    // The server boots a search daemon that outlives it; let that daemon exit soon after the test.
    OPTSIDIAN_SEARCH_DAEMON_IDLE_MS: '1000',
    ...overrides,
  };
}

function startFakeObsidianHost(dir, guiEnv) {
  const host = path.join(dir, 'obsidian-host.cjs');
  fs.writeFileSync(host, 'setInterval(() => {}, 1000);\\n');
  return spawn(process.execPath, [host], {
    stdio: 'ignore',
    env: strippedGuiEnv(guiEnv),
  });
}

function waitForProcessEnv(pid, expectedEnv) {
  if (!pid || process.platform !== 'linux') return false;
  const deadline = Date.now() + 200;
  while (true) {
    try {
      const entries = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return Object.entries(expectedEnv).every(([key, value]) => entries.includes(`${key}=${value}`));
    } catch (error) {
      if (error?.code !== 'ENOENT') return false;
      if (Date.now() >= deadline) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function makeFakeObsidian(dir) {
  const fake = path.join(dir, 'obsidian-fake.cjs');
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_OBSIDIAN_LOG) fs.appendFileSync(process.env.FAKE_OBSIDIAN_LOG, JSON.stringify(args) + "\\n");
if (process.env.FAKE_REQUIRE_OBSIDIAN_GUI === "1") {
  const required = {
    DISPLAY: process.env.FAKE_EXPECT_DISPLAY,
    DBUS_SESSION_BUS_ADDRESS: process.env.FAKE_EXPECT_DBUS,
    XDG_RUNTIME_DIR: process.env.FAKE_EXPECT_XDG
  };
  for (const [key, value] of Object.entries(required)) {
    if ((value && process.env[key] !== value) || (!value && !process.env[key])) {
      console.error("The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.");
      process.exit(7);
    }
  }
}
if (args[0] === "help") {
  console.log(\`Obsidian CLI

Commands:
  files                 List files
  links                 List outgoing links
  version               Show version
  dev:console           Show captured console messages\`);
  process.exit(0);
}
// Like the real CLI, honour vault= only before the command, and report an unknown name on stdout.
const vault = args[0]?.startsWith("vault=") ? args[0].slice("vault=".length) : undefined;
const command = vault === undefined ? args : args.slice(1);
if (command[0] === "vault" && command[1] === "info=path") {
  console.log(vault === "Missing" ? "Vault not found." : process.env.FAKE_VAULT);
  process.exit(0);
}
console.error("unexpected args: " + args.join(" "));
process.exit(9);
`;
  return writeFakeExecutable(fake, script);
}

function makeFailingObsidian(dir) {
  const fake = path.join(dir, 'obsidian-failing.cjs');
  const script = `#!/usr/bin/env node
console.error("Obsidian is not running");
process.exit(7);
`;
  return writeFakeExecutable(fake, script);
}

function makeSwitchingObsidian(dir, stateFile) {
  const fake = path.join(dir, 'obsidian-switching.cjs');
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "help") {
  console.log(\`Obsidian CLI

Commands:
  files                 List files
  links                 List outgoing links
  version               Show version
  dev:console           Show captured console messages\`);
  process.exit(0);
}
if (args[0] === "vault" && args[1] === "info=path") {
  if (!fs.existsSync(${JSON.stringify(stateFile)})) {
    console.error("Obsidian is not running");
    process.exit(7);
  }
  const activeVault = fs.readFileSync(${JSON.stringify(stateFile)}, "utf8").trim();
  if (!activeVault) {
    console.error("Obsidian is not running");
    process.exit(7);
  }
  console.log(activeVault);
  process.exit(0);
}
console.error("unexpected args: " + args.join(" "));
process.exit(9);
`;
  return writeFakeExecutable(fake, script);
}

test('mcp command_map and write handlers preserve routing, preference guidance, and raw JSON payloads', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeFakeObsidian(dir);
  const previousBin = process.env.OPTSIDIAN_OBSIDIAN_BIN;
  const previousVault = process.env.FAKE_VAULT;
  process.env.OPTSIDIAN_OBSIDIAN_BIN = fake;
  process.env.FAKE_VAULT = vault;
  const { createToolHandlers } = await import('../src/mcp/tools.ts');
  try {
    const tools = createToolHandlers(() => vault);
    const commandMap = tools.command_map({});
    const raw = [
      'literal $HOME',
      'subshell $(echo hacked)',
      'backticks `uname -a`',
      '```bash',
      'echo "$HOME" && echo $(whoami)',
      '```',
      '',
    ].join('\n');

    assert.deepEqual(payload(commandMap).routing.cliOnly, [
      'read',
      'search',
      'similarity',
      'grep',
      'index',
      'config',
      'copy',
      'mkdir',
      'open-gui',
      'update',
      'frontmatter',
      'plugin:install',
    ]);
    assert.deepEqual(payload(commandMap).routing.mcpTools, [
      'command_map',
      'command_run',
      'write',
      'edit',
      'apply_patch',
    ]);
    assert.deepEqual(payload(commandMap).routing.nativeCommands, ['files', 'links', 'version', 'dev:console']);
    assert.equal(payload(commandMap).routing.nativeCommandsError, undefined);
    assert.match(payload(commandMap).preference.rule, /Prefer Optsidian for Obsidian vault work/);
    assert.match(
      payload(commandMap).preference.reason,
      /keeps routing consistent and avoids shell expansion and quoting bugs/i,
    );

    const result = tools.write({ path: 'raw.md', content: raw });
    assert.equal(payload(result).ok, true);
    assert.equal(fs.readFileSync(path.join(vault, 'raw.md'), 'utf8'), raw);
  } finally {
    if (previousBin === undefined) delete process.env.OPTSIDIAN_OBSIDIAN_BIN;
    else process.env.OPTSIDIAN_OBSIDIAN_BIN = previousBin;
    if (previousVault === undefined) delete process.env.FAKE_VAULT;
    else process.env.FAKE_VAULT = previousVault;
  }
});

test('mcp command_map annotation is open-world and read-only', async () => {
  const registrations = [];
  const { registerOptsidianTools } = await import('../src/mcp/tools.ts');
  registerOptsidianTools(
    {
      registerTool(name, config, handler) {
        registrations.push({ name, config, handler });
      },
    },
    () => tempVault(),
  );

  const commandMap = registrations.find((registration) => registration.name === 'command_map');
  assert.ok(commandMap);
  assert.equal(commandMap.config.annotations.readOnlyHint, true);
  assert.equal(commandMap.config.annotations.destructiveHint, false);
  assert.equal(commandMap.config.annotations.idempotentHint, true);
  assert.equal(commandMap.config.annotations.openWorldHint, true);
});

test('mcp edit uses flat fields and validates selector count', async () => {
  const vault = tempVault();
  const { createToolHandlers } = await import('../src/mcp/tools.ts');
  const tools = createToolHandlers(() => vault);
  tools.write({ path: 'note.md', content: 'alpha\nbeta\n' });

  let result = await tools.edit({ path: 'note.md', replace: 'alpha', with: 'literal $(date)' });
  assert.equal(payload(result).command, 'edit');
  assert.equal(fs.readFileSync(path.join(vault, 'note.md'), 'utf8'), 'literal $(date)\nbeta\n');

  result = await tools.edit({ path: 'note.md', replace: 'beta', line: 2, with: 'x' });
  assert.equal(result.isError, true);
  assert.equal(payload(result).errorType, 'usage');
  assert.match(payload(result).message, /exactly one/);
});

test('mcp apply_patch returns structured results', async () => {
  const vault = tempVault();
  const { createToolHandlers } = await import('../src/mcp/tools.ts');
  const tools = createToolHandlers(() => vault);

  const result = tools.apply_patch({
    patch: '*** Begin Patch\n*** Add File: patch.md\n+$HOME\n+`pwd`\n*** End Patch\n',
  });
  assert.equal(payload(result).command, 'apply_patch');
  assert.equal(fs.readFileSync(path.join(vault, 'patch.md'), 'utf8'), '$HOME\n`pwd`\n');
});

test('mcp warm hook runs after vault mutations', async () => {
  const vault = tempVault();
  const events = [];
  const { createToolHandlers } = await import('../src/mcp/tools.ts');
  const tools = createToolHandlers(
    () => {
      events.push('resolve');
      return vault;
    },
    () => {
      events.push(fs.existsSync(path.join(vault, 'note.md')) ? 'after-write' : 'before-write');
    },
  );

  tools.command_map({});
  assert.deepEqual(events, []);
  tools.write({ path: 'note.md', content: 'ok\n' });
  assert.deepEqual(events, ['resolve', 'after-write']);
});

test('mcp config and native vault resolution use fake obsidian', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const log = path.join(dir, 'obsidian.log');
  const fake = makeFakeObsidian(dir);
  const env = { ...process.env, OPTSIDIAN_OBSIDIAN_BIN: fake, FAKE_VAULT: vault, FAKE_OBSIDIAN_LOG: log };
  const { parseMcpArgs } = await import('../src/mcp/config.ts');
  const { resolveObsidianVaultRoot, resolveObsidianVaultRootWithFallback } = await import('../src/native/obsidian.ts');

  assert.deepEqual(parseMcpArgs([], { ...env, OPTSIDIAN_VAULT: 'EnvVault' }), {
    action: 'serve',
    help: false,
    version: false,
    vaultPath: undefined,
  });
  assert.deepEqual(parseMcpArgs(['--vault-path', vault], env), {
    action: 'serve',
    help: false,
    version: false,
    vaultPath: vault,
  });
  assert.throws(() => parseMcpArgs(['--vault', 'Work'], env), /Unknown optsidian-mcp argument: --vault/);
  assert.throws(() => parseMcpArgs(['--vault=Work'], env), /Unknown optsidian-mcp argument: --vault=Work/);
  assert.equal(resolveObsidianVaultRoot({ vault: 'Work', env }), vault);
  assert.equal(
    resolveObsidianVaultRootWithFallback({ vault: 'Work', fallbackPath: path.join(dir, 'missing'), env }),
    vault,
  );
  const calls = fs
    .readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(calls.at(-1), ['vault=Work', 'vault', 'info=path']);
  assert.throws(() => resolveObsidianVaultRoot({ vault: 'Missing', env }), /Obsidian vault not found: Missing/);
});

test('mcp fixed vault path is used when native resolve fails', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeFailingObsidian(dir);
  const env = { ...process.env, OPTSIDIAN_OBSIDIAN_BIN: fake };
  const { resolveObsidianVaultRootWithFallback } = await import('../src/native/obsidian.ts');

  assert.equal(resolveObsidianVaultRootWithFallback({ fallbackPath: vault, env }), fs.realpathSync(vault));
  assert.throws(
    () => resolveObsidianVaultRootWithFallback({ fallbackPath: path.join(dir, 'missing'), env }),
    /Vault path does not exist/,
  );
});

test('optsidian-mcp help is available outside protocol mode', () => {
  const result = spawnSync(process.execPath, [mcpBin, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /optsidian-mcp/);
  assert.match(result.stdout, /command_map/);
  assert.doesNotMatch(result.stdout, /frontmatter_read/);
  assert.doesNotMatch(result.stdout, /search/);
  assert.doesNotMatch(result.stdout, /frontmatter_remove/);
});

test('optsidian-mcp version flag reports package version', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  const result = spawnSync(process.execPath, [mcpBin, '--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), packageJson.version);
});

test('optsidian-mcp serves tools over stdio protocol', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeFakeObsidian(dir);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
      FAKE_VAULT: vault,
      XDG_CACHE_HOME: cache,
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
      'apply_patch',
      'command_map',
      'command_run',
      'edit',
      'write',
    ]);

    const commandMap = await client.callTool({
      name: 'command_map',
      arguments: {},
    });
    assert.deepEqual(commandMap.structuredContent?.routing?.cliOnly, [
      'read',
      'search',
      'similarity',
      'grep',
      'index',
      'config',
      'copy',
      'mkdir',
      'open-gui',
      'update',
      'frontmatter',
      'plugin:install',
    ]);
    assert.deepEqual(commandMap.structuredContent?.routing?.mcpTools, [
      'command_map',
      'command_run',
      'write',
      'edit',
      'apply_patch',
    ]);
    assert.deepEqual(commandMap.structuredContent?.routing?.nativeCommands, [
      'files',
      'links',
      'version',
      'dev:console',
    ]);
    assert.equal(commandMap.structuredContent?.routing?.nativeCommandsError, undefined);
    assert.match(String(commandMap.structuredContent?.preference?.rule), /Prefer Optsidian for Obsidian vault work/);
    assert.match(
      String(commandMap.structuredContent?.preference?.reason),
      /keeps routing consistent and avoids shell expansion and quoting bugs/i,
    );
    assert.equal(commandMap.structuredContent?.help?.command, 'optsidian <command> --help');
    assert.equal(commandMap.structuredContent?.help?.nativeCommand, 'optsidian <native-command> [args]');

    const write = await client.callTool({
      name: 'write',
      arguments: {
        path: 'protocol.md',
        content: '---\ntitle: Protocol\nTags: [mcp]\n---\n# Protocol\n\nhello $HOME\n',
      },
    });
    assert.equal(write.structuredContent?.command, 'write');

    const edit = await client.callTool({
      name: 'edit',
      arguments: { path: 'protocol.md', replace: 'hello $HOME', with: 'done' },
    });
    assert.equal(edit.structuredContent?.command, 'edit');

    const patch = await client.callTool({
      name: 'apply_patch',
      arguments: { patch: '*** Begin Patch\n*** Add File: patch.md\n+patched\n*** End Patch\n' },
    });
    assert.equal(patch.structuredContent?.command, 'apply_patch');
    assert.match(fs.readFileSync(path.join(vault, 'protocol.md'), 'utf8'), /done/);
    assert.equal(fs.readFileSync(path.join(vault, 'patch.md'), 'utf8'), 'patched\n');
  } finally {
    await client.close();
  }
});

test('mcp command_run surfaces automatic update notices in captured stderr', async () => {
  const dir = tempRoot();
  const cache = path.join(dir, 'cache');
  const home = path.join(dir, 'home');
  const release = await startLatestReleaseServer();
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      HOME: home,
      XDG_CACHE_HOME: cache,
      OPTSIDIAN_RELEASE_API_BASE: release.apiBase,
      OPTSIDIAN_NO_UPDATE_CHECK: '0',
      HTTPS_PROXY: '',
      https_proxy: '',
      HTTP_PROXY: '',
      http_proxy: '',
      ALL_PROXY: '',
      all_proxy: '',
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-update-notice-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const first = await client.callTool({
      name: 'command_run',
      arguments: { command: 'config', args: ['path'] },
    });
    assert.equal(first.structuredContent?.ok, true);
    assert.match(String(first.structuredContent?.stderr), /Optsidian v9\.9\.9 is available/);
    assert.match(String(first.structuredContent?.stderr), /Run `optsidian update`\./);
    assert.equal(release.requests.filter((url) => url === '/releases/latest').length, 1);

    const second = await client.callTool({
      name: 'command_run',
      arguments: { command: 'config', args: ['path'] },
    });
    assert.equal(second.structuredContent?.ok, true);
    assert.equal(second.structuredContent?.stderr, '');
    assert.equal(release.requests.filter((url) => url === '/releases/latest').length, 1);
  } finally {
    await client.close();
    await release.close();
  }
});

test('optsidian-mcp recovers GUI env from a running Obsidian process when the child env is stripped', async (t) => {
  if (process.env.CI) {
    t.skip('real /proc sibling environment recovery is covered by unit tests and is not stable on CI runners');
    return;
  }
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeFakeObsidian(dir);
  const guiEnv = {
    DISPLAY: ':optsidian-mcp-test',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/optsidian-mcp-bus',
    XDG_RUNTIME_DIR: '/tmp/optsidian-mcp-runtime',
  };
  const host = startFakeObsidianHost(dir, guiEnv);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');

  try {
    if (!waitForProcessEnv(host.pid, guiEnv)) {
      t.skip('process environment is not observable through /proc on this runner');
      return;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpBin],
      cwd: path.resolve('.'),
      env: strippedGuiEnv({
        OPTSIDIAN_OBSIDIAN_BIN: fake,
        FAKE_VAULT: vault,
        FAKE_REQUIRE_OBSIDIAN_GUI: '1',
      }),
      stderr: 'pipe',
    });
    const client = new Client({ name: 'optsidian-mcp-stripped-env-test', version: '1.0.0' });

    await client.connect(transport);
    try {
      const commandMap = await client.callTool({
        name: 'command_map',
        arguments: {},
      });
      assert.deepEqual(commandMap.structuredContent?.routing?.nativeCommands, [
        'files',
        'links',
        'version',
        'dev:console',
      ]);

      const write = await client.callTool({
        name: 'write',
        arguments: { path: 'recovered.md', content: 'ok\n' },
      });
      assert.equal(write.structuredContent?.command, 'write');
      assert.equal(fs.readFileSync(path.join(vault, 'recovered.md'), 'utf8'), 'ok\n');
    } finally {
      await client.close();
    }
  } finally {
    host.kill('SIGTERM');
  }
});

test('optsidian-mcp stdio starts with a fixed vault path when native is unavailable', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeFailingObsidian(dir);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
      OPTSIDIAN_VAULT_PATH: vault,
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-fallback-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const write = await client.callTool({
      name: 'write',
      arguments: { path: 'fallback.md', content: 'works\n' },
    });
    assert.equal(write.structuredContent?.command, 'write');
    assert.equal(fs.readFileSync(path.join(vault, 'fallback.md'), 'utf8'), 'works\n');
  } finally {
    await client.close();
  }
});

test('optsidian-mcp recovers in the same session once native vault resolution becomes available', async () => {
  const dir = tempRoot();
  const vault = path.join(dir, 'vault');
  const state = path.join(dir, 'active-vault.txt');
  fs.mkdirSync(vault, { recursive: true });
  const fake = makeSwitchingObsidian(dir, state);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-recovery-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const first = await client.callTool({
      name: 'write',
      arguments: { path: 'late.md', content: 'x\n' },
    });
    assert.equal(first.isError, true);
    assert.equal(first.structuredContent?.errorType, 'runtime');

    const query = payload(
      await client.callTool({ name: 'command_run', arguments: { command: 'read', args: ['path=late.md'] } }),
    );
    const native = spawnSync(process.execPath, [path.resolve('dist/optsidian'), 'read', 'path=late.md'], {
      env: mcpProcessEnv({ OPTSIDIAN_OBSIDIAN_BIN: fake }),
      encoding: 'utf8',
    });
    assert.equal(query.stderr, native.stderr);
    assert.equal(query.exit_code, native.status);
    fs.writeFileSync(state, `${vault}\n`);

    const second = await client.callTool({
      name: 'write',
      arguments: { path: 'late.md', content: 'x\n' },
    });
    assert.equal(second.structuredContent?.command, 'write');
    assert.equal(fs.readFileSync(path.join(vault, 'late.md'), 'utf8'), 'x\n');
  } finally {
    await client.close();
  }
});

test('command_run preserves CLI diagnostics for a missing native executable', async (t) => {
  const env = mcpProcessEnv({ OPTSIDIAN_VAULT_PATH: '', OPTSIDIAN_OBSIDIAN_BIN: path.join(tempRoot(), 'missing') });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'missing-binary-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcpBin], env, stderr: 'pipe' }));
  t.after(() => client.close());
  const actual = payload(
    await client.callTool({ name: 'command_run', arguments: { command: 'read', args: ['path=a.md'] } }),
  );
  const expected = spawnSync(process.execPath, [path.resolve('dist/optsidian'), 'read', 'path=a.md'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(actual.exit_code, 1);
  assert.equal(actual.stderr, expected.stderr);
});

test('command_run handles read and search directly with CLI output and errors', async (t) => {
  const dir = tempRoot();
  const vault = tempVault();
  fs.writeFileSync(path.join(vault, 'item.md'), 'fixtureword\n');
  const guard = path.join(dir, 'guard.cjs');
  fs.writeFileSync(guard, "if (['read', 'search'].includes(process.argv[2])) throw Error('unexpected CLI subprocess')");
  const env = mcpProcessEnv({ OPTSIDIAN_VAULT_PATH: tempVault(), XDG_CONFIG_HOME: dir });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'direct-query-test', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [mcpBin, '--vault-path', vault],
      env: { ...env, NODE_OPTIONS: '--require="' + guard.split(path.sep).join('/') + '"' },
      stderr: 'pipe',
    }),
  );
  t.after(() => client.close());
  for (const [command, ...args] of [
    ['read', 'path=item.md', 'format=json'],
    ['read', 'path=missing.md'],
    ['read', 'vault=', 'path=item.md'],
    ['read', 'vault=Other', 'path=item.md'],
    ['search', 'fixtureword', 'format=json'],
    ['search', 'limit=-1', 'fixtureword'],
    ['search', '--help'],
  ]) {
    const actual = payload(await client.callTool({ name: 'command_run', arguments: { command, args } }));
    const expected = spawnSync(
      process.execPath,
      [path.resolve('dist/optsidian'), command, ...args, 'vault-path=' + vault],
      { env, encoding: 'utf8' },
    );
    assert.equal(actual.exit_code, expected.status, actual.stderr);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
  }
});

test('optsidian-mcp follows the active vault on each tool call when no fixed vault path is configured', async () => {
  const dir = tempRoot();
  const firstVault = path.join(dir, 'vault-a');
  const secondVault = path.join(dir, 'vault-b');
  const state = path.join(dir, 'active-vault.txt');
  fs.mkdirSync(firstVault, { recursive: true });
  fs.mkdirSync(secondVault, { recursive: true });
  fs.writeFileSync(state, `${firstVault}\n`);
  const fake = makeSwitchingObsidian(dir, state);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
    }),
    stderr: 'pipe',
  });
  const read = async () =>
    payload(await client.callTool({ name: 'command_run', arguments: { command: 'read', args: ['path=switch.md'] } }))
      .stdout;
  const client = new Client({ name: 'optsidian-mcp-switch-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const first = await client.callTool({
      name: 'write',
      arguments: { path: 'switch.md', content: 'first\n' },
    });
    assert.equal(first.structuredContent?.command, 'write');
    assert.equal(fs.readFileSync(path.join(firstVault, 'switch.md'), 'utf8'), 'first\n');

    assert.match(await read(), /first/);
    fs.writeFileSync(state, `${secondVault}\n`);

    const second = await client.callTool({
      name: 'write',
      arguments: { path: 'switch.md', content: 'second\n' },
    });
    assert.equal(second.structuredContent?.command, 'write');
    assert.match(await read(), /second/);
    assert.equal(fs.readFileSync(path.join(secondVault, 'switch.md'), 'utf8'), 'second\n');
    assert.equal(fs.readFileSync(path.join(firstVault, 'switch.md'), 'utf8'), 'first\n');
  } finally {
    await client.close();
  }
});

test('optsidian-mcp keeps using the configured vault path when the active vault changes', async () => {
  const dir = tempRoot();
  const fixedVault = path.join(dir, 'fixed-vault');
  const activeVault = path.join(dir, 'active-vault');
  const nextActiveVault = path.join(dir, 'next-active-vault');
  const state = path.join(dir, 'active-vault.txt');
  fs.mkdirSync(fixedVault, { recursive: true });
  fs.mkdirSync(activeVault, { recursive: true });
  fs.mkdirSync(nextActiveVault, { recursive: true });
  fs.writeFileSync(state, `${activeVault}\n`);
  const fake = makeSwitchingObsidian(dir, state);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
      OPTSIDIAN_VAULT_PATH: fixedVault,
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-fixed-vault-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const first = await client.callTool({
      name: 'write',
      arguments: { path: 'fixed.md', content: 'one\n' },
    });
    assert.equal(first.structuredContent?.command, 'write');
    assert.equal(fs.readFileSync(path.join(fixedVault, 'fixed.md'), 'utf8'), 'one\n');

    fs.writeFileSync(state, `${nextActiveVault}\n`);

    const second = await client.callTool({
      name: 'write',
      arguments: { path: 'fixed.md', content: 'two\n', overwrite: true },
    });
    assert.equal(second.structuredContent?.command, 'write');
    assert.equal(fs.readFileSync(path.join(fixedVault, 'fixed.md'), 'utf8'), 'two\n');
    assert.equal(fs.existsSync(path.join(activeVault, 'fixed.md')), false);
    assert.equal(fs.existsSync(path.join(nextActiveVault, 'fixed.md')), false);
  } finally {
    await client.close();
  }
});

test('optsidian-mcp connects without a resolved vault and returns a runtime error on mutation tools', async () => {
  const dir = tempRoot();
  const state = path.join(dir, 'active-vault.txt');
  const fake = makeSwitchingObsidian(dir, state);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: path.resolve('.'),
    env: mcpProcessEnv({
      OPTSIDIAN_OBSIDIAN_BIN: fake,
    }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'optsidian-mcp-no-vault-test', version: '1.0.0' });

  await client.connect(transport);
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
      'apply_patch',
      'command_map',
      'command_run',
      'edit',
      'write',
    ]);

    const commandMap = await client.callTool({
      name: 'command_map',
      arguments: {},
    });
    assert.equal(commandMap.structuredContent?.command, 'command_map');

    const write = await client.callTool({
      name: 'write',
      arguments: { path: 'missing.md', content: 'x\n' },
    });
    assert.equal(write.isError, true);
    assert.equal(write.structuredContent?.ok, false);
    assert.equal(write.structuredContent?.errorType, 'runtime');
    assert.match(String(write.structuredContent?.message), /Vault is not configured for this MCP session/);
    assert.match(String(write.structuredContent?.message), /Launch the Obsidian GUI/);
  } finally {
    await client.close();
  }
});
