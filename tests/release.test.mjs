import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { writeFakeExecutable } from './helpers/fake-executable.mjs';

const cli = path.resolve('dist/optsidian');
const packageVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
const newerVersion = nextPatchVersion(packageVersion);
const NO_PROXY_ENV = {
  HTTPS_PROXY: '',
  https_proxy: '',
  HTTP_PROXY: '',
  http_proxy: '',
  ALL_PROXY: '',
  all_proxy: '',
};

function tempRoot(prefix = 'optsidian-release-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assertPrivateMode(filePath, expectedMode) {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(filePath).mode & 0o777, expectedMode, `${filePath} mode`);
}

function writeStaticCurl(binDir, body) {
  const file = path.join(binDir, 'curl');
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const headerPath = args[args.indexOf("-D") + 1];
const bodyPath = args[args.indexOf("-o") + 1];
fs.writeFileSync(headerPath, "HTTP/1.1 200 OK\\r\\ncontent-length: ${Buffer.byteLength(body)}\\r\\n\\r\\n");
fs.writeFileSync(bodyPath, ${JSON.stringify(body)});
process.exit(0);
`;
  writeFakeExecutable(file, script);
}

function writeCredentialProbeBin(dir, logFile) {
  const binDir = path.join(dir, 'credential-probe-bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const tool of ['gh', 'git']) {
    const file = path.join(binDir, tool);
    const script = `#!${process.execPath}
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    tool: ${JSON.stringify(tool)},
    args: process.argv.slice(2),
    input,
    env: {
      GH_PROMPT_DISABLED: process.env.GH_PROMPT_DISABLED || "",
      GCM_INTERACTIVE: process.env.GCM_INTERACTIVE || "",
      GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT || ""
    }
  }) + "\\n");
  process.exit(1);
});
`;
    writeFakeExecutable(file, script);
  }
  return binDir;
}

function runCliAsync(args, env) {
  return runProcessAsync(process.execPath, [cli, ...args], env);
}

function runProcessAsync(command, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, OPTSIDIAN_NO_UPDATE_CHECK: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({
        status: code,
        signal,
        stdout,
        stderr,
      });
    });
  });
}

async function startReleaseServer(releases, latestTag) {
  const latest = latestTag ?? releases[0].tag;
  let baseUrl = '';
  const requests = [];
  const requestRecords = [];
  const byTag = new Map(releases.map((release) => [release.tag, release]));
  const byAsset = new Map(releases.flatMap((release) => release.assets.map((asset) => [asset.name, asset.filePath])));

  const server = http.createServer((req, res) => {
    try {
      requests.push(req.url);
      requestRecords.push({ url: req.url, authorization: req.headers.authorization });
      if (req.url === '/releases/latest') {
        const release = byTag.get(latest);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(releasePayload(baseUrl, release)));
        return;
      }
      if (req.url && req.url.startsWith('/releases/tags/')) {
        const tag = decodeURIComponent(req.url.slice('/releases/tags/'.length));
        const release = byTag.get(tag);
        if (!release) {
          res.statusCode = 404;
          res.end('missing');
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(releasePayload(baseUrl, release)));
        return;
      }
      if (req.url && req.url.startsWith('/assets/')) {
        const assetName = decodeURIComponent(req.url.slice('/assets/'.length));
        const filePath = byAsset.get(assetName);
        if (!filePath) {
          res.statusCode = 404;
          res.end('missing');
          return;
        }
        res.setHeader('content-type', 'application/octet-stream');
        res.end(fs.readFileSync(filePath));
        return;
      }
      res.statusCode = 404;
      res.end('missing');
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    apiBase: `${baseUrl}/releases`,
    requests,
    requestRecords,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

async function startBodyServer(options = {}) {
  const body = options.body ?? Buffer.from('ok');
  const contentLength = options.contentLength ?? body.length;
  const server = http.createServer((req, res) => {
    if (req.url !== '/body') {
      res.statusCode = 404;
      res.end('missing');
      return;
    }
    res.setHeader('content-type', 'application/octet-stream');
    if (contentLength !== false) {
      res.setHeader('content-length', String(contentLength));
    }
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    url: `${baseUrl}/body`,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

function releasePayload(baseUrl, release) {
  return {
    tag_name: release.tag,
    draft: false,
    prerelease: false,
    assets: release.assets.map((asset) => ({
      name: asset.name,
      browser_download_url: `${baseUrl}/assets/${asset.name}`,
    })),
  };
}

// A tool on PATH that logs its call. On Windows it is a `.cmd` file, as npm and npm-installed CLIs are.
function writeFakeTool(binDir, name, body = '') {
  const script = path.join(binDir, `${name}.cjs`);
  fs.writeFileSync(
    script,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const call = { tool: '${name}', args, githubToken: process.env.GITHUB_TOKEN, ghToken: process.env.GH_TOKEN, ghConfigDir: process.env.GH_CONFIG_DIR };
${body}
fs.appendFileSync(process.env.FAKE_TOOL_LOG, JSON.stringify(call) + '\\n');
`,
  );
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    fs.chmodSync(script, 0o755);
    fs.symlinkSync(script, path.join(binDir, name));
  }
}

// The built package where `npm install -g` puts it, with fake tools and an isolated home.
function installedCopy(tools) {
  const dir = tempRoot();
  const prefix = path.join(dir, 'npm prefix & co');
  const packageRoot = path.join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules', 'optsidian');
  fs.cpSync(path.resolve('dist'), path.join(packageRoot, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), '{"type":"module"}\n');
  if (process.platform === 'win32') fs.writeFileSync(path.join(prefix, 'optsidian.cmd'), '');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  for (const [name, body] of Object.entries(tools)) writeFakeTool(binDir, name, body);
  const log = path.join(dir, 'tools.log');
  const { Path, PATH, ...inherited } = process.env;
  const env = {
    ...inherited,
    ...NO_PROXY_ENV,
    PATH: binDir,
    FAKE_TOOL_LOG: log,
    GITHUB_TOKEN: 'secret',
    GH_TOKEN: 'secret',
    OPTSIDIAN_NO_UPDATE_CHECK: '1',
    OPTSIDIAN_VAULT_PATH: '',
    XDG_CACHE_HOME: path.join(dir, 'cache'),
    XDG_CONFIG_HOME: path.join(dir, 'config'),
    OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: path.join(dir, 'daemon'),
    OPTSIDIAN_SEARCH_DAEMON_IDLE_MS: '20000',
    OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER: 'deterministic-hash',
  };
  return {
    dir,
    prefix,
    env,
    mcp: path.join(packageRoot, 'dist', 'optsidian-mcp'),
    run: (args, extraEnv, cwd) =>
      runProcessAsync(
        process.execPath,
        [path.join(packageRoot, 'dist', 'optsidian'), ...args],
        { ...env, ...extraEnv },
        cwd,
      ),
    runMcp: (args) =>
      runProcessAsync(process.execPath, [path.join(packageRoot, 'dist', 'optsidian-mcp'), ...args], env),
    toolCalls: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
  };
}

async function serveRelease(dir, version, assetNames = ['optsidian.tgz', 'attestation.json']) {
  const tag = `v${version}`;
  const assets = assetNames.map((name) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, `${name} of ${tag}`);
    return { name, filePath };
  });
  return startReleaseServer([{ tag, assets }], tag);
}

const RECORD_PACKAGE = `call.package = fs.readFileSync(args.find((arg) => arg.endsWith('optsidian.tgz')), 'utf8');`;

test('update verifies the attestation without GitHub credentials, then lets npm replace this copy', async () => {
  const copy = installedCopy({ gh: RECORD_PACKAGE, npm: RECORD_PACKAGE });
  const server = await serveRelease(copy.dir, newerVersion);
  try {
    const result = await copy.run(['update'], { OPTSIDIAN_RELEASE_API_BASE: server.apiBase });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Updated Optsidian to v${newerVersion}`));
    const [gh, npm, ...rest] = copy.toolCalls();
    assert.deepEqual(rest, []);
    assert.deepEqual([gh.tool, npm.tool], ['gh', 'npm']);
    assert.deepEqual(gh.args.slice(0, 2), ['attestation', 'verify']);
    assert.equal(gh.args[gh.args.indexOf('--repo') + 1], 'kangig94/optsidian');
    assert.equal(gh.args[gh.args.indexOf('--signer-workflow') + 1], 'kangig94/optsidian/.github/workflows/release.yml');
    assert.ok(gh.args.includes('--deny-self-hosted-runners'));
    assert.equal(gh.args[gh.args.indexOf('--bundle') + 1], path.join(path.dirname(gh.args[2]), 'attestation.json'));
    assert.equal(gh.ghConfigDir, path.dirname(gh.args[2]), 'a directory without a GitHub login');
    assert.equal(gh.githubToken, undefined);
    assert.equal(gh.ghToken, undefined);
    assert.deepEqual(npm.args, ['install', '--global', '--prefix', copy.prefix, gh.args[2]]);
    assert.equal(npm.package, `optsidian.tgz of v${newerVersion}`);
    assert.equal(npm.package, gh.package);
    assert.ok(server.requestRecords.every((request) => request.authorization === undefined));
    assert.equal(fs.existsSync(path.dirname(npm.args.at(-1))), false, 'the download is removed');
  } finally {
    await server.close();
  }
});

test('update installs nothing unless the attestation verifies', async () => {
  const failing = "console.error('no matching attestation'); process.exitCode = 1;";
  const cases = [
    { tools: { gh: failing, npm: '' }, error: /attestation verification failed .*no matching attestation/ },
    { tools: { npm: '' }, error: /GitHub CLI \(gh\) is required/ },
    { tools: { gh: '', npm: '' }, assets: ['optsidian.tgz'], error: /does not contain asset attestation\.json/ },
  ];
  for (const { tools, assets, error } of cases) {
    const copy = installedCopy(tools);
    const server = await serveRelease(copy.dir, newerVersion, assets);
    try {
      const result = await copy.run(['update'], { OPTSIDIAN_RELEASE_API_BASE: server.apiBase });
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
      assert.equal(
        copy.toolCalls().some((call) => call.tool === 'npm'),
        false,
      );
    } finally {
      await server.close();
    }
  }
});

test('update never runs a gh or npm that lies in the working directory', async () => {
  const copy = installedCopy({});
  const repository = path.join(copy.dir, 'cloned repository');
  fs.mkdirSync(repository);
  for (const name of ['gh', 'npm']) writeFakeTool(repository, name);
  const server = await serveRelease(copy.dir, newerVersion);
  try {
    const result = await copy.run(['update'], { OPTSIDIAN_RELEASE_API_BASE: server.apiBase }, repository);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /GitHub CLI \(gh\) is required/);
    assert.deepEqual(copy.toolCalls(), []);
  } finally {
    await server.close();
  }
});

test('update stops the running search daemon before npm replaces its files', async () => {
  const recordDaemon = `try { process.kill(Number(process.env.FAKE_DAEMON_PID), 0); call.daemonAlive = true; } catch { call.daemonAlive = false; }`;
  const copy = installedCopy({ gh: recordDaemon, npm: recordDaemon });
  const server = await serveRelease(copy.dir, newerVersion);
  try {
    const status = await copy.run(['index', 'status', `vault-path=${copy.dir}`, 'format=json']);
    assert.equal(status.status, 0, status.stderr);
    const pid = /"pid":\s*(\d+)/.exec(status.stdout)?.[1];
    assert.ok(pid, status.stdout);

    const result = await copy.run(['update'], { OPTSIDIAN_RELEASE_API_BASE: server.apiBase, FAKE_DAEMON_PID: pid });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      copy.toolCalls().map((call) => [call.tool, call.daemonAlive]),
      [
        ['gh', true],
        ['npm', false],
      ],
    );
  } finally {
    await server.close();
  }
});

test('update reports an npm failure and leaves a source checkout alone', async () => {
  const copy = installedCopy({ gh: '', npm: "console.error('EACCES'); process.exitCode = 1;" });
  const server = await serveRelease(copy.dir, newerVersion);
  const env = { OPTSIDIAN_RELEASE_API_BASE: server.apiBase };
  try {
    const failed = await copy.run(['update'], env);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /npm could not install the update: EACCES/);

    const checkout = await runCliAsync(['update'], { ...copy.env, ...env });
    assert.equal(checkout.status, 1);
    assert.match(checkout.stderr, /was not installed with "npm install -g"/);
  } finally {
    await server.close();
  }
});

test('update version=<tag> installs that release even when it is older', async () => {
  const copy = installedCopy({ gh: '', npm: RECORD_PACKAGE });
  const server = await serveRelease(copy.dir, '0.0.1');
  try {
    const result = await copy.run(['update', 'version=v0.0.1'], { OPTSIDIAN_RELEASE_API_BASE: server.apiBase });

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Updated Optsidian to v0\.0\.1/);
    assert.equal(copy.toolCalls().at(-1).package, 'optsidian.tgz of v0.0.1');
    assert.ok(server.requests.includes('/releases/tags/v0.0.1'));
  } finally {
    await server.close();
  }
});

test(
  "Windows: update refuses a copy in a project's own node_modules",
  { skip: process.platform !== 'win32' },
  async () => {
    const copy = installedCopy({ gh: '', npm: '' });
    fs.rmSync(path.join(copy.prefix, 'optsidian.cmd'));

    const result = await copy.run(['update']);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /was not installed with "npm install -g"/);
    assert.deepEqual(copy.toolCalls(), []);
  },
);

test('update keeps a current or newer copy, and update check only reports', async () => {
  const copy = installedCopy({ gh: '', npm: '' });
  for (const [version, state] of [
    [packageVersion, 'current'],
    ['0.0.1', 'current'],
    [newerVersion, 'available'],
  ]) {
    const server = await serveRelease(copy.dir, version);
    const env = { OPTSIDIAN_RELEASE_API_BASE: server.apiBase };
    try {
      const check = await copy.run(['update', 'check'], env);
      assert.equal(check.stdout, `current: ${packageVersion}\nlatest: v${version}\nupdate: ${state}\n`);
      if (state === 'current') {
        const update = await copy.run(['update'], env);
        assert.equal(update.stdout, 'Optsidian is up to date.\n');
      }
    } finally {
      await server.close();
    }
  }
  assert.deepEqual(copy.toolCalls(), []);
});

test('register gives each installed MCP client a command that needs no shell, and unregister removes it', async () => {
  const copy = installedCopy({ claude: '' });
  const vault = path.join(copy.dir, 'My Vault & 100% notes');
  fs.mkdirSync(vault);

  const registered = await copy.runMcp(['register', '--vault-path', vault]);
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(registered.stdout, 'claude: registered\ncodex: skipped, not installed\n');
  const unregistered = await copy.runMcp(['unregister']);
  assert.equal(unregistered.status, 0, unregistered.stderr);

  const remove = ['mcp', 'remove', 'optsidian', '-s', 'user'];
  assert.deepEqual(
    copy.toolCalls().map((call) => call.args),
    [
      remove,
      ['mcp', 'add', 'optsidian', '-s', 'user', '--', 'node', copy.mcp, '--vault-path', fs.realpathSync.native(vault)],
      remove,
    ],
  );
});

test('register reports a client that refused the server', async () => {
  const copy = installedCopy({
    claude: "if (args[1] === 'add') { console.error('no config'); process.exitCode = 1; }",
  });

  const result = await copy.runMcp(['register']);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'claude: failed: no config\ncodex: skipped, not installed\n');
});

test('unregister reports a client that refused, and still exits with an error', async () => {
  const copy = installedCopy({ claude: "console.error('no config'); process.exitCode = 1;" });

  const result = await copy.runMcp(['unregister']);

  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'claude: failed: no config\ncodex: skipped, not installed\n');
});

test('optsidian bundle exposes hidden search-daemon dispatch without a third public bin', () => {
  const result = spawnSync(process.execPath, [cli, '__search-daemon', '--print-info'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const info = JSON.parse(result.stdout);
  assert.equal(info.protocolVersion, 5);
  assert.match(info.socketPath, /optsidian-search-daemon-v5-/);
  assert.equal('querySocketPath' in info, false);
  assert.equal('controlSocketPath' in info, false);
  const packageJson = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
  assert.deepEqual(Object.keys(packageJson.bin).sort(), ['optsidian', 'optsidian-mcp']);
});

test('automatic update notice compares versions only and caches release lookups', async () => {
  const dir = tempRoot();
  const release = { tag: `v${newerVersion}`, version: newerVersion, assets: [] };
  const server = await startReleaseServer([release], release.tag);
  const home = path.join(dir, 'home');
  const cache = path.join(dir, 'cache');
  const env = {
    ...NO_PROXY_ENV,
    HOME: home,
    XDG_CACHE_HOME: cache,
    OPTSIDIAN_RELEASE_API_BASE: server.apiBase,
    OPTSIDIAN_NO_UPDATE_CHECK: '0',
    OPTSIDIAN_UPDATE_CHECK_TIMEOUT_MS: '1000',
  };

  try {
    const first = await runCliAsync(['config', 'path'], env);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, new RegExp(`Optsidian v${newerVersion.replace(/\./g, '\\.')} is available`));
    assert.match(first.stderr, /Run `optsidian update`\./);
    assert.equal(server.requests.filter((url) => url === '/releases/latest').length, 1);

    const statePath = path.join(cache, 'optsidian', 'update-check.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(state.targetVersion, newerVersion);
    assert.equal(state.targetTag, `v${newerVersion}`);
    assert.equal(typeof state.lastNotifiedAt, 'string');
    assertPrivateMode(path.join(cache, 'optsidian'), 0o700);
    assertPrivateMode(statePath, 0o600);

    const second = await runCliAsync(['config', 'path'], env);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(second.stderr, '');
    assert.equal(server.requests.filter((url) => url === '/releases/latest').length, 1);

    state.lastNotifiedAt = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const third = await runCliAsync(['config', 'path'], env);
    assert.equal(third.status, 0, third.stderr);
    assert.match(third.stderr, new RegExp(`Optsidian v${newerVersion.replace(/\./g, '\\.')} is available`));
    assert.equal(server.requests.filter((url) => url === '/releases/latest').length, 1);

    const afterReminder = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    afterReminder.lastAttemptAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    afterReminder.lastNotifiedAt = new Date().toISOString();
    fs.writeFileSync(statePath, `${JSON.stringify(afterReminder, null, 2)}\n`);

    const fourth = await runCliAsync(['config', 'path'], env);
    assert.equal(fourth.status, 0, fourth.stderr);
    assert.equal(fourth.stderr, '');
    assert.equal(server.requests.filter((url) => url === '/releases/latest').length, 2);
  } finally {
    await server.close();
  }
});

test('automatic update notice skips failed lookups and still caches the attempt', async () => {
  const dir = tempRoot();
  const home = path.join(dir, 'home');
  const cache = path.join(dir, 'cache');
  const env = {
    ...NO_PROXY_ENV,
    HOME: home,
    XDG_CACHE_HOME: cache,
    OPTSIDIAN_RELEASE_API_BASE: 'http://127.0.0.1:1/releases',
    OPTSIDIAN_NO_UPDATE_CHECK: '0',
    OPTSIDIAN_UPDATE_CHECK_TIMEOUT_MS: '100',
  };

  const first = await runCliAsync(['config', 'path'], env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr, '');

  const statePath = path.join(cache, 'optsidian', 'update-check.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(typeof state.lastAttemptAt, 'string');
  assert.equal(typeof state.lastError, 'string');

  const second = await runCliAsync(['config', 'path'], env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
});

test('a release lookup gives up on time when the server never answers the connection', async () => {
  const { fetchRelease } = await import('../src/update/release.ts');
  // Reserved for documentation (RFC 5737): no host answers there.
  const env = { ...NO_PROXY_ENV, OPTSIDIAN_RELEASE_API_BASE: 'http://192.0.2.1/releases' };
  const started = Date.now();

  await assert.rejects(fetchRelease({ env, timeoutMs: 100 }));

  assert.ok(Date.now() - started < 5000);
});

test('automatic update notice reports private state write failures as diagnostics', async () => {
  if (process.platform === 'win32') return;
  const { maybeCheckForUpdateNotice } = await import('../src/update/notice.ts');
  const dir = tempRoot();
  const home = path.join(dir, 'home');
  const cache = path.join(dir, 'cache');
  const realState = path.join(dir, 'real-state');
  fs.mkdirSync(cache, { recursive: true });
  fs.mkdirSync(realState, { recursive: true });
  fs.symlinkSync(realState, path.join(cache, 'optsidian'), 'dir');
  const diagnostics = [];

  const notice = await maybeCheckForUpdateNotice({
    env: {
      ...NO_PROXY_ENV,
      HOME: home,
      XDG_CACHE_HOME: cache,
      OPTSIDIAN_RELEASE_API_BASE: 'http://127.0.0.1:1/releases',
      OPTSIDIAN_NO_UPDATE_CHECK: '0',
      OPTSIDIAN_UPDATE_CHECK_TIMEOUT_MS: '100',
    },
    diagnostic: (message) => diagnostics.push(message),
  });

  assert.equal(notice, undefined);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /Cannot save Optsidian update notice state/);
  assert.match(diagnostics[0], /must not be a symlink/);
});

test('network requests reject direct responses over the byte cap', async () => {
  const { DEFAULT_HTTP_RESPONSE_MAX_BYTES } = await import('../src/limits.ts');
  const { requestBuffer } = await import('../src/net/github.ts');
  const server = await startBodyServer({ body: Buffer.from('abcd') });

  try {
    assert.equal(DEFAULT_HTTP_RESPONSE_MAX_BYTES, 50 * 1024 * 1024);
    await assert.rejects(
      () => requestBuffer(server.url, { ...NO_PROXY_ENV }, { maxBytes: 3, sendAuth: false }),
      /exceeded 3B limit \(4B\)/,
    );
  } finally {
    await server.close();
  }
});

test('network requests reject direct streamed responses over the byte cap', async () => {
  const { requestBuffer } = await import('../src/net/github.ts');
  const server = await startBodyServer({ body: Buffer.from('abcd'), contentLength: false });

  try {
    await assert.rejects(
      () => requestBuffer(server.url, { ...NO_PROXY_ENV }, { maxBytes: 3, sendAuth: false }),
      /exceeded 3B limit \(4B\)/,
    );
  } finally {
    await server.close();
  }
});

test('network auth token lookup disables interactive credential prompts', async () => {
  const { requestBuffer } = await import('../src/net/github.ts');
  const server = await startBodyServer({ body: Buffer.from('ok') });
  const dir = tempRoot();
  const credentialLog = path.join(dir, 'credentials.log');
  const binDir = writeCredentialProbeBin(dir, credentialLog);

  try {
    const response = await requestBuffer(server.url, {
      ...NO_PROXY_ENV,
      PATH: binDir,
    });
    assert.equal(response.body.toString('utf8'), 'ok');

    const calls = fs
      .readFileSync(credentialLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const ghCall = calls.find((call) => call.tool === 'gh');
    const gitCall = calls.find((call) => call.tool === 'git');
    assert.deepEqual(ghCall.args, ['auth', 'token', '--hostname', new URL(server.url).host]);
    assert.deepEqual(gitCall.args, ['credential', 'fill']);
    assert.match(gitCall.input, new RegExp(`host=${new URL(server.url).host}`));
    for (const call of calls) {
      assert.equal(call.env.GH_PROMPT_DISABLED, '1');
      assert.equal(call.env.GCM_INTERACTIVE, 'Never');
      assert.equal(call.env.GIT_TERMINAL_PROMPT, '0');
    }
  } finally {
    await server.close();
  }
});

test('network requests reject curl fallback responses over the byte cap', async () => {
  const { requestBuffer } = await import('../src/net/github.ts');
  const dir = tempRoot();
  const binDir = path.join(dir, 'network-cap-curl-bin');
  fs.mkdirSync(binDir, { recursive: true });
  writeStaticCurl(binDir, 'abcd');

  await assert.rejects(
    () =>
      requestBuffer(
        'https://example.test/body',
        {
          PATH: binDir,
          HTTPS_PROXY: 'http://127.0.0.1:9',
        },
        { maxBytes: 3, sendAuth: false },
      ),
    /exceeded 3B limit \(4B\)/,
  );
});

test('a proxied download explains that it needs curl', async () => {
  const { downloadFile } = await import('../src/net/github.ts');
  const dir = tempRoot();
  const target = path.join(dir, 'asset');

  await assert.rejects(
    downloadFile(
      'https://example.test/asset',
      target,
      { PATH: dir, HTTPS_PROXY: 'http://127.0.0.1:9' },
      { sendAuth: false },
    ),
    /curl is not available/,
  );
  assert.equal(fs.existsSync(target), false);
});

function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`Invalid package version: ${version}`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}
