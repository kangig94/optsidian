import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type {
  CompactResult,
  ControlDaemonMethod,
  ControlDaemonRequest,
  ExplainRequestPayload,
  ExplainResult,
  HeartbeatResult,
  PruneRequestPayload,
  RefreshResult,
  QueryDaemonMethod,
  QueryDaemonRequest,
  RetrieveRequestPayload,
  SearchRequestPayload,
  ShutdownResult,
  StatusResult,
  VaultRequestPayload,
} from './protocol.js';
import {
  controlDeadlineFromNow,
  queryDeadlineFromNow,
  SEARCH_DAEMON_DEFAULT_READY_TIMEOUT_MS,
  SEARCH_DAEMON_HEARTBEAT_DEADLINE_MS,
  SEARCH_DAEMON_PULSE_STALENESS_MS,
  SEARCH_DAEMON_PROTOCOL_VERSION,
  vaultLifecycleDeadlineMs,
  type ControlDaemonResultByMethod,
  type QueryDaemonResultByMethod,
} from './protocol.js';
import { connectRpc, type RpcConnection } from './transport.js';
import {
  createOwnerRecord,
  createOwnerRegistry,
  defaultSearchDaemonBinaryPath,
  desiredOwnerIdentity,
  ownerMatchesDesired,
  ownerSharesDesiredSlot,
  randomIncarnationId,
  randomSocketNonce,
  socketPathForOwner,
  startupGraceMs,
  tryClaimSuccessor,
  type SuccessorHealthProof,
  type OwnerPulse,
  type OwnerRecord,
  type OwnerRegistry,
} from './owner-registry.js';
import { createProcessToken, isAlive } from '../core/lifecycle/process-token.js';
import { RuntimeError } from '../errors.js';
import type {
  SearchIndexMutationResult,
  SearchIndexPruneResult,
  SearchIndexWarmResult,
  RetrieveResult,
  SearchResult,
} from '../core/types.js';
import { vaultRealpath, walkFiles } from '../core/path.js';
import { effectiveSearchRuntimeProfile, type SearchRuntimeProfile } from './runtime-profile.js';
import { scriptExecArgv } from '../entry-scripts.js';

export type SearchDaemonClient = {
  retrieve(request: RetrieveClientRequest): Promise<RetrieveResult>;
  search(request: SearchClientRequest): Promise<SearchResult & { snapshotId?: string }>;
  explain(request: ExplainClientRequest): Promise<ExplainResult>;
  status(options?: ClientRequestOptions): Promise<StatusResult>;
  heartbeat(options?: ClientRequestOptions): Promise<HeartbeatResult>;
  loadVault(request: VaultClientRequest): Promise<SearchIndexWarmResult>;
  rebuild(request: VaultClientRequest): Promise<SearchIndexMutationResult>;
  refresh(request: VaultClientRequest): Promise<RefreshResult>;
  compact(request: VaultClientRequest): Promise<CompactResult>;
  clear(request: VaultClientRequest): Promise<SearchIndexMutationResult>;
  prune(request?: PruneClientRequest): Promise<SearchIndexPruneResult>;
  shutdown(options?: ClientRequestOptions): Promise<ShutdownResult>;
};

type ClientRequestOptions = {
  deadlineMs?: number;
  cancellationId?: string;
  traceId?: string;
};

type RpcTiming = ClientRequestOptions & { renewOnProgress?: boolean };

type SearchClientRequest = SearchRequestPayload & ClientRequestOptions;
type ExplainClientRequest = ExplainRequestPayload & ClientRequestOptions;
type RetrieveClientRequest = RetrieveRequestPayload & ClientRequestOptions;
type VaultClientRequest = VaultRequestPayload & ClientRequestOptions;
type PruneClientRequest = PruneRequestPayload & ClientRequestOptions;

export type SearchDaemonClientOptions = {
  runtimeDir?: string;
  binaryPath?: string;
  readyTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  registry?: OwnerRegistry;
  runtimeProfile?: SearchRuntimeProfile;
  now?: () => number;
  spawnDaemon?(
    record: OwnerRecord,
    successorEnv: Record<string, string>,
  ): Promise<{ pid?: number } | void> | { pid?: number } | void;
  connect?(record: OwnerRecord): Promise<RpcConnection> | RpcConnection;
};

export function createSearchDaemonClient(options: SearchDaemonClientOptions = {}): SearchDaemonClient {
  const env = options.env ?? process.env;
  const binaryPath = options.binaryPath ?? defaultSearchDaemonBinaryPath(env);
  const desired = desiredOwnerIdentity(binaryPath, env);
  const registry = options.registry ?? createOwnerRegistry({ runtimeDir: options.runtimeDir, env, desired });
  const runtimeProfile = options.runtimeProfile ?? effectiveSearchRuntimeProfile(process.cwd(), env);
  const readyTimeoutMs = options.readyTimeoutMs ?? SEARCH_DAEMON_DEFAULT_READY_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const connect = options.connect ?? ((owner: OwnerRecord) => connectRpc(owner.socketPath));
  const spawnDaemon =
    options.spawnDaemon ??
    ((record: OwnerRecord, successorEnv: Record<string, string>) =>
      spawnDefaultDaemon(binaryPath, record, registry.runtimeDir, env, successorEnv));

  async function ensureReady(deadline: number): Promise<OwnerRecord> {
    let spawnedForThisPass = false;
    let lastError: unknown;
    while (now() < deadline) {
      const current = registry.readOwner();
      let observedOwner: OwnerRecord | undefined;
      let healthProof: SuccessorHealthProof | undefined;
      if (current && ownerSharesDesiredSlot(current, desired)) {
        const verdict = await ownerVerdict(current, deadline);
        if (verdict.kind === 'use') return verdict.owner;
        if (verdict.kind === 'wait') {
          lastError = verdict.error;
          await waitForRegistryChange(deadline, now);
          continue;
        }
        if (verdict.kind === 'replace') {
          lastError = verdict.error;
          observedOwner = current;
          healthProof = verdict.healthProof;
        }
      } else if (current) {
        observedOwner = current;
        healthProof = { kind: 'identity-mismatch', observedAtMs: now() };
      } else {
        healthProof = { kind: 'cold', observedAtMs: now() };
      }

      if (!spawnedForThisPass) {
        const spawned = await spawnOwner(observedOwner, healthProof ?? { kind: 'cold', observedAtMs: now() }, deadline);
        spawnedForThisPass = spawned;
      } else {
        await waitForRegistryChange(deadline, now);
      }
    }
    throw daemonUnavailable(
      `search daemon did not become ready before deadline${lastError ? `: ${errorMessage(lastError)}` : ''}`,
    );
  }

  async function ownerVerdict(
    owner: OwnerRecord,
    deadline: number,
  ): Promise<
    | { kind: 'use'; owner: OwnerRecord }
    | { kind: 'wait'; error?: unknown }
    | { kind: 'replace'; healthProof: SuccessorHealthProof; error?: unknown }
  > {
    const observedAtMs = now();
    if (!ownerMatchesDesired(owner, desired)) {
      return { kind: 'replace', healthProof: { kind: 'identity-mismatch', observedAtMs } };
    }
    const pulseProof = readOwnerPulseProof(registry, owner, { nowMs: observedAtMs });
    if (pulseProof.valid && pulseProof.pulse.phase === 'draining') {
      return { kind: 'replace', healthProof: { kind: 'draining', observedAtMs } };
    }
    const withinGrace = ownerWithinStartupGrace(owner, observedAtMs, startupGraceMs(env));
    try {
      const heartbeat = await heartbeatOnce(
        owner,
        Math.min(SEARCH_DAEMON_HEARTBEAT_DEADLINE_MS, Math.max(1, deadline - now())),
      );
      const heartbeatOwner = heartbeat.owner;
      if (!heartbeatOwner || !ownerMatchesDesired(heartbeatOwner, desired)) {
        return { kind: 'replace', healthProof: { kind: 'identity-mismatch', observedAtMs } };
      }
      if (heartbeat.phase === 'draining') {
        return { kind: 'replace', healthProof: { kind: 'draining', observedAtMs } };
      }
      if (heartbeat.phase === 'ready') return { kind: 'use', owner: heartbeatOwner };
      if (heartbeat.phase === 'starting') {
        if (withinGrace || pulseProof.valid) return { kind: 'wait' };
        return {
          kind: 'replace',
          healthProof: { kind: 'wedged', observedAtMs, startupGraceExpired: true },
        };
      }
      return { kind: 'wait' };
    } catch (error) {
      if (isSemanticError(error)) throw error;
      if (pulseProof.valid) {
        return { kind: 'wait', error };
      }
      if (withinGrace) return { kind: 'wait', error };
      return {
        kind: 'replace',
        healthProof: { kind: 'wedged', observedAtMs, startupGraceExpired: !withinGrace, error },
        error,
      };
    }
  }

  async function spawnOwner(
    observedOwner: OwnerRecord | undefined,
    healthProof: SuccessorHealthProof,
    deadline: number,
  ): Promise<boolean> {
    const intended = createOwnerRecord(
      desired,
      // A per-spawn nonce gives each incarnation its own socket path, so a superseded daemon's exit
      // unlinks only its own file — never the successor's — and spawns never contend for one path.
      socketPathForOwner(registry.runtimeDir, desired, randomSocketNonce()),
      0,
      randomIncarnationId(),
      process.pid,
      new Date(now()).toISOString(),
    );
    const successor = await tryClaimSuccessor(registry, observedOwner, healthProof, {
      desired,
      intendedOwner: intended,
      deadlineMs: deadline,
      now,
      env,
      token: createProcessToken(process.pid),
    });
    if (successor.kind === 'wait') {
      if (successor.reason === 'backoff' && successor.untilMs !== undefined) {
        await waitForRegistryChange(Math.min(deadline, successor.untilMs), now);
      }
      return false;
    }
    if (successor.kind === 'unavailable') throw successor.error;
    try {
      await spawnDaemon(intended, successor.handle.childEnv);
      return true;
    } catch (error) {
      successor.handle.markSpawnFailure(error);
      throw daemonUnavailable(`search daemon could not start or become ready: ${errorMessage(error)}`);
    }
  }

  async function heartbeatOnce(owner: OwnerRecord, deadlineMs: number): Promise<HeartbeatResult> {
    return requestOnce(owner, 'query', 'Heartbeat', {}, { deadlineMs });
  }

  async function requestOnce<M extends QueryDaemonMethod>(
    owner: OwnerRecord,
    capability: 'query',
    method: M,
    payload: Extract<QueryDaemonRequest, { method: M }>['payload'],
    options?: ClientRequestOptions,
  ): Promise<QueryDaemonResultByMethod[M]>;
  async function requestOnce<M extends ControlDaemonMethod>(
    owner: OwnerRecord,
    capability: 'control',
    method: M,
    payload: Extract<ControlDaemonRequest, { method: M }>['payload'],
    options?: ClientRequestOptions,
  ): Promise<ControlDaemonResultByMethod[M]>;
  async function requestOnce(
    owner: OwnerRecord,
    capability: 'query' | 'control',
    method: QueryDaemonMethod | ControlDaemonMethod,
    payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
    options: RpcTiming = {},
  ): Promise<unknown> {
    const connection = await connect(owner);
    try {
      const request = makeRpcRequest(owner, capability, method, payload, options);
      return await connection.request(request);
    } finally {
      await connection.close();
    }
  }

  async function withDaemon<M extends QueryDaemonMethod>(
    capability: 'query',
    method: M,
    payload: Extract<QueryDaemonRequest, { method: M }>['payload'],
    options?: ClientRequestOptions,
  ): Promise<QueryDaemonResultByMethod[M]>;
  async function withDaemon<M extends ControlDaemonMethod>(
    capability: 'control',
    method: M,
    payload: Extract<ControlDaemonRequest, { method: M }>['payload'],
    options?: ClientRequestOptions,
  ): Promise<ControlDaemonResultByMethod[M]>;
  async function withDaemon(
    capability: 'query' | 'control',
    method: QueryDaemonMethod | ControlDaemonMethod,
    payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
    options: ClientRequestOptions = {},
  ): Promise<unknown> {
    // The lifecycle and the RPC use the same vault-size estimate, including on retry.
    const timing: RpcTiming = {
      ...options,
      deadlineMs: requestDeadlineMs(method, payload, options),
      renewOnProgress: options.deadlineMs === undefined && (method === 'Rebuild' || method === 'Refresh'),
    };
    const deadline =
      now() + (options.deadlineMs ?? lifecycleDeadlineMs(capability, method, timing.deadlineMs, readyTimeoutMs));
    let lastError: unknown;
    const send = requestOnce as (
      owner: OwnerRecord,
      capability: 'query' | 'control',
      method: QueryDaemonMethod | ControlDaemonMethod,
      payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
      options?: ClientRequestOptions,
    ) => Promise<unknown>;
    while (now() < deadline) {
      const owner = await ensureReady(deadline);
      try {
        return await send(owner, capability, method, payload, timing);
      } catch (error) {
        if (!isLifecycleError(error)) throw error;
        lastError = error;
      }
    }
    throw daemonUnavailable(
      `search daemon request did not complete before deadline${lastError ? `: ${errorMessage(lastError)}` : ''}`,
    );
  }

  async function queryReady<M extends QueryDaemonMethod>(
    method: M,
    payload: Extract<QueryDaemonRequest, { method: M }>['payload'],
    options: ClientRequestOptions = {},
  ): Promise<QueryDaemonResultByMethod[M]> {
    return (await callWithDaemon('query', method, payload, options)) as QueryDaemonResultByMethod[M];
  }

  async function controlReady<M extends ControlDaemonMethod>(
    method: M,
    payload: Extract<ControlDaemonRequest, { method: M }>['payload'],
    options: ClientRequestOptions = {},
  ): Promise<ControlDaemonResultByMethod[M]> {
    return (await callWithDaemon('control', method, payload, options)) as ControlDaemonResultByMethod[M];
  }

  const callWithDaemon = withDaemon as (
    capability: 'query' | 'control',
    method: QueryDaemonMethod | ControlDaemonMethod,
    payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
    options?: ClientRequestOptions,
  ) => Promise<unknown>;

  return {
    retrieve(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return queryReady('Retrieve', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    search(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      if (payload.retrieval === 'vector' || payload.retrieval === 'hybrid') {
        return queryReady('Retrieve', withRuntimeProfile(searchPayloadToRetrieve(payload), runtimeProfile), {
          deadlineMs,
          cancellationId,
          traceId,
        }).then(searchResultFromRetrieve);
      }
      return queryReady('Search', withRuntimeProfile(payload, runtimeProfile), { deadlineMs, cancellationId, traceId });
    },
    explain(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return queryReady(
        'Retrieve',
        withRuntimeProfile({ ...searchPayloadToRetrieve(payload), debug: true, explain: true }, runtimeProfile),
        { deadlineMs, cancellationId, traceId },
      ).then((result): ExplainResult => {
        if (result.status !== 'ready' || !result.explainTrace) {
          throw Object.assign(new Error('explain requires a ready retrieve result with explain trace'), {
            code: 'SEARCH_DAEMON_NOT_READY',
          });
        }
        return {
          ok: true,
          command: 'explain',
          snapshotId: result.snapshotId,
          search: searchResultFromRetrieve(result),
          trace: result.explainTrace,
        };
      });
    },
    status(options = {}) {
      return withDaemon('query', 'Status', {}, options);
    },
    heartbeat(options = {}) {
      return withDaemon('query', 'Heartbeat', {}, options);
    },
    loadVault(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('LoadVault', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    rebuild(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('Rebuild', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    refresh(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('Refresh', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    compact(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('Compact', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    clear(request) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('Clear', withRuntimeProfile(payload, runtimeProfile), {
        deadlineMs,
        cancellationId,
        traceId,
      });
    },
    prune(request = {}) {
      const { deadlineMs, cancellationId, traceId, ...payload } = request;
      return controlReady('Prune', payload, { deadlineMs, cancellationId, traceId });
    },
    shutdown(options = {}) {
      return withDaemon('control', 'Shutdown', {}, options);
    },
  };
}

const DAEMON_STOP_TIMEOUT_MS = 30_000;

/** Stops this install's search daemon and waits for its process to end. Never starts one. */
export async function stopSearchDaemon(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const desired = desiredOwnerIdentity(defaultSearchDaemonBinaryPath(env), env);
  const owner = createOwnerRegistry({ env, desired }).readOwner();
  if (!owner) return;
  const daemon = createProcessToken(owner.pid);
  let connection: RpcConnection;
  try {
    connection = await connectRpc(owner.socketPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return; // The record outlived its daemon.
    throw error;
  }
  try {
    await connection.request(makeRpcRequest(owner, 'control', 'Shutdown', {}, {}));
  } finally {
    await connection.close();
  }
  const deadline = Date.now() + DAEMON_STOP_TIMEOUT_MS;
  while (isAlive(daemon)) {
    if (Date.now() >= deadline) throw new RuntimeError(`Search daemon (pid ${owner.pid}) did not stop; retry shortly.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

type OwnerPulseProofInvalidReason =
  | 'missing'
  | 'unreadable'
  | 'incarnation-mismatch'
  | 'epoch-mismatch'
  | 'socket-mismatch'
  | 'invalid-updated-at'
  | 'stale';

export type OwnerPulseProof =
  | { valid: true; pulse: OwnerPulse; ageMs: number }
  | { valid: false; reason: OwnerPulseProofInvalidReason; pulse?: OwnerPulse; ageMs?: number; error?: unknown };

export type OwnerPulseProofOptions = {
  nowMs?: number;
};

export function readOwnerPulseProof(
  registry: Pick<OwnerRegistry, 'readOwnerPulse'>,
  observedOwner: OwnerRecord,
  options: OwnerPulseProofOptions = {},
): OwnerPulseProof {
  let pulse: OwnerPulse | undefined;
  try {
    pulse = registry.readOwnerPulse();
  } catch (error) {
    return { valid: false, reason: 'unreadable', error };
  }
  if (!pulse) return { valid: false, reason: 'missing' };
  if (pulse.incarnationId !== observedOwner.incarnationId) {
    return { valid: false, reason: 'incarnation-mismatch', pulse };
  }
  if (pulse.epoch !== observedOwner.epoch) return { valid: false, reason: 'epoch-mismatch', pulse };
  if (pulse.socket !== observedOwner.socketPath) return { valid: false, reason: 'socket-mismatch', pulse };

  const updatedAtMs = Date.parse(pulse.updatedAt);
  if (!Number.isFinite(updatedAtMs)) return { valid: false, reason: 'invalid-updated-at', pulse };
  const nowMs = options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const ageMs = Math.max(0, nowMs - updatedAtMs);
  if (ageMs > SEARCH_DAEMON_PULSE_STALENESS_MS) return { valid: false, reason: 'stale', pulse, ageMs };
  return { valid: true, pulse, ageMs };
}

function ownerWithinStartupGrace(owner: OwnerRecord, nowMs: number, graceMs = startupGraceMs()): boolean {
  const startedAtMs = Date.parse(owner.startedAt);
  return Number.isFinite(startedAtMs) && nowMs - startedAtMs <= graceMs;
}

function withRuntimeProfile<T extends { profile?: SearchRuntimeProfile }>(
  payload: T,
  profile: SearchRuntimeProfile,
): T {
  return {
    ...payload,
    profile: payload.profile ?? profile,
  };
}

function makeRpcRequest(
  owner: OwnerRecord,
  capability: 'query' | 'control',
  method: QueryDaemonMethod | ControlDaemonMethod,
  payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
  options: RpcTiming,
): QueryDaemonRequest | ControlDaemonRequest {
  const deadline =
    capability === 'query'
      ? queryDeadlineFromNow(method as QueryDaemonMethod, options.deadlineMs)
      : controlDeadlineFromNow(method as ControlDaemonMethod, options.deadlineMs);
  return {
    protocolVersion: SEARCH_DAEMON_PROTOCOL_VERSION,
    requestId: crypto.randomUUID(),
    method,
    deadline,
    ...(options.renewOnProgress ? { renewOnProgress: true } : {}),
    ...(options.cancellationId ? { cancellationId: options.cancellationId } : {}),
    ...(options.traceId ? { traceId: options.traceId } : {}),
    ...incarnationField(method, owner),
    payload,
  } as QueryDaemonRequest | ControlDaemonRequest;
}

function requestDeadlineMs(
  method: QueryDaemonMethod | ControlDaemonMethod,
  payload: QueryDaemonRequest['payload'] | ControlDaemonRequest['payload'],
  options: ClientRequestOptions,
): number | undefined {
  if (options.deadlineMs !== undefined) return options.deadlineMs;
  if (mayBuildIndex(method) && 'vault' in payload && typeof payload.vault === 'string') {
    const stats = vaultMarkdownStats(payload.vault);
    if (stats !== undefined) return vaultLifecycleDeadlineMs(stats.fileCount, stats.byteCount);
  }
  return undefined;
}

function lifecycleDeadlineMs(
  capability: 'query' | 'control',
  method: QueryDaemonMethod | ControlDaemonMethod,
  requestMs: number | undefined,
  readyTimeoutMs: number,
): number {
  if (requestMs !== undefined) return Math.max(requestMs, readyTimeoutMs);
  const defaultMs =
    capability === 'query'
      ? queryDeadlineFromNow(method as QueryDaemonMethod, undefined, 0)
      : controlDeadlineFromNow(method as ControlDaemonMethod, undefined, 0);
  return Math.max(defaultMs, readyTimeoutMs);
}

function incarnationField(
  method: QueryDaemonMethod | ControlDaemonMethod,
  owner: OwnerRecord,
): { incarnation?: string } {
  if (method === 'Status' || method === 'WaitReady') return {};
  return { incarnation: owner.incarnationId };
}

// The first search of a vault builds its index too. Giving up early would throw that build away, so no
// later search could finish it either.
const INDEX_BUILDING_METHODS: ReadonlySet<QueryDaemonMethod | ControlDaemonMethod> = new Set([
  'Search',
  'Retrieve',
  'LoadVault',
  'Rebuild',
  'Refresh',
  'Compact',
  'Clear',
]);

function mayBuildIndex(method: QueryDaemonMethod | ControlDaemonMethod): boolean {
  return INDEX_BUILDING_METHODS.has(method);
}

function searchPayloadToRetrieve(payload: SearchRequestPayload): RetrieveRequestPayload {
  return {
    ...payload,
    origin: 'text',
    text: payload.query,
    query: payload.query,
  };
}

function searchResultFromRetrieve(result: RetrieveResult): SearchResult & { snapshotId?: string } {
  return {
    ok: true,
    command: 'search',
    schemaVersion: 1,
    available: result.available,
    status: result.status,
    origin: result.origin,
    matches: result.matches,
    results: result.results,
    dense: result.dense,
    ...(result.status === 'ready'
      ? {
          snapshotId: result.snapshotId,
          ...(result.retrievalSnapshotId ? { retrievalSnapshotId: result.retrievalSnapshotId } : {}),
          ...(result.debug ? { debug: result.debug } : {}),
        }
      : {}),
    ...(result.warnings ? { warnings: result.warnings } : {}),
  };
}

function vaultMarkdownStats(vault: string): { fileCount: number; byteCount: number } | undefined {
  try {
    const root = vaultRealpath(vault);
    const files = walkFiles(root, root, { includeHidden: false, all: false });
    let byteCount = 0;
    for (const file of files) byteCount += fs.statSync(file).size;
    return { fileCount: files.length, byteCount };
  } catch {
    return undefined;
  }
}

function spawnDefaultDaemon(
  binaryPath: string,
  record: OwnerRecord,
  runtimeDir: string,
  env: NodeJS.ProcessEnv,
  successorEnv: Record<string, string>,
): Promise<{ pid?: number }> {
  return new Promise((resolve, reject) => {
    // The binary is a shebang script, which Windows cannot execute directly.
    const child = spawn(process.execPath, [...scriptExecArgv(binaryPath), binaryPath, '__search-daemon'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // Windows keeps a process's working directory from being renamed or deleted while it runs.
      cwd: os.homedir(),
      env: {
        ...env,
        OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR: runtimeDir,
        OPTSIDIAN_SEARCH_DAEMON_BINARY: binaryPath,
        OPTSIDIAN_SEARCH_DAEMON_UID: String(record.slot.uid),
        OPTSIDIAN_SEARCH_DAEMON_RUNTIME_HASH: record.slot.runtimeHash,
        ...(record.slot.runtimeScopeHash
          ? { OPTSIDIAN_SEARCH_DAEMON_RUNTIME_SCOPE_HASH: record.slot.runtimeScopeHash }
          : {}),
        OPTSIDIAN_SEARCH_DAEMON_BINARY_VERSION: record.binaryVersion,
        OPTSIDIAN_SEARCH_DAEMON_SOCKET: record.socketPath,
        ...successorEnv,
      },
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ pid: child.pid });
    });
  });
}

function daemonUnavailable(message: string): Error {
  const error = new Error(
    `${message}. Search daemon is required; direct in-process search is unavailable.`,
  ) as Error & { code?: string };
  error.code = 'SEARCH_DAEMON_UNAVAILABLE';
  return error;
}

function isLifecycleError(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'STALE_INCARNATION' ||
    code === 'SEARCH_DAEMON_UNAVAILABLE' ||
    code === 'SEARCH_DAEMON_NOT_READY' ||
    code === 'DAEMON_STARTING' ||
    code === 'DAEMON_DRAINING' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOENT' ||
    code === 'EPIPE' ||
    code === 'ETIMEDOUT'
  );
}

function isSemanticError(error: unknown): boolean {
  return errorCode(error) === 'BAD_REQUEST';
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function waitForRegistryChange(deadline: number, now: () => number = Date.now): Promise<void> {
  const remainingMs = deadline - now();
  if (remainingMs <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, Math.min(25, remainingMs)));
}
