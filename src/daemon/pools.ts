import { createInlineQueryAnalyzer } from '../core/search/analyzer.js';
import { kiwiLookup, packKiwiWords, updateKiwiWords } from './search-store/storage-codec.js';
import { ParseCheckpoints } from './search-store/parse-checkpoints.js';
import { gpuExecutionProvider } from '../core/search/dense/local-onnx.js';
import type { SearchTextAnalysis } from '../core/search/analysis/channels.js';
import type { SearchTextAnalysisOptions } from '../core/search/analysis/query.js';
import type { SearchAnalyzer, SearchAnalyzerIdentity } from '../core/search/analyzer.js';
import {
  normalizeIndexAffectingSearchSettings,
  type IndexAffectingSearchSettings,
} from '../core/search/index-settings.js';
import {
  DEFAULT_PARTITION_BITS,
  buildCanonicalSearchSnapshot,
  buildCanonicalSearchSnapshotFromSegments,
  documentProjectionsFromParses,
  scanBuildDocuments,
  partitionBuildPaths,
  sortBuildSnapshotDocumentProjections,
  sortParsedBuildDocuments,
  type BuildSnapshotBase,
  type ReduceBuildSegmentInput,
} from './search-store/builder.js';
import type { BuiltSegment, BuiltSnapshot, ParsedBuildDocument } from './search-store/types.js';
import {
  DaemonWorkerPool,
  defaultSearchExecutionWorkerCount,
  optionalWorkerCountFromEnv,
  workerCountFromEnv,
  type DaemonWorkerSlotDevice,
  type DaemonWorkerPoolStats,
  type WorkerPoolRunOptions,
} from './worker-pool.js';
import type {
  SearchExecutionCacheStats,
  SearchExecutionJob,
  SearchExecutionPreloadResult,
  SearchExecutionResult,
  SearchExecutionSnapshotHandle,
  SearchShardExecutionJob,
  SearchShardExecutionResult,
} from './search-execution.js';
import type {
  ModelEncodeWorkerPayload,
  ModelEncodeWorkerResult,
  ModelStatsWorkerResult,
  ModelUnloadWorkerResult,
  ParseBuildDocumentsWorkerResult,
  ReduceBuildSegmentWorkerResult,
  SearchIndexProgressUpdate,
  VectorBuildWorkerPayload,
  VectorCloseWorkerPayload,
  VectorPrewarmWorkerPayload,
  VectorUpsertWorkerPayload,
  VectorWorkerResult,
} from './protocol.js';
import { readOptsidianSettings, type OptsidianSettings } from '../core/settings.js';

export type AnalyzerPoolAnalysis = {
  analyzerIdentity: SearchAnalyzerIdentity;
  analysis: SearchTextAnalysis;
};

export type AnalyzerPoolTokenization = {
  kiwiWords?: [string, string[]][];
  analyzerIdentity: SearchAnalyzerIdentity;
  tokens: string[][];
};

export type DaemonPoolsStats = {
  latencyAnalyzer: DaemonWorkerPoolStats;
  throughputAnalyzer: DaemonWorkerPoolStats;
  embedding: DaemonWorkerPoolStats;
  vector: DaemonWorkerPoolStats;
  searchExecution: DaemonWorkerPoolStats & { cache: SearchExecutionCacheStats[] | { error: string } };
};

export type DaemonPools = {
  latencyAnalyzer: AnalyzerWorkerPool;
  throughputAnalyzer: AnalyzerWorkerPool;
  searchExecution: SearchExecutionWorkerPool;
  embedding: EmbeddingWorkerPool;
  vector: VectorWorkerPool;
  warmup(): Promise<void>;
  cancel(cancellationId: string): void;
  close(): Promise<void>;
  stats(options: WorkerPoolRunOptions): Promise<DaemonPoolsStats>;
};

export type DaemonPoolsOptions = {
  embedding?: EmbeddingWorkerPool;
  closeSharedEmbedding?: boolean;
};

export type SearchExecutionPreloadOptions = {
  minimumWorkers?: number;
  backgroundRemaining?: boolean;
};

async function mapIndexBatches<T, R>(
  batches: readonly T[],
  parallelism: number,
  run: (batch: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(batches.length);
  let next = 0;
  async function consume() {
    while (next < batches.length) {
      const index = next++;
      try {
        results[index] = await run(batches[index]);
      } catch (error) {
        next = batches.length;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(batches.length, parallelism) }, consume));
  return results;
}

export class AnalyzerWorkerPool {
  private analyzerIdentityValue: SearchAnalyzerIdentity | undefined;
  private readonly pool: DaemonWorkerPool;

  constructor(pool: DaemonWorkerPool) {
    this.pool = pool;
  }

  get analyzerIdentity(): SearchAnalyzerIdentity | undefined {
    return this.analyzerIdentityValue;
  }

  async warmup(minimumReady?: number): Promise<void> {
    const warmed = await this.pool.warmup<{ analyzerIdentity?: SearchAnalyzerIdentity }>(minimumReady);
    const identity = warmed.find((result) => result.analyzerIdentity)?.analyzerIdentity;
    if (identity) this.analyzerIdentityValue = identity;
  }

  async analyzeQuery(
    rawQuery: string,
    options: WorkerPoolRunOptions,
    analysisOptions: SearchTextAnalysisOptions = {},
  ): Promise<AnalyzerPoolAnalysis> {
    const result = await this.pool.run<AnalyzerPoolAnalysis>(
      {
        type: 'analyzeQuery',
        payload: { rawQuery, options: analysisOptions },
      },
      options,
    );
    this.analyzerIdentityValue = result.analyzerIdentity;
    return result;
  }

  async tokenizeBatch(texts: readonly string[], options: WorkerPoolRunOptions): Promise<AnalyzerPoolTokenization> {
    if (texts.length === 0) {
      const analyzerIdentity = this.requireAnalyzerIdentity();
      return { analyzerIdentity, tokens: [] };
    }
    const chunks = chunk(texts, this.pool.microbatchSize);
    const results = await mapIndexBatches(chunks, this.pool.size ?? 1, (batch) =>
      this.pool.run<AnalyzerPoolTokenization>({ type: 'tokenizeBatch', payload: { texts: batch } }, options),
    );
    const analyzerIdentity = commonAnalyzerIdentity(
      results.map((result) => result.analyzerIdentity),
      this.analyzerIdentityValue,
    );
    const tokens = results.flatMap((result) => result.tokens);
    this.analyzerIdentityValue = analyzerIdentity;
    return { analyzerIdentity, tokens, kiwiWords: results.flatMap((result) => result.kiwiWords ?? []) };
  }

  async buildSnapshot(
    vaultRoot: string,
    partitionBits: number | undefined,
    options: WorkerPoolRunOptions,
    searchSettings?: Partial<IndexAffectingSearchSettings>,
    base?: BuildSnapshotBase,
    checkpoint?: { dir: string; implementation: string },
  ): Promise<BuiltSnapshot> {
    const analyzerIdentity = await this.warmAnalyzerIdentity();
    if (base) {
      const buckets = new Map<number, Record<string, string[]>>();
      const analyzer = this.buildSnapshotAnalyzer(analyzerIdentity, options, base, buckets);
      const built = await buildCanonicalSearchSnapshot({
        vaultRoot,
        analyzer,
        partitionBits,
        searchSettings,
        base,
        reduceSegments: (inputs, progress) => this.reduceBuildSegmentInputs(inputs, options, progress),
        progress: options.onProgress,
      });
      built.kiwiWords = updateKiwiWords(
        base.envelope.kiwiWords,
        analyzer.observedKiwiWords,
        built.manifest.bm25GlobalStatsRows,
        buckets,
      );
      this.analyzerIdentityValue = built.diagnostics.analyzer;
      return built;
    }
    return this.buildFullSnapshot(
      vaultRoot,
      analyzerIdentity,
      options,
      partitionBits ?? DEFAULT_PARTITION_BITS,
      normalizeIndexAffectingSearchSettings(searchSettings),
      checkpoint,
    );
  }

  private async buildFullSnapshot(
    vaultRoot: string,
    analyzerIdentity: SearchAnalyzerIdentity,
    options: WorkerPoolRunOptions,
    effectivePartitionBits: number,
    effectiveSearchSettings: IndexAffectingSearchSettings,
    checkpoint?: { dir: string; implementation: string },
  ): Promise<BuiltSnapshot> {
    options.onProgress?.({ phase: 'scanning', completed: 0 });
    const scan = scanBuildDocuments(vaultRoot);
    options.onProgress?.({ phase: 'scanning', total: scan.files.length, completed: scan.files.length });
    const partitions = partitionBuildPaths(scan.files, effectivePartitionBits);
    const checkpoints = checkpoint
      ? new ParseCheckpoints(
          checkpoint.dir,
          scan,
          analyzerIdentity,
          effectivePartitionBits,
          effectiveSearchSettings,
          checkpoint.implementation,
        )
      : undefined;
    const kiwiWords = new Map<string, string[]>();
    const checkpointFiles: string[] = [];
    let parsed = 0;
    let indexed = 0;
    let folded = 0;
    const workerOptions = withoutProgress(options);
    const parse = {
      vaultRoot: scan.root,
      partitionBits: effectivePartitionBits,
      searchSettings: effectiveSearchSettings,
      options: workerOptions,
      checkpoints,
      kiwiWords,
      report(batch: readonly string[], count: number) {
        parsed += batch.length;
        indexed += count;
        options.onProgress?.({
          phase: 'parsing',
          total: scan.files.length,
          completed: parsed,
          current: batch.at(-1),
          message: String(indexed) + ' indexed',
        });
      },
    };
    options.onProgress?.({ phase: 'parsing', total: scan.files.length, completed: 0 });
    // Release token arrays as each partition is folded. Only projections and encoded bytes survive.
    const results = await mapIndexBatches(partitions, this.pool.size ?? 1, async ([partitionId, files]) => {
      const batches = chunk(files, this.pool.microbatchSize);
      if (checkpoints) for (const batch of batches) checkpointFiles.push(checkpoints.file(batch));
      const documents = sortParsedBuildDocuments(await this.parseBuildDocumentBatches(batches, parse));
      if (!documents.length) return undefined;
      const segment = await this.pool.run<ReduceBuildSegmentWorkerResult>(
        { type: 'reduceBuildSegment', payload: { mode: 'full', partitionId, documents } },
        workerOptions,
      );
      folded++;
      if (parsed === scan.files.length)
        options.onProgress?.({
          phase: 'segmenting',
          total: partitions.length,
          completed: folded,
          current: String(partitionId),
        });
      return { segment, projections: documentProjectionsFromParses(documents) };
    });
    const segments = sortBuiltSegmentsByPartitionId(results.flatMap((r) => (r ? [r.segment] : [])));
    const documents = sortBuildSnapshotDocumentProjections(results.flatMap((r) => r?.projections ?? []));
    options.onProgress?.({ phase: 'segmenting', total: segments.length, completed: segments.length });
    const built = buildCanonicalSearchSnapshotFromSegments({
      vaultRoot: scan.root,
      scannedPaths: scan.files,
      analyzerIdentity,
      partitionBits: effectivePartitionBits,
      searchSettings: effectiveSearchSettings,
      documents,
      segments,
    });
    built.kiwiWords = packKiwiWords(kiwiWords);
    if (checkpoints) built.checkpoints = checkpointFiles;
    this.analyzerIdentityValue = built.diagnostics.analyzer;
    return built;
  }

  private buildSnapshotAnalyzer(
    identity: SearchAnalyzerIdentity,
    options: WorkerPoolRunOptions,
    base: BuildSnapshotBase,
    buckets: Map<number, Record<string, string[]>>,
  ): SearchAnalyzer {
    const table = base.envelope.kiwiWords;
    const lookup = table ? kiwiLookup(table, buckets) : undefined;
    const observedKiwiWords = new Map<string, string[]>();
    return {
      observedKiwiWords,
      identity,
      tokenize: async (text) => {
        const result = await this.tokenizeBatch([text], options);
        return result.tokens[0] ?? [];
      },
      tokenizeBatch: async (texts) => {
        const positions: number[] = [];
        const tokens: string[][] = [];
        for (const [i, text] of texts.entries()) {
          const analyzer = lookup && createInlineQueryAnalyzer(identity, text, lookup);
          if (analyzer) tokens[i] = await analyzer.tokenize(text);
          else positions.push(i);
        }
        if (!positions.length) return tokens;
        const result = await this.tokenizeBatch(
          positions.map((i) => texts[i]),
          options,
        );
        for (const [word, tokens] of result.kiwiWords ?? [])
          if (observedKiwiWords.size < 131072) observedKiwiWords.set(word, tokens);
        positions.forEach((i, j) => {
          tokens[i] = result.tokens[j];
        });
        return tokens;
      },
    };
  }

  private async warmAnalyzerIdentity(): Promise<SearchAnalyzerIdentity> {
    const warmed = await this.pool.warmup<{ analyzerIdentity?: SearchAnalyzerIdentity }>(1);
    const analyzerIdentity =
      warmed.find((result) => result.analyzerIdentity)?.analyzerIdentity ?? this.analyzerIdentityValue;
    if (!analyzerIdentity) {
      throw Object.assign(new Error('analyzer pool is not warmed'), { code: 'SEARCH_DAEMON_NOT_READY' });
    }
    this.analyzerIdentityValue = analyzerIdentity;
    return analyzerIdentity;
  }

  private async parseBuildDocumentBatches(
    batches: readonly (readonly string[])[],
    context: {
      vaultRoot: string;
      partitionBits: number;
      searchSettings: IndexAffectingSearchSettings;
      options: WorkerPoolRunOptions;
      kiwiWords: Map<string, string[]>;
      report: (batch: readonly string[], count: number) => void;
      checkpoints?: ParseCheckpoints;
    },
  ): Promise<ParsedBuildDocument[]> {
    const { vaultRoot, partitionBits, searchSettings, options, kiwiWords, report, checkpoints } = context;
    const results = await mapIndexBatches(batches, 1, async (batch) => {
      const saved = checkpoints?.read(batch);
      const result =
        saved ??
        (await this.pool.run<ParseBuildDocumentsWorkerResult>(
          {
            type: 'parseBuildDocuments',
            payload: {
              vaultRoot,
              relPaths: batch,
              partitionBits,
              searchSettings,
            },
          },
          options,
        ));
      this.analyzerIdentityValue = commonAnalyzerIdentity([result.analyzerIdentity], this.analyzerIdentityValue);
      if (!saved) checkpoints?.write(batch, result);
      for (const [word, tokens] of result.kiwiWords ?? []) {
        if (kiwiWords.size >= 131072) break;
        kiwiWords.set(word, tokens);
      }
      report(batch, result.documents.length);
      return result.documents;
    });
    return results.flat();
  }

  private async reduceBuildSegmentInputs(
    inputs: readonly ReduceBuildSegmentInput[],
    options: WorkerPoolRunOptions,
    progress?: (progress: SearchIndexProgressUpdate) => void,
  ): Promise<BuiltSegment[]> {
    progress?.({ phase: 'segmenting', total: inputs.length, completed: 0 });
    let completed = 0;
    const workerOptions = withoutProgress(options);
    const segments = await mapIndexBatches(inputs, this.pool.size ?? 1, async (input) => {
      const segment = await this.pool.run<ReduceBuildSegmentWorkerResult>(
        {
          type: 'reduceBuildSegment',
          payload: input,
        },
        workerOptions,
      );
      completed += 1;
      progress?.({
        phase: 'segmenting',
        total: inputs.length,
        completed,
        current: String(input.partitionId),
      });
      return segment;
    });
    return segments;
  }

  cancel(cancellationId: string): void {
    this.pool.cancel(cancellationId);
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  stats() {
    return this.pool.stats();
  }

  private requireAnalyzerIdentity(): SearchAnalyzerIdentity {
    if (!this.analyzerIdentityValue) {
      throw Object.assign(new Error('analyzer pool is not warmed'), { code: 'SEARCH_DAEMON_NOT_READY' });
    }
    return this.analyzerIdentityValue;
  }
}

export class SearchExecutionWorkerPool {
  private readonly pool: DaemonWorkerPool;

  constructor(pool: DaemonWorkerPool) {
    this.pool = pool;
  }

  search(job: SearchExecutionJob, options: WorkerPoolRunOptions): Promise<SearchExecutionResult> {
    return this.pool.run<SearchExecutionResult>({ type: 'search', payload: job }, options);
  }

  idleReadySlotIds(): number[] {
    return this.pool.idleReadySlotIds();
  }

  leaseIdleSlot(): number | undefined {
    return this.pool.leaseIdleSlot();
  }

  releaseIdleSlot(slotId: number): boolean {
    return this.pool.releaseIdleSlot(slotId);
  }

  runOnSlot(
    job: SearchShardExecutionJob,
    options: WorkerPoolRunOptions,
    slotId: number,
  ): Promise<SearchShardExecutionResult> {
    return this.pool.runOnSlot<SearchShardExecutionResult>({ type: 'searchShard', payload: job }, options, slotId);
  }

  async preloadSnapshot(
    snapshot: SearchExecutionSnapshotHandle,
    options: WorkerPoolRunOptions,
    preloadOptions: SearchExecutionPreloadOptions = {},
  ): Promise<SearchExecutionPreloadResult[]> {
    // Shard jobs supply their own query term frequencies.
    const projection = { ...snapshot, bm25Stats: { ...snapshot.bm25Stats, rows: [] } };
    const allSlotIds = this.pool.slotIds();
    const minimumWorkers = Math.max(
      1,
      Math.min(allSlotIds.length, Math.floor(preloadOptions.minimumWorkers ?? allSlotIds.length)),
    );
    await this.pool.warmup(minimumWorkers);
    const blockingSlotIds = this.pool.readySlotIds().slice(0, minimumWorkers);
    const warmed = await this.pool.runOnSlots<SearchExecutionPreloadResult>(
      { type: 'preloadSnapshot', payload: projection },
      options,
      blockingSlotIds,
    );
    if (preloadOptions.backgroundRemaining) {
      const blocking = new Set(blockingSlotIds);
      const backgroundSlotIds = this.pool.slotIds().filter((slotId) => !blocking.has(slotId));
      if (backgroundSlotIds.length > 0) {
        void this.pool
          .runOnSlots<SearchExecutionPreloadResult>(
            { type: 'preloadSnapshot', payload: projection },
            options,
            backgroundSlotIds,
          )
          .catch(() => undefined);
      }
    }
    return warmed;
  }

  cacheStats(options: WorkerPoolRunOptions): Promise<SearchExecutionCacheStats[]> {
    const readySlotIds = this.pool.readySlotIds();
    if (readySlotIds.length === 0) return Promise.resolve([]);
    return this.pool.runOnSlots<SearchExecutionCacheStats>({ type: 'searchExecutionStats' }, options, readySlotIds);
  }

  async warmup(minimumReady?: number): Promise<void> {
    await this.pool.warmup(minimumReady);
  }

  cancel(cancellationId: string): void {
    this.pool.cancel(cancellationId);
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  stats() {
    return this.pool.stats();
  }
}

export class EmbeddingWorkerPool {
  private readonly pool: DaemonWorkerPool;
  private readonly gpuSlotIndex: number | undefined;
  private readonly cpuFallbackSlotIndex: number;
  private readonly slotIndexes: readonly number[];
  private servingSlotIndex: number;

  constructor(
    pool: DaemonWorkerPool,
    slots: {
      gpuSlotIndex?: number;
      cpuFallbackSlotIndex?: number;
      slotCount?: number;
    } = {},
  ) {
    this.pool = pool;
    this.gpuSlotIndex = slots.gpuSlotIndex;
    this.cpuFallbackSlotIndex = slots.cpuFallbackSlotIndex ?? 0;
    this.slotIndexes = Array.from({ length: Math.max(1, slots.slotCount ?? 1) }, (_value, index) => index);
    this.servingSlotIndex = this.gpuSlotIndex ?? this.cpuFallbackSlotIndex;
  }

  encode(payload: ModelEncodeWorkerPayload, options: WorkerPoolRunOptions): Promise<ModelEncodeWorkerResult> {
    return this.pool.run<ModelEncodeWorkerResult>({ type: 'modelEncode', payload }, options);
  }

  encodeGpu(payload: ModelEncodeWorkerPayload, options: WorkerPoolRunOptions): Promise<ModelEncodeWorkerResult> {
    if (this.gpuSlotIndex === undefined) return this.encodeCpuFallback(payload, options);
    this.servingSlotIndex = this.gpuSlotIndex;
    return this.pool.runOnSlotIndex<ModelEncodeWorkerResult>(
      { type: 'modelEncode', payload },
      options,
      this.gpuSlotIndex,
    );
  }

  encodeCpuFallback(
    payload: ModelEncodeWorkerPayload,
    options: WorkerPoolRunOptions,
  ): Promise<ModelEncodeWorkerResult> {
    this.servingSlotIndex = this.cpuFallbackSlotIndex;
    return this.pool.runOnSlotIndex<ModelEncodeWorkerResult>(
      { type: 'modelEncode', payload },
      options,
      this.cpuFallbackSlotIndex,
    );
  }

  hasGpuSlot(): boolean {
    return this.gpuSlotIndex !== undefined;
  }

  async unload(options: WorkerPoolRunOptions): Promise<ModelUnloadWorkerResult> {
    await Promise.all(
      this.slotIndexes.map((slotIndex) =>
        this.pool.runOnSlotIndex<ModelUnloadWorkerResult>({ type: 'modelUnload' }, options, slotIndex),
      ),
    );
    return { unloaded: true };
  }

  modelStats(options: WorkerPoolRunOptions): Promise<ModelStatsWorkerResult> {
    return this.pool.runOnSlotIndex<ModelStatsWorkerResult>({ type: 'modelStats' }, options, this.servingSlotIndex);
  }

  async warmup(minimumReady?: number): Promise<void> {
    await this.pool.warmup(minimumReady);
  }

  cancel(cancellationId: string): void {
    this.pool.cancel(cancellationId);
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  stats() {
    return this.pool.stats();
  }
}

class VectorWorkerPool {
  private readonly pool: DaemonWorkerPool;

  constructor(pool: DaemonWorkerPool) {
    this.pool = pool;
  }

  upsert(payload: VectorUpsertWorkerPayload, options: WorkerPoolRunOptions): Promise<VectorWorkerResult> {
    return this.pool.run<VectorWorkerResult>({ type: 'vectorUpsert', payload }, options);
  }

  build(payload: VectorBuildWorkerPayload, options: WorkerPoolRunOptions): Promise<VectorWorkerResult> {
    return this.pool.run<VectorWorkerResult>({ type: 'vectorBuild', payload }, options);
  }

  prewarm(payload: VectorPrewarmWorkerPayload, options: WorkerPoolRunOptions): Promise<VectorWorkerResult> {
    return this.pool.run<VectorWorkerResult>({ type: 'vectorPrewarm', payload }, options);
  }

  closeInstance(payload: VectorCloseWorkerPayload, options: WorkerPoolRunOptions): Promise<VectorWorkerResult> {
    return this.pool.run<VectorWorkerResult>({ type: 'vectorClose', payload }, options);
  }

  async warmup(minimumReady?: number): Promise<void> {
    await this.pool.warmup(minimumReady);
  }

  cancel(cancellationId: string): void {
    this.pool.cancel(cancellationId);
  }

  close(): Promise<void> {
    return this.pool.close();
  }

  stats() {
    return this.pool.stats();
  }
}

export async function createDaemonPools(
  env: NodeJS.ProcessEnv = process.env,
  settings: OptsidianSettings = readOptsidianSettings(process.cwd(), env),
  options: DaemonPoolsOptions = {},
): Promise<DaemonPools> {
  const singleWorkers = optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_WORKERS');
  const queryWorkers =
    optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_QUERY_WORKERS') ??
    (singleWorkers ? 1 : (settings.search?.queryWorkers ?? 1));
  const indexWorkers =
    optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_INDEX_WORKERS') ??
    (singleWorkers ? 1 : (settings.search?.indexWorkers ?? 1));
  const searchWorkers =
    optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_EXECUTION_WORKERS') ??
    singleWorkers ??
    settings.search?.executionWorkers ??
    defaultSearchExecutionWorkerCount();
  const vectorWorkers = optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_VECTOR_WORKERS') ?? 1;
  const latencyAnalyzer = new AnalyzerWorkerPool(
    new DaemonWorkerPool({
      name: 'latency-analyzer',
      kind: 'analyzer',
      size: queryWorkers,
      env,
      microbatchSize: workerCountFromEnv(env, 'OPTSIDIAN_SEARCH_ANALYZER_MICROBATCH', 16),
      autoWarmup: false,
    }),
  );
  const throughputAnalyzer = new AnalyzerWorkerPool(
    new DaemonWorkerPool({
      name: 'throughput-analyzer',
      kind: 'analyzer',
      size: indexWorkers,
      env,
      microbatchSize: workerCountFromEnv(env, 'OPTSIDIAN_SEARCH_INDEX_MICROBATCH', 8),
      autoWarmup: false,
    }),
  );
  const searchExecution = new SearchExecutionWorkerPool(
    new DaemonWorkerPool({
      name: 'search-execution',
      kind: 'search',
      size: searchWorkers,
      env,
      microbatchSize: 1,
    }),
  );
  const embedding = options.embedding ?? createEmbeddingWorkerPool(env, settings);
  const vector = new VectorWorkerPool(
    new DaemonWorkerPool({
      name: 'vector-store',
      kind: 'vector',
      size: vectorWorkers,
      env,
      microbatchSize: 1,
      rssGuardBytes:
        envBytesForPool(env, 'OPTSIDIAN_SEARCH_VECTOR_RSS_GUARD_MB') ??
        envBytesForPool(env, 'OPTSIDIAN_SEARCH_WORKER_RSS_GUARD_MB'),
      autoWarmup: false,
    }),
  );
  const pools: DaemonPools = {
    latencyAnalyzer,
    throughputAnalyzer,
    searchExecution,
    embedding,
    vector,
    async warmup() {
      await searchExecution.warmup(1);
    },
    cancel(cancellationId) {
      latencyAnalyzer.cancel(cancellationId);
      throughputAnalyzer.cancel(cancellationId);
      searchExecution.cancel(cancellationId);
      embedding.cancel(cancellationId);
      vector.cancel(cancellationId);
    },
    async close() {
      await Promise.all([
        latencyAnalyzer.close(),
        throughputAnalyzer.close(),
        searchExecution.close(),
        options.embedding && options.closeSharedEmbedding !== true ? Promise.resolve() : embedding.close(),
        vector.close(),
      ]);
    },
    async stats(options) {
      let searchExecutionCache: SearchExecutionCacheStats[] | { error: string };
      try {
        searchExecutionCache = await searchExecution.cacheStats(options);
      } catch (error) {
        searchExecutionCache = {
          error: error instanceof Error ? error.message : String(error),
        };
      }
      return {
        latencyAnalyzer: latencyAnalyzer.stats(),
        throughputAnalyzer: throughputAnalyzer.stats(),
        embedding: embedding.stats(),
        vector: vector.stats(),
        searchExecution: {
          ...searchExecution.stats(),
          cache: searchExecutionCache,
        },
      };
    },
  };
  try {
    await pools.warmup();
  } catch (error) {
    // Warmup failure leaves the worker-thread pools already constructed (their Workers spawn
    // eagerly). Tear them down before propagating, otherwise every retried createDaemonPools leaks
    // another full set of threads that keep the process alive past shutdown.
    await pools.close().catch(() => undefined);
    throw error;
  }
  return pools;
}

export function createEmbeddingWorkerPool(
  env: NodeJS.ProcessEnv = process.env,
  settings: OptsidianSettings = readOptsidianSettings(process.cwd(), env),
): EmbeddingWorkerPool {
  const slotPlan = embeddingSlotPlan(env);
  const modelRssGuardBytes =
    envBytesForPool(env, 'OPTSIDIAN_SEARCH_MODEL_RSS_GUARD_MB') ??
    envBytesForPool(env, 'OPTSIDIAN_SEARCH_WORKER_RSS_GUARD_MB');
  void settings;
  return new EmbeddingWorkerPool(
    new DaemonWorkerPool({
      name: 'embedding-model',
      kind: 'embedding',
      size: slotPlan.slotDevices.length,
      env,
      microbatchSize: 1,
      rssGuardBytes: modelRssGuardBytes,
      rssGuardExempt: true,
      autoWarmup: false,
      slotDevices: slotPlan.slotDevices,
    }),
    {
      gpuSlotIndex: slotPlan.gpuSlotIndex,
      cpuFallbackSlotIndex: slotPlan.cpuFallbackSlotIndex,
      slotCount: slotPlan.slotDevices.length,
    },
  );
}

export function embeddingSlotPlan(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): {
  slotDevices: DaemonWorkerSlotDevice[];
  gpuSlotIndex?: number;
  cpuFallbackSlotIndex: number;
} {
  const requestedWorkers = optionalWorkerCountFromEnv(env, 'OPTSIDIAN_SEARCH_EMBEDDING_WORKERS');
  const provider = (env.OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER ?? 'none').trim().toLowerCase();
  if (provider !== 'local-onnx') {
    const slotCount = requestedWorkers ?? 1;
    return {
      slotDevices: Array.from({ length: slotCount }, (): DaemonWorkerSlotDevice => ({ kind: 'cpu' })),
      cpuFallbackSlotIndex: 0,
    };
  }
  const slotCount = Math.max(2, requestedWorkers ?? 2);
  // The GPU slot's device is the platform's GPU accelerator.
  // The GPU device owner drives it identically; only the execution provider differs.
  const kind = gpuExecutionProvider(platform);
  const gpuSlotDevice: DaemonWorkerSlotDevice =
    kind === 'cuda' ? { kind, deviceId: cudaDeviceIdFromEnv(env) } : { kind };
  const slotDevices: DaemonWorkerSlotDevice[] = [gpuSlotDevice, { kind: 'cpu' }];
  while (slotDevices.length < slotCount) slotDevices.push({ kind: 'cpu' });
  return {
    slotDevices,
    gpuSlotIndex: 0,
    cpuFallbackSlotIndex: 1,
  };
}

function cudaDeviceIdFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = env.OPTSIDIAN_SEARCH_CUDA_DEVICE_ID?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return 0;
  return Math.max(0, Math.floor(Number(raw)));
}

function envBytesForPool(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Math.max(1, Number(raw)) * 1024 * 1024;
}

function chunk<T>(values: readonly T[], size: number): T[][] {
  const output: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    output.push([...values.slice(index, index + size)]);
  }
  return output;
}

function commonAnalyzerIdentity(
  identities: readonly SearchAnalyzerIdentity[],
  fallback?: SearchAnalyzerIdentity,
): SearchAnalyzerIdentity {
  const checked = fallback ? [fallback, ...identities] : [...identities];
  const first = checked[0];
  if (!first) throw Object.assign(new Error('analyzer pool is not warmed'), { code: 'SEARCH_DAEMON_NOT_READY' });
  const expected = stableJson(first);
  for (const identity of checked) {
    if (stableJson(identity) !== expected) {
      throw Object.assign(new Error('analyzer worker identities diverged during parallel build'), { code: 'INTERNAL' });
    }
  }
  return first;
}

function sortBuiltSegmentsByPartitionId(segments: readonly BuiltSegment[]): BuiltSegment[] {
  const sorted = [...segments].sort((left, right) => left.partitionId - right.partitionId);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index - 1].partitionId === sorted[index].partitionId) {
      throw Object.assign(new Error(`duplicate partition ${sorted[index].partitionId} in parallel build reduce`), {
        code: 'INTERNAL',
      });
    }
  }
  return sorted;
}

function withoutProgress(options: WorkerPoolRunOptions): WorkerPoolRunOptions {
  return {
    ...options,
    onProgress: undefined,
    get deadline() {
      return options.deadline;
    },
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
