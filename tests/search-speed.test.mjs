import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { AnalyzerWorkerPool } from '../src/daemon/pools.ts';
import { DaemonSearchStoreService } from '../src/daemon/search-store/service.ts';
import { searchStoreCachePaths } from '../src/daemon/search-store/cache-paths.ts';
import { connectRpc, createRpcServer, reportRpcProgress } from '../src/daemon/transport.ts';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInlineQueryAnalyzer, tokenizeRoutedText } from '../src/core/search/analyzer.ts';
import { buildCanonicalSearchSnapshot, scanBuildDocuments } from '../src/daemon/search-store/builder.ts';
import { ParseCheckpoints } from '../src/daemon/search-store/parse-checkpoints.ts';
import { VaultPublisherRegistry } from '../src/daemon/search-store/publisher.ts';
import { createDaemonSnapshotStore } from '../src/daemon/search-store/snapshot-store.ts';
import {
  packKiwiWords,
  updateKiwiWords,
  kiwiLookup,
  packSnippets,
  snippets,
  verifySnippets,
} from '../src/daemon/search-store/storage-codec.ts';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lexical-speed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  fs.mkdirSync(vault);
  const file = path.join(vault, 'a.md');
  fs.writeFileSync(file, 'alpha');
  return { root, vault, file };
}

test('a completed parse batch resumes only for the same content and analyzer', (t) => {
  const { root, vault, file } = fixture(t);
  const cache = new Map();
  const scan = () => scanBuildDocuments(vault, cache);
  const batch = ['a.md'];
  const initial = scan().documents[0];
  assert.equal(scan().documents[0], initial);
  const analyzerIdentity = { name: 'test', version: '1' };
  const result = { analyzerIdentity, documents: [{ path: 'a.md', contentHash: initial.contentHash }] };
  const dir = path.join(root, 'resume');
  const checkpoints = (identity = analyzerIdentity, artifact = 'a') =>
    new ParseCheckpoints(dir, scan(), identity, 4, { ngram: false }, artifact);
  checkpoints().write(batch, result);
  assert.deepEqual(checkpoints().read(batch), result);
  assert.equal(checkpoints(analyzerIdentity, 'b').read(batch), undefined);
  assert.equal(checkpoints({ ...analyzerIdentity, version: '2' }).read(batch), undefined);
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'interrupted');
  assert.equal(checkpoints().read(batch), undefined);
  checkpoints().write(batch, result);
  fs.writeFileSync(file, 'omega');
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal(checkpoints().read(batch), undefined);
});

test('the requesting pool rebuilds while readers pin the previous edition over the byte cap', async (t) => {
  const { root, vault, file } = fixture(t);
  const publisherRegistry = new VaultPublisherRegistry();
  const analyzer = {
    identity: { name: 'test', version: '1' },
    tokenize: async (text) => [text],
    tokenizeBatch: async (texts) => texts.map((text) => [text]),
  };
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  function store(wait) {
    return createDaemonSnapshotStore({
      env: { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') },
      publisherRegistry,
      byteCap: 1,
      denseEnabled: false,
      analyzerIdentity: analyzer.identity,
      snapshotBuilder: async (input) => {
        if (wait) {
          started.resolve();
          await resume.promise;
        }
        return buildCanonicalSearchSnapshot({ ...input, analyzer });
      },
    });
  }
  const first = store(false),
    second = store(true);
  try {
    const service = new DaemonSearchStoreService(first, {}, {}, {}, { denseEnabled: false });
    const search = (tags) =>
      service.search(
        { vault, tags, limit: 5 },
        { deadline: Date.now() + 3000, cancellationId: 'pin', requestId: 'pin' },
      );
    fs.writeFileSync(file, '---\ntags: [alpha]\n---\nold');
    const original = await first.rebuild(vault);
    const pin = await first.pin(vault);
    first.release(pin);
    assert.equal(first.statsForTests().loadedSnapshots, 1);
    fs.writeFileSync(file, '---\ntags: [beta]\n---\nnew');
    const rebuild = second.rebuild(vault);
    try {
      await Promise.race([started.promise, rebuild.then(() => assert.fail('wrong publisher pool'))]);
      const stale = await search(['alpha']);
      assert.equal(stale.snapshotId, original.snapshotId);
      assert.equal(stale.matches[0]?.path, 'a.md');
      assert.match(stale.warnings.join(' '), /previous snapshot/);
      const previous = await first.pin(vault);
      try {
        assert.equal(previous.snapshotId, original.snapshotId);
        assert.equal(previous.stale, true);
      } finally {
        first.release(previous);
      }
    } finally {
      resume.resolve();
    }
    const updated = await rebuild;
    assert.notEqual(updated.snapshotId, original.snapshotId);
    const fresh = await search(['beta']);
    assert.equal(fresh.matches[0]?.path, 'a.md');
    assert.equal(fresh.warnings?.length ?? 0, 0);
    assert.deepEqual((await search(['alpha'])).matches, []);
    const latest = await first.pin(vault);
    try {
      assert.equal(latest.snapshotId, updated.snapshotId);
      assert.equal(latest.stale, undefined);
    } finally {
      first.release(latest);
    }
  } finally {
    await second.close();
    await first.close();
  }
});

test('packed snippets preserve all channels and offsets and detect damaged bytes', () => {
  const lines = Array.from({ length: 80 }, (_, i) => ({
    line: i + 1,
    text: '분석 ' + i,
    documentId: 'd',
    snippetId: 'd:' + i,
    byteStart: i * 10,
    byteEnd: i * 10 + 6,
    channels: { morph: ['분석'], surface: ['분석'], ngram: [] },
  }));
  const corpus = packSnippets({ bodyStartLine: 0, lines, fallback: { kind: 'line', snippetId: 'd:1' } });
  assert.ok(corpus.zstd);
  const saved = { ...corpus, segmentId: 's' };
  verifySnippets(saved);
  assert.deepEqual(
    snippets(saved).lines,
    lines.map((line) => ({ ...line, segmentId: 's' })),
  );
  assert.throws(() => verifySnippets({ ...saved, zstd: corpus.zstd.slice(1) }), /checksum/);
});

test('known Hangul runs use the indexed Kiwi analysis, mixed misses require the worker', async () => {
  const identity = { name: 'router', version: '1', node: 'test', declaredAnalyzers: ['ko'], activeAnalyzers: ['ko'] };
  const words = new Map([
    ['관측소에서', ['관측소']],
    ['은하수', ['은하수']],
  ]);
  const table = packKiwiWords(words);
  const lookup = kiwiLookup(table);
  const updated = kiwiLookup(updateKiwiWords(table, new Map([['관측', ['관측']]]), [['surface', 1, '은하수', 1]]));
  assert.deepEqual(updated('은하수'), ['은하수']);
  assert.deepEqual(updated('관측'), ['관측']);
  assert.equal(updated('관측소에서'), undefined);
  assert.deepEqual(lookup('관측소에서'), ['관측소']);
  const query = '은하수 telescope 관측소에서 은하수';
  const inline = createInlineQueryAnalyzer(identity, query, lookup);
  assert.deepEqual(
    await inline.tokenize(query),
    tokenizeRoutedText(query, ['ko'], { tokens: (word) => words.get(word) }),
  );
  assert.equal(createInlineQueryAnalyzer(identity, '은하수 신조어', lookup), undefined);
  assert.throws(() => kiwiLookup({ ...table, checksum: 'bad' }), /vocabulary/);
});

test('progress extends an opted-in rebuild while explicit deadlines stay fixed', async (t) => {
  const { root } = fixture(t);
  const socketPath =
    process.platform === 'win32' ? String.raw`\\.\pipe\speed-` + path.basename(root) : path.join(root, 'rpc.sock');
  const server = await createRpcServer({
    socketPath,
    async handleRequest(request) {
      const original = request.deadline;
      for (let i = 0; i < 4; i++) {
        await delay(100);
        reportRpcProgress(request);
      }
      return request.deadline > original;
    },
  });
  const connection = await connectRpc(socketPath);
  try {
    const base = { protocolVersion: 5, method: 'Rebuild', payload: {} };
    assert.equal(
      await connection.request({ ...base, requestId: 'progress', deadline: Date.now() + 330, renewOnProgress: true }),
      true,
    );
    await assert.rejects(connection.request({ ...base, requestId: 'explicit', deadline: Date.now() + 220 }), {
      code: 'ETIMEDOUT',
    });
  } finally {
    await connection.close();
    await server.drain();
    await server.close();
  }
});

test('successive edits, removals and renames retain full rebuild scores, order and snippets', async (t) => {
  const { root, vault, file } = fixture(t);
  const { executeSearchJob } = await import('../src/daemon/search-execution.ts');
  const { normalizeSearchParams } = await import('../src/core/search/params.ts');
  const { analyzeSearchQuery } = await import('../src/core/search/analysis/query.ts');
  const tokenize = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const analyzer = {
    identity: { name: 'test', node: 'test', version: '1' },
    tokenize: async (text) => tokenize(text),
    tokenizeBatch: async (texts) => texts.map(tokenize),
  };
  const makeStore = (name) =>
    createDaemonSnapshotStore({
      analyzer,
      denseEnabled: false,
      partitionBits: 2,
      env: {
        ...process.env,
        XDG_CACHE_HOME: path.join(root, name),
        OPTSIDIAN_SEARCH_DAEMON_BUILD_ARTIFACT_PATH: import.meta.filename,
      },
    });
  const incremental = makeStore('incremental'),
    full = makeStore('full');
  const note = (i) => path.join(vault, i + '.md');
  for (let i = 0; i < 28; i++)
    fs.writeFileSync(note(i), '# 자료 ' + i + '\n검색 실험 ' + (i % 3 ? 'alpha' : 'beta beta') + '\n[[a]]');
  const results = async (store, pin) => {
    const snapshot = store.snapshotHandleForPin(pin);
    const id = snapshot.snapshotId;
    if (store === full) snapshot.snapshotId = 'full-' + id;
    const matches = [];
    for (const query of ['검색 실험', 'alpha', 'beta', '관측소']) {
      const analysis = await analyzeSearchQuery(query, analyzer);
      matches.push(
        executeSearchJob({
          vault,
          snapshot,
          search: normalizeSearchParams({ query, debug: true, limit: 40 }),
          analysis,
          analyzerIdentity: analyzer.identity,
        }).matches,
      );
    }
    return {
      id,
      stats: snapshot.bm25Stats,
      bounds: snapshot.bounds,
      matches: JSON.parse(JSON.stringify(matches).replaceAll('full-' + id, id)),
    };
  };
  try {
    await incremental.rebuild(vault);
    const original = await incremental.pin(vault);
    const before = await results(incremental, original);
    for (const mutate of [
      () => fs.writeFileSync(file, '# 관측소\n검색 실험 alpha alpha alpha'),
      () => {
        fs.rmSync(note(7));
        fs.renameSync(note(4), note(44));
        fs.appendFileSync(note(3), '\n관측소');
      },
      () => {
        fs.rmSync(file);
        fs.renameSync(note(44), file);
        fs.writeFileSync(note(7), 'beta 검색 관측소');
      },
      () => {
        for (let i = 8; i < 28; i++) fs.rmSync(note(i));
      },
    ]) {
      mutate();
      const phases = [];
      await incremental.refresh(vault, { progress: (event) => phases.push(event) });
      assert.ok(phases.some((event) => event.phase === 'parsing' && event.total <= 2));
      await full.rebuild(vault);
      const pin = await incremental.pin(vault),
        reference = await full.pin(vault);
      try {
        assert.deepEqual(await results(incremental, pin), await results(full, reference));
      } finally {
        incremental.release(pin);
        full.release(reference);
      }
    }
    assert.deepEqual(await results(incremental, original), before);
    incremental.release(original);
  } finally {
    await incremental.close();
    await full.close();
  }
});

test('index stop is vault independent and releases only the selected runtime', (t) => {
  const { root, vault } = fixture(t);
  const cli = path.resolve('dist/optsidian');
  const env = {
    ...process.env,
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: path.join(root, 'rpc'),
    OPTSIDIAN_SEARCH_DAEMON_BINARY: cli,
    OPTSIDIAN_SEARCH_DAEMON_IDLE_MS: '15000',
  };
  delete env.OPTSIDIAN_VAULT_PATH;
  const run = (...args) =>
    JSON.parse(execFileSync(process.execPath, [cli, 'index', ...args, 'format=json'], { env, encoding: 'utf8' }));
  const status = () => run('status', 'vault-path=' + vault);
  try {
    const before = status();
    assert.deepEqual(run('stop'), { ok: true, command: 'index', action: 'stop' });
    assert.notEqual(status().incarnationId, before.incarnationId);
  } finally {
    run('stop');
  }
});

test('a cold query rebuilds an otherwise valid envelope with corrupt scoring bounds', async (t) => {
  const { root, vault } = fixture(t);
  const env = {
    ...process.env,
    XDG_CACHE_HOME: path.join(root, 'cache'),
    OPTSIDIAN_SEARCH_DAEMON_BUILD_ARTIFACT_PATH: import.meta.filename,
  };
  const store = () => createDaemonSnapshotStore({ env, denseEnabled: false });
  const first = store();
  const built = await first.rebuild(vault);
  await first.close();
  const file = path.join(searchStoreCachePaths(vault, env).snapshotsDir, built.snapshotId);
  const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
  envelope.bounds.checksum = 'broken';
  fs.writeFileSync(file, JSON.stringify(envelope));
  const cold = store();
  try {
    const pin = await cold.pin(vault);
    assert.equal(pin.snapshotId, built.snapshotId);
    assert.notEqual(JSON.parse(fs.readFileSync(file, 'utf8')).bounds.checksum, 'broken');
    cold.release(pin);
  } finally {
    await cold.close();
  }
});

test('large analyzer jobs submit only as many batches as workers', async () => {
  const texts = Array.from({ length: 8201 }, (_, i) => String(i));
  let active = 0;
  const identity = { name: 'test', version: '1' };
  const pool = new AnalyzerWorkerPool({
    microbatchSize: 8,
    size: 2,
    async run({ payload }) {
      active++;
      assert.ok(active <= 2);
      await Promise.resolve();
      active--;
      return { analyzerIdentity: identity, tokens: payload.texts.map((text) => [text]) };
    },
  });
  const result = await pool.tokenizeBatch(texts, { deadline: Date.now() + 5000, cancellationId: 'large' });
  assert.deepEqual(result.tokens.flat(), texts);
});

test('an explicit content check detects a cached file with identical metadata', (t) => {
  const { vault, file } = fixture(t);
  const cache = new Map();
  const original = scanBuildDocuments(vault, cache).documents[0];
  fs.writeFileSync(file, 'omega');
  const { size, mtimeMs, ctimeMs, ino } = fs.statSync(file);
  cache.set('a.md', { size, mtimeMs, ctimeMs, ino, record: original });
  assert.notEqual(scanBuildDocuments(vault, cache, true).documents[0].contentHash, original.contentHash);
});

test('both renewable callers receive progress from a coalesced publisher build', async (t) => {
  const { root, vault } = fixture(t);
  const tokenize = (text) => text.split(/\s+/u);
  const analyzer = {
    identity: { name: 'test', version: '1' },
    tokenize: async (text) => tokenize(text),
    tokenizeBatch: async (texts) => texts.map(tokenize),
  };
  let builds = 0;
  const store = createDaemonSnapshotStore({
    env: { ...process.env, XDG_CACHE_HOME: path.join(root, 'cache') },
    analyzerIdentity: analyzer.identity,
    denseEnabled: false,
    snapshotBuilder: async (input) => {
      builds++;
      return buildCanonicalSearchSnapshot({ ...input, analyzer });
    },
  });
  const events = [[], []];
  try {
    const heads = await Promise.all(
      events.map((log) =>
        store.rebuild(vault, { renewOnProgress: true, progress: (update) => log.push(update.phase) }),
      ),
    );
    assert.equal(builds, 1);
    assert.equal(heads[0].snapshotId, heads[1].snapshotId);
    assert.ok(events[0].includes('publishing'));
    assert.deepEqual(events[0], events[1]);
  } finally {
    await store.close();
  }
});

test('completed queries cannot erase indexing progress or regress a published edition', async (t) => {
  const { vault } = fixture(t);
  const { VaultRegistry } = await import('../src/daemon/vault-registry.ts');
  const registry = new VaultRegistry();
  const old = registry.transition(vault, 'ready', { snapshotId: 'old' });
  const building = registry.transition(vault, 'updating', { progress: { phase: 'parsing', completed: 2, total: 8 } });
  registry.completeQuery(old, 'old');
  registry.completeQuery(building, 'old');
  assert.equal(registry.get(vault).progress.completed, 2);
  registry.transition(vault, 'ready', { snapshotId: 'new' });
  registry.completeQuery(old, 'old');
  assert.equal(registry.get(vault).snapshotId, 'new');
  registry.completeQuery(registry.get(vault), 'newest');
  assert.equal(registry.get(vault).snapshotId, 'newest');
});
