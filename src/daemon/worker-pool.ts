import os from 'node:os';
import { Worker, type TransferListItem } from 'node:worker_threads';
import type { SearchIndexProgressUpdate } from './protocol.js';
import { logSearchDaemonProcessError } from './supervise.js';
import { cliEntryScript, scriptExecArgv } from '../entry-scripts.js';

type DaemonWorkerKind = 'analyzer' | 'search' | 'embedding' | 'vector';

export type DaemonWorkerSlotDevice = { kind: 'cpu' } | { kind: 'cuda'; deviceId: number } | { kind: 'coreml' | 'dml' };

export type DaemonWorkerRequest = {
  type: string;
  payload?: unknown;
  transferList?: readonly TransferListItem[];
};

export type DaemonWorkerPoolStats = ReturnType<DaemonWorkerPool['stats']>;

export type WorkerPoolRunOptions = {
  deadline: number;
  cancellationId: string;
  requestId?: string;
  vault?: string;
  onProgress?: (progress: SearchIndexProgressUpdate) => void;
};

export type WorkerPoolOptions = {
  name: string;
  kind: DaemonWorkerKind;
  size: number;
  env?: NodeJS.ProcessEnv;
  workerScript?: string;
  maxQueueSize?: number;
  maxCrashRetries?: number;
  memoryLimitBytes?: number;
  heapGuardBytes?: number;
  rssGuardBytes?: number;
  rssGuardStrikes?: number;
  rssGuardExempt?: boolean;
  microbatchSize?: number;
  autoWarmup?: boolean;
  restartBackoffBaseMs?: number;
  restartBackoffCapMs?: number;
  slotDevices?: readonly DaemonWorkerSlotDevice[];
};

type WorkerEnvelope = {
  id: number;
  request: DaemonWorkerRequest;
};

type WorkerReply =
  | {
      id: number;
      ok: true;
      result: unknown;
      memory?: WorkerMemoryUsage;
      memoryRss: number;
    }
  | {
      id: number;
      ok: false;
      error: {
        code?: string;
        message: string;
      };
      memory?: WorkerMemoryUsage;
      memoryRss: number;
    }
  | {
      id: number;
      progress: SearchIndexProgressUpdate;
      memory?: WorkerMemoryUsage;
      memoryRss: number;
    };

type WorkerMemoryUsage = {
  rss?: number;
  heapTotal?: number;
  heapUsed?: number;
  external?: number;
  arrayBuffers?: number;
};

type QueueItem<T> = {
  id: number;
  request: DaemonWorkerRequest;
  options: WorkerPoolRunOptions;
  resolve(value: T): void;
  reject(error: Error): void;
  crashAttempts: number;
  targetSlotId?: number;
  targetSlotIndex?: number;
  timer?: NodeJS.Timeout;
};

type ReadyCallbacks = {
  resolveReady(): void;
  rejectReady(error: Error): void;
};

type WorkerSlot = {
  id: number;
  slotIndex: number;
  slotDevice: DaemonWorkerSlotDevice;
  worker: Worker;
  busy: QueueItem<unknown> | undefined;
  leased: boolean;
  restarting: boolean;
  ready: Promise<void>;
  readyState: boolean;
  warmupStarted: boolean;
  warmupResult: unknown;
  restartAttempts: number;
  completedJobs: number;
  rssGuardStrikes: number;
  lastMemory?: WorkerMemoryUsage;
  lastRestartReason?: string;
  lastRestartAt?: string;
};

type RestartPlan = {
  restartAttempts: number;
  delayMs: number;
};

const DEFAULT_MAX_QUEUE_SIZE = 1024;
const DEFAULT_MAX_CRASH_RETRIES = 2;
const DEFAULT_MICROBATCH_SIZE = 64;
const DEFAULT_WORKER_HEAP_GUARD_BYTES = 512 * 1024 * 1024;
const DEFAULT_RSS_GUARD_STRIKES = 3;
const MAX_CANCELLED_IDS = 4096;
const MAX_SLOT_RESTART_ATTEMPTS = 3;
const SLOT_RESTART_BACKOFF_BASE_MS = 100;
const SLOT_RESTART_BACKOFF_CAP_MS = 5_000;

export class DaemonWorkerPool {
  private readonly options: Required<WorkerPoolOptions>;
  private readonly queue: Array<QueueItem<unknown>> = [];
  private readonly slots: WorkerSlot[] = [];
  private readonly cancelled = new Set<string>();
  private idleAnalyzerTimer?: NodeJS.Timeout;
  private nextId = 1;
  private nextSlotId = 1;
  private lastVault: string | undefined;
  private closed = false;
  private restartCount = 0;
  private lastRestartReason: string | undefined;
  private lastRestartAt: string | undefined;
  private lastReadyError: Error | undefined;
  private recreationEpisodeFailures = 0;
  private coolDownUntil = 0;

  constructor(options: WorkerPoolOptions) {
    const requestedSize = Math.max(1, Math.floor(options.size));
    const size = Math.max(requestedSize, options.slotDevices?.length ?? 0);
    const slotDevices = normalizeSlotDevices(options.slotDevices, size);
    const env = options.env ?? process.env;
    const heapGuardBytes =
      options.heapGuardBytes ??
      options.memoryLimitBytes ??
      envBytes(env, 'OPTSIDIAN_SEARCH_WORKER_HEAP_GUARD_MB') ??
      envBytes(env, 'OPTSIDIAN_SEARCH_WORKER_MEMORY_MB') ??
      DEFAULT_WORKER_HEAP_GUARD_BYTES;
    this.options = {
      env,
      workerScript: cliEntryScript(),
      maxQueueSize: DEFAULT_MAX_QUEUE_SIZE,
      maxCrashRetries: DEFAULT_MAX_CRASH_RETRIES,
      microbatchSize: DEFAULT_MICROBATCH_SIZE,
      autoWarmup: true,
      ...options,
      restartBackoffBaseMs: options.restartBackoffBaseMs ?? SLOT_RESTART_BACKOFF_BASE_MS,
      restartBackoffCapMs: options.restartBackoffCapMs ?? SLOT_RESTART_BACKOFF_CAP_MS,
      memoryLimitBytes: heapGuardBytes,
      heapGuardBytes,
      rssGuardBytes: options.rssGuardBytes ?? envBytes(env, 'OPTSIDIAN_SEARCH_WORKER_RSS_GUARD_MB') ?? 0,
      rssGuardStrikes:
        options.rssGuardStrikes ??
        envNumber(env, 'OPTSIDIAN_SEARCH_WORKER_RSS_GUARD_STRIKES') ??
        DEFAULT_RSS_GUARD_STRIKES,
      rssGuardExempt: options.rssGuardExempt ?? false,
      slotDevices,
      size,
    };
    for (let index = 0; index < size; index += 1) this.slots.push(this.createSlot(index, 0));
  }

  get name(): string {
    return this.options.name;
  }

  get size(): number {
    return this.options.size;
  }

  get microbatchSize(): number {
    return this.options.microbatchSize;
  }

  async warmup<T = unknown>(minimumReady?: number): Promise<T[]> {
    this.recreateDeadPoolIfDue();
    const target = Math.max(1, Math.min(this.slots.length, Math.floor(minimumReady ?? this.slots.length)));
    while (!this.closed) {
      for (const slot of this.slots) this.startWarmup(slot);
      const ready = this.readySlots();
      if (ready.length >= target) return ready.map((slot) => slot.warmupResult as T);
      const pending = this.slots
        .filter((slot) => !slot.readyState && !slot.restarting)
        .map((slot) => slot.ready.catch(() => undefined));
      if (pending.length === 0) {
        if (this.slots.length < target)
          throw this.lastReadyError ?? poolError('INTERNAL', `${this.options.name} pool has no warmable workers`);
        await delay(10);
      } else {
        await Promise.race(pending);
      }
    }
    throw poolError('INTERNAL', `${this.options.name} pool is closed`);
  }

  cancel(cancellationId: string): void {
    this.rememberCancelled(cancellationId);
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const item = this.queue[index];
      if (item.options.cancellationId !== cancellationId) continue;
      this.queue.splice(index, 1);
      this.rejectItem(item, 'CANCELLED', 'worker job was cancelled before execution');
    }
    for (const slot of this.slots) {
      const item = slot.busy;
      if (!item || item.options.cancellationId !== cancellationId) continue;
      this.rejectItem(item, 'CANCELLED', 'worker job was cancelled during execution');
      slot.busy = undefined;
      this.restartSlot(slot, undefined, undefined, 'cancelled');
    }
  }

  run<T>(request: DaemonWorkerRequest, options: WorkerPoolRunOptions): Promise<T> {
    return this.enqueue(request, options);
  }

  runOnSlot<T>(request: DaemonWorkerRequest, options: WorkerPoolRunOptions, slotId: number): Promise<T> {
    return this.enqueue(request, options, slotId);
  }

  runOnSlotIndex<T>(request: DaemonWorkerRequest, options: WorkerPoolRunOptions, slotIndex: number): Promise<T> {
    return this.enqueue(request, options, undefined, slotIndex);
  }

  runOnAll<T>(request: DaemonWorkerRequest, options: WorkerPoolRunOptions): Promise<T[]> {
    return this.runOnSlots(request, options, this.slotIds());
  }

  runOnSlots<T>(request: DaemonWorkerRequest, options: WorkerPoolRunOptions, slotIds: readonly number[]): Promise<T[]> {
    return Promise.all(slotIds.map((slotId) => this.enqueue<T>(request, options, slotId)));
  }

  slotIds(): number[] {
    return this.slots.map((slot) => slot.id);
  }

  readySlotIds(): number[] {
    return this.readySlots().map((slot) => slot.id);
  }

  idleReadySlotIds(): number[] {
    return this.idleReadySlots().map((slot) => slot.id);
  }

  leaseIdleSlot(): number | undefined {
    if (this.closed) return undefined;
    const slot = this.idleSlot();
    if (!slot) return undefined;
    slot.leased = true;
    return slot.id;
  }

  releaseIdleSlot(slotId: number): boolean {
    const slot = this.slots.find((candidate) => candidate.id === slotId);
    if (!slot?.leased || slot.busy || slot.restarting) return false;
    slot.leased = false;
    this.drain();
    return true;
  }

  private enqueue<T>(
    request: DaemonWorkerRequest,
    options: WorkerPoolRunOptions,
    targetSlotId?: number,
    targetSlotIndex?: number,
  ): Promise<T> {
    if (this.closed) return Promise.reject(poolError('INTERNAL', `${this.options.name} pool is closed`));
    if (Date.now() >= options.deadline) {
      return Promise.reject(
        poolError('DEADLINE_EXCEEDED', `${this.options.name} queue deadline expired before admission`),
      );
    }
    if (this.cancelled.has(options.cancellationId)) {
      return Promise.reject(poolError('CANCELLED', `${this.options.name} request was cancelled before admission`));
    }
    this.recreateDeadPoolIfDue();
    if (this.queue.length >= this.options.maxQueueSize && this.idleSlot() === undefined) {
      return Promise.reject(poolError('BACKPRESSURE', `${this.options.name} queue is full`));
    }
    let target: WorkerSlot | undefined;
    if (targetSlotId !== undefined || targetSlotIndex !== undefined) {
      target =
        targetSlotId !== undefined
          ? this.slots.find((slot) => slot.id === targetSlotId)
          : this.slots.find((slot) => slot.slotIndex === targetSlotIndex);
      if (!target)
        return Promise.reject(poolError('INTERNAL', `${this.options.name} target worker is no longer available`));
      this.startWarmup(target);
    } else {
      for (const slot of this.slots) this.startWarmup(slot);
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const item: QueueItem<T> = {
        id,
        request,
        options,
        resolve,
        reject,
        crashAttempts: 0,
        targetSlotId,
        targetSlotIndex,
      };
      this.armDeadline(item);
      if (target?.leased && target.readyState && !target.busy && !target.restarting) {
        target.leased = false;
        this.dispatchItem(target, item);
        if (!target.busy) this.drain();
        return;
      }
      this.queue.push(item);
      this.drain();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.idleAnalyzerTimer);
    const closingMessage = `${this.options.name} pool is closing`;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (item) this.rejectItem(item, 'CANCELLED', closingMessage);
    }
    for (const slot of this.slots) {
      const item = slot.busy;
      if (!item) continue;
      slot.busy = undefined;
      this.rejectItem(item, 'CANCELLED', closingMessage);
    }
    await Promise.all(this.slots.map((slot) => slot.worker.terminate().catch(() => 0)));
  }

  stats() {
    return {
      name: this.options.name,
      kind: this.options.kind,
      workers: this.slots.length,
      queued: this.queue.length,
      active: this.slots.filter((slot) => this.slotOccupied(slot)).length,
      ready: this.readySlots().length,
      microbatchSize: this.options.microbatchSize,
      memoryLimitBytes: this.options.memoryLimitBytes,
      heapGuardBytes: this.options.heapGuardBytes,
      rssGuardBytes: this.options.rssGuardBytes || undefined,
      rssGuardStrikes: this.options.rssGuardBytes > 0 ? this.options.rssGuardStrikes : undefined,
      rssGuardExempt: this.options.rssGuardExempt || undefined,
      restarts: this.restartCount,
      lastRestartReason: this.lastRestartReason,
      lastRestartAt: this.lastRestartAt,
      processMemory: process.memoryUsage(),
      slots: this.slots.map((slot) => ({
        id: slot.id,
        slotIndex: slot.slotIndex,
        slotDevice: slot.slotDevice,
        ready: slot.readyState,
        warmupStarted: slot.warmupStarted,
        busy: this.slotOccupied(slot),
        ...(slot.busy
          ? {
              job: {
                type: slot.busy.request.type,
                ...(slot.busy.options.vault ? { vault: slot.busy.options.vault } : {}),
              },
            }
          : {}),
        restarting: slot.restarting,
        restartAttempts: slot.restartAttempts,
        completedJobs: slot.completedJobs,
        rssGuardStrikes: slot.rssGuardStrikes,
        lastMemory: slot.lastMemory,
        lastRestartReason: slot.lastRestartReason,
        lastRestartAt: slot.lastRestartAt,
      })),
    };
  }

  private createSlot(slotIndex: number, restartAttempts: number): WorkerSlot {
    const id = this.nextSlotId++;
    const slotDevice = this.options.slotDevices[slotIndex] ?? { kind: 'cpu' };
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    const worker = new Worker(this.options.workerScript, {
      workerData: {
        optsidianSearchWorker: true,
        kind: this.options.kind,
        poolName: this.options.name,
        slotIndex,
        slotDevice,
        env: this.options.env,
        microbatchSize: this.options.microbatchSize,
      },
      env: this.options.env,
      execArgv: scriptExecArgv(this.options.workerScript),
    });
    const slot: WorkerSlot = {
      id,
      slotIndex,
      slotDevice,
      worker,
      busy: undefined,
      leased: false,
      restarting: false,
      ready,
      readyState: false,
      warmupStarted: false,
      warmupResult: undefined,
      restartAttempts,
      completedJobs: 0,
      rssGuardStrikes: 0,
    };
    const readyCallbacks: ReadyCallbacks = { resolveReady, rejectReady };
    worker.on('message', (message: unknown) => {
      this.handleMessage(slot, message as WorkerReply, readyCallbacks);
    });
    worker.on('error', (error) => {
      const workerError = error instanceof Error ? error : new Error(String(error));
      this.handleWorkerFailure(slot, workerError, readyCallbacks);
    });
    worker.on('exit', (code) => {
      if (this.closed || slot.restarting) return;
      const error = poolError('INTERNAL', `${this.options.name} worker exited with code ${code}`);
      this.handleWorkerFailure(slot, error, readyCallbacks);
    });
    if (this.options.autoWarmup) this.startWarmup(slot);
    return slot;
  }

  private startWarmup(slot: WorkerSlot): void {
    if (slot.warmupStarted || slot.readyState || slot.restarting) return;
    slot.warmupStarted = true;
    this.postToWorker(slot, { id: 0, request: { type: 'warmup' } });
  }

  private recordMemory(slot: WorkerSlot, message: WorkerReply): void {
    slot.lastMemory = message.memory ?? {
      rss: message.memoryRss,
    };
  }

  private handleMessage(slot: WorkerSlot, message: WorkerReply, readyCallbacks: ReadyCallbacks): void {
    this.recordMemory(slot, message);
    if ('progress' in message) {
      const item = slot.busy;
      if (item && item.id === message.id) {
        try {
          item.options.onProgress?.(message.progress);
        } catch (error) {
          logSearchDaemonProcessError(`${this.options.name} worker progress callback failed`, error);
        }
      }
      return;
    }

    if (message.id === 0) {
      if (message.ok) {
        slot.warmupResult = message.result;
        slot.readyState = true;
        this.recordPoolRecovery();
        readyCallbacks.resolveReady();
        this.drain();
        if (this.options.kind === 'analyzer' && !this.options.autoWarmup) this.releaseIdleAnalyzersLater();
      } else {
        this.handleWarmupFailure(
          slot,
          poolError(message.error.code ?? 'INTERNAL', message.error.message),
          readyCallbacks,
        );
      }
      return;
    }

    const item = slot.busy;
    if (!item || item.id !== message.id) return;
    slot.busy = undefined;
    slot.restartAttempts = 0;
    this.clearDeadline(item);
    if (message.ok) {
      slot.completedJobs += 1;
      this.recordPoolRecovery();
      item.resolve(message.result);
      const restartReason = memoryRestartReason(message, slot, this.options);
      if (restartReason) this.restartSlot(slot, undefined, undefined, restartReason);
    } else {
      item.reject(poolError(message.error.code ?? 'INTERNAL', message.error.message));
    }
    this.drain();
    if (this.options.kind === 'analyzer' && !this.options.autoWarmup) this.releaseIdleAnalyzersLater();
  }

  private releaseIdleAnalyzersLater() {
    clearTimeout(this.idleAnalyzerTimer);
    this.idleAnalyzerTimer = setTimeout(() => {
      if (
        this.closed ||
        this.queue.length ||
        this.slots.some((slot) => !slot.readyState || this.slotOccupied(slot) || slot.restarting)
      )
        return;
      // Disposing the model alone leaves the WASM heap reserved by its worker.
      // The next job recreates the lazy pool on demand.
      for (const slot of this.slots.splice(0)) {
        slot.restarting = true;
        void slot.worker.terminate().catch(() => undefined);
      }
    }, 30000);
    this.idleAnalyzerTimer.unref();
  }

  private handleWarmupFailure(slot: WorkerSlot, error: Error, readyCallbacks: ReadyCallbacks): void {
    this.lastReadyError = error;
    if (!slot.restarting) {
      slot.restarting = true;
      const index = this.slots.indexOf(slot);
      if (index >= 0) this.slots.splice(index, 1);
      this.recordSlotRetirement();
      void slot.worker.terminate().catch(() => 0);
    }
    readyCallbacks.rejectReady(error);
    this.drain();
  }

  private handleWorkerFailure(slot: WorkerSlot, error: Error, readyCallbacks?: ReadyCallbacks): void {
    if (!slot.readyState) this.lastReadyError = error;
    const item = slot.busy;
    slot.busy = undefined;
    slot.leased = false;
    if (item) {
      this.clearDeadline(item);
      if (item.crashAttempts < this.options.maxCrashRetries && Date.now() < item.options.deadline) {
        item.crashAttempts += 1;
        if (item.targetSlotId === slot.id) delete item.targetSlotId;
        this.armDeadline(item);
        this.queue.unshift(item);
      } else {
        item.reject(
          poolError('INTERNAL', `${this.options.name} worker crash retry budget exhausted: ${error.message}`),
        );
      }
    }
    this.restartSlot(slot, error, readyCallbacks, error.message);
  }

  private restartSlot(slot: WorkerSlot, error?: Error, readyCallbacks?: ReadyCallbacks, reason?: string): void {
    const previousSlotId = slot.id;
    const restartError = error ?? poolError('INTERNAL', `${this.options.name} worker restart failed`);
    if (this.closed) {
      readyCallbacks?.rejectReady(restartError);
      return;
    }
    if (slot.restarting) return;
    const plan = this.restartPlan(slot);
    slot.restarting = true;
    slot.leased = false;
    if (!slot.readyState) readyCallbacks?.rejectReady(restartError);
    const restartReason = reason ?? error?.message ?? 'restart';
    const restartedAt = new Date().toISOString();
    slot.lastRestartReason = restartReason;
    slot.lastRestartAt = restartedAt;
    this.restartCount += 1;
    this.lastRestartReason = restartReason;
    this.lastRestartAt = restartedAt;
    if (!plan) {
      this.retargetQueuedItems(previousSlotId);
      void slot.worker
        .terminate()
        .catch(() => 0)
        .finally(() => {
          const index = this.slots.indexOf(slot);
          if (index >= 0) {
            this.slots.splice(index, 1);
            this.recordSlotRetirement();
          }
        });
      return;
    }
    void slot.worker
      .terminate()
      .catch(() => 0)
      .finally(() => {
        const index = this.slots.indexOf(slot);
        if (index >= 0 && !this.closed) {
          const timer = setTimeout(() => {
            if (this.closed) {
              readyCallbacks?.rejectReady(restartError);
              return;
            }
            const replacement = this.createSlot(slot.slotIndex, plan.restartAttempts);
            this.slots[index] = replacement;
            this.retargetQueuedItems(previousSlotId, replacement.id);
            if (slot.warmupStarted) this.startWarmup(replacement);
            void replacement.ready.then(
              () => {
                this.drain();
              },
              () => {},
            );
          }, plan.delayMs);
          timer.unref();
        } else {
          readyCallbacks?.rejectReady(restartError);
        }
      });
  }

  private retargetQueuedItems(previousSlotId: number, nextSlotId?: number): void {
    for (const item of this.queue) {
      if (item.targetSlotId !== previousSlotId) continue;
      if (nextSlotId === undefined) delete item.targetSlotId;
      else item.targetSlotId = nextSlotId;
    }
  }

  private recreateDeadPoolIfDue(): void {
    if (this.closed || this.slots.length > 0) return;
    const now = Date.now();
    if (now < this.coolDownUntil) return;
    this.recreationEpisodeFailures += 1;
    this.coolDownUntil =
      now +
      restartBackoffMs(
        this.recreationEpisodeFailures,
        this.options.restartBackoffBaseMs,
        this.options.restartBackoffCapMs,
      );
    for (let index = 0; index < this.options.size; index += 1) this.slots.push(this.createSlot(index, 0));
  }

  private recordPoolRecovery(): void {
    this.recreationEpisodeFailures = 0;
    this.coolDownUntil = 0;
  }

  private recordSlotRetirement(): void {
    if (this.closed || this.slots.length > 0) return;
    if (this.recreationEpisodeFailures > 0) {
      this.coolDownUntil = Math.max(
        this.coolDownUntil,
        Date.now() +
          restartBackoffMs(
            this.recreationEpisodeFailures,
            this.options.restartBackoffBaseMs,
            this.options.restartBackoffCapMs,
          ),
      );
    }
    this.drain();
  }

  private drain(): void {
    if (this.closed) return;
    for (const slot of this.slots) {
      if (!slot.readyState || this.slotOccupied(slot) || slot.restarting) continue;
      const item = this.dequeueRunnable(slot);
      if (!item) continue;
      this.dispatchItem(slot, item);
    }
  }

  private dispatchItem(slot: WorkerSlot, item: QueueItem<unknown>): void {
    if (Date.now() >= item.options.deadline) {
      this.rejectItem(item, 'DEADLINE_EXCEEDED', `${this.options.name} queue deadline expired before execution`);
      return;
    }
    if (this.cancelled.has(item.options.cancellationId)) {
      this.rejectItem(item, 'CANCELLED', `${this.options.name} request was cancelled before execution`);
      return;
    }
    slot.busy = item;
    this.postToWorker(slot, { id: item.id, request: item.request });
  }

  private postToWorker(slot: WorkerSlot, envelope: WorkerEnvelope): void {
    const { transferList, ...request } = envelope.request;
    slot.worker.postMessage({ id: envelope.id, request } satisfies WorkerEnvelope, transferList ?? []);
  }

  // drain calls this per idle slot, so the scan is O(slots × queue); the queue is expected to stay small.
  private dequeueRunnable(slot: WorkerSlot): QueueItem<unknown> | undefined {
    if (this.queue.length === 0) return undefined;
    const targeted = this.dequeueTargetedRunnable(slot);
    if (targeted) return targeted;
    const runnable = this.queue.filter((item) => item.targetSlotId === undefined && item.targetSlotIndex === undefined);
    const vaults = [...new Set(runnable.map((item) => item.options.vault ?? ''))];
    const start = this.lastVault === undefined ? 0 : Math.max(0, vaults.indexOf(this.lastVault) + 1);
    const orderedVaults = [...vaults.slice(start), ...vaults.slice(0, start)];
    for (const vault of orderedVaults) {
      const index = this.queue.findIndex(
        (item) =>
          item.targetSlotId === undefined && item.targetSlotIndex === undefined && (item.options.vault ?? '') === vault,
      );
      if (index < 0) continue;
      const [item] = this.queue.splice(index, 1);
      this.lastVault = vault;
      return item;
    }
    const genericIndex = this.queue.findIndex(
      (item) => item.targetSlotId === undefined && item.targetSlotIndex === undefined,
    );
    if (genericIndex < 0) return undefined;
    const [item] = this.queue.splice(genericIndex, 1);
    return item;
  }

  private dequeueTargetedRunnable(slot: WorkerSlot): QueueItem<unknown> | undefined {
    const index = this.queue.findIndex(
      (item) => item.targetSlotId === slot.id || item.targetSlotIndex === slot.slotIndex,
    );
    if (index < 0) return undefined;
    const [item] = this.queue.splice(index, 1);
    return item;
  }

  private idleSlot(): WorkerSlot | undefined {
    return this.idleReadySlots()[0];
  }

  private idleReadySlots(): WorkerSlot[] {
    return this.slots.filter((slot) => slot.readyState && !this.slotOccupied(slot) && !slot.restarting);
  }

  private slotOccupied(slot: WorkerSlot): boolean {
    return slot.busy !== undefined || slot.leased;
  }

  private readySlots(): WorkerSlot[] {
    return this.slots.filter((slot) => slot.readyState && !slot.restarting);
  }

  private armDeadline(item: QueueItem<unknown>): void {
    this.clearDeadline(item);
    const remaining = item.options.deadline - Date.now();
    item.timer = setTimeout(
      () => {
        if (item.options.deadline > Date.now()) {
          this.armDeadline(item);
          return;
        }
        const queuedIndex = this.queue.indexOf(item);
        if (queuedIndex >= 0) this.queue.splice(queuedIndex, 1);
        for (const slot of this.slots) {
          if (slot.busy !== item) continue;
          slot.busy = undefined;
          this.restartSlot(
            slot,
            poolError('DEADLINE_EXCEEDED', `${this.options.name} deadline expired`),
            undefined,
            'deadline',
          );
        }
        this.rejectItem(item, 'DEADLINE_EXCEEDED', `${this.options.name} deadline expired`);
      },
      Math.max(1, remaining),
    );
    item.timer.unref();
  }

  private clearDeadline(item: QueueItem<unknown>): void {
    if (!item.timer) return;
    clearTimeout(item.timer);
    item.timer = undefined;
  }

  private rejectItem(item: QueueItem<unknown>, code: string, message: string): void {
    this.clearDeadline(item);
    item.reject(poolError(code, message));
  }

  private rememberCancelled(cancellationId: string): void {
    this.cancelled.delete(cancellationId);
    this.cancelled.add(cancellationId);
    while (this.cancelled.size > MAX_CANCELLED_IDS) {
      const oldest = this.cancelled.values().next();
      if (oldest.done) break;
      this.cancelled.delete(oldest.value);
    }
  }

  private restartPlan(slot: WorkerSlot): RestartPlan | undefined {
    if (slot.restartAttempts < MAX_SLOT_RESTART_ATTEMPTS) {
      const restartAttempts = slot.restartAttempts + 1;
      return {
        restartAttempts,
        delayMs: restartBackoffMs(restartAttempts, this.options.restartBackoffBaseMs, this.options.restartBackoffCapMs),
      };
    }
    return undefined;
  }
}

function logicalCpuWorkerBudget(): number {
  return Math.max(4, os.availableParallelism?.() ?? os.cpus().length ?? 4);
}

export function defaultSearchExecutionWorkerCount(cpuCores = logicalCpuWorkerBudget()): number {
  return Math.max(1, Math.min(4, Math.floor(cpuCores / 4)));
}

export function workerCountFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  return optionalWorkerCountFromEnv(env, key) ?? Math.max(1, fallback);
}

export function optionalWorkerCountFromEnv(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) return undefined;
  return Math.max(1, Number(raw));
}

function envBytes(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Math.max(1, Number(raw)) * 1024 * 1024;
}

function envNumber(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Math.max(1, Number(raw));
}

function normalizeSlotDevices(
  devices: readonly DaemonWorkerSlotDevice[] | undefined,
  size: number,
): DaemonWorkerSlotDevice[] {
  const normalized = [...(devices ?? [])].map((device) => normalizeSlotDevice(device));
  while (normalized.length < size) normalized.push({ kind: 'cpu' });
  return normalized.slice(0, size);
}

function normalizeSlotDevice(device: DaemonWorkerSlotDevice): DaemonWorkerSlotDevice {
  if (device.kind === 'cuda') return { kind: 'cuda', deviceId: Math.max(0, Math.floor(device.deviceId)) };
  return { kind: device.kind };
}

function memoryRestartReason(
  message: WorkerReply,
  slot: WorkerSlot,
  options: Required<WorkerPoolOptions>,
): string | undefined {
  const heapUsed = message.memory?.heapUsed;
  if (typeof heapUsed === 'number' && heapUsed > options.heapGuardBytes) {
    return `heap guard exceeded (${heapUsed} > ${options.heapGuardBytes})`;
  }
  const rss = message.memory?.rss ?? message.memoryRss;
  if (options.rssGuardExempt) return undefined;
  if (options.rssGuardBytes <= 0 || rss <= options.rssGuardBytes) {
    slot.rssGuardStrikes = 0;
    return undefined;
  }
  slot.rssGuardStrikes += 1;
  if (slot.rssGuardStrikes < options.rssGuardStrikes) return undefined;
  return `rss guard exceeded (${rss} > ${options.rssGuardBytes})`;
}

function restartBackoffMs(attempts: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempts - 1));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function poolError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
