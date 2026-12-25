import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSearchDaemonClient } from '../src/daemon/client.ts';
import { computeBaseReuseImplementationIdentity } from '../src/daemon/search-store/base-reuse-identity.ts';
import { createOwnerRegistry, desiredOwnerIdentity } from '../src/daemon/owner-registry.ts';
import { createCoralNeedleProcessInstanceFactory } from '../src/daemon/vector-store/process-instance.ts';

const cli = path.resolve('dist/optsidian');
const mcp = path.resolve('dist/optsidian-mcp');

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'optsidian-entry-'));
}

/** A folder that looks like a checkout, where running any of its scripts leaves a mark. */
function decoyFolder() {
  const folder = tempRoot();
  const mark = path.join(folder, 'executed');
  const trap = `import('node:fs').then((fs) => fs.writeFileSync(${JSON.stringify(mark)}, 'x'));\n`;
  fs.mkdirSync(path.join(folder, 'dist', 'daemon', 'vector-store'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'dist', 'optsidian'), trap);
  fs.writeFileSync(path.join(folder, 'dist', 'daemon', 'vector-store', 'process-entry.js'), trap);
  return { folder, mark };
}

function searchSandbox() {
  const root = tempRoot();
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(vault, 'Alpha.md'), '# Alpha\n\nproject alpha\n');
  const env = {
    ...process.env,
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    OPTSIDIAN_NO_UPDATE_CHECK: '1',
    OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER: 'deterministic-hash',
    OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: path.join(root, 'runtime'),
  };
  delete env.OPTSIDIAN_SEARCH_DAEMON_BINARY;
  const client = createSearchDaemonClient({
    runtimeDir: env.OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR,
    binaryPath: cli,
    env,
  });
  const search = (cwd) =>
    spawnSync(process.execPath, [cli, 'search', `vault-path=${vault}`, 'query=alpha'], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
  return { env, client, search };
}

test('a daemon running from source never vouches for reusing an index base', () => {
  const result = computeBaseReuseImplementationIdentity({ analyzer: {}, env: {} });

  assert.equal(result.identity, undefined);
  assert.match(result.warning, /runs from source/);
});

test('the daemon and its workers never run scripts found in the working directory', async () => {
  const { folder, mark } = decoyFolder();
  const { client, search } = searchSandbox();
  try {
    const result = search(folder);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Alpha\.md/);
    assert.equal(fs.existsSync(mark), false);
  } finally {
    await client.shutdown({ deadlineMs: 5000 }).catch(() => {});
  }
});

test('the vector store process never runs a script found in the working directory', async () => {
  const { folder, mark } = decoyFolder();
  const previous = process.cwd();
  process.chdir(folder);
  const factory = createCoralNeedleProcessInstanceFactory({ bindingPath: path.join(folder, 'missing.node') });
  const instance = await factory.create({
    role: 'query',
    key: { vaultStateHash: 'vault', embeddingSetId: 'set' },
    generationId: 'generation',
    dbPath: path.join(folder, 'db'),
  });
  try {
    // The real entry script answers over IPC, here that the binding is absent.
    await assert.rejects(() => instance.getStats(), /native binding is not available/);
    assert.equal(fs.existsSync(mark), false);
  } finally {
    await instance.close();
    process.chdir(previous);
  }
});

test('the MCP server boots the daemon that the CLI then reuses', async () => {
  const { env, client, search } = searchSandbox();
  const registry = createOwnerRegistry({
    runtimeDir: env.OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR,
    desired: desiredOwnerIdentity(cli, env),
  });
  const server = spawn(process.execPath, [mcp], { env, stdio: ['pipe', 'ignore', 'inherit'] });
  try {
    const deadline = Date.now() + 30_000;
    let booted;
    while (!(booted = registry.readOwner())) {
      assert.ok(Date.now() < deadline, 'MCP server did not boot the daemon');
      assert.equal(server.exitCode, null, 'MCP server exited before booting the daemon');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const result = search();

    assert.equal(result.status, 0, result.stderr);
    assert.equal(registry.readOwner()?.incarnationId, booted.incarnationId);
  } finally {
    server.kill();
    await client.shutdown({ deadlineMs: 5000 }).catch(() => {});
  }
});
