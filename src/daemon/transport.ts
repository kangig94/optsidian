import fs from 'node:fs/promises';
import net from 'node:net';
import { FrameDecoder, encodeFrame, rpcError, type DaemonRequestBase, type SearchDaemonRpcError } from './protocol.js';
import { logSearchDaemonProcessError } from './supervise.js';

const progressWriters = new WeakMap<object, () => void>();
export function reportRpcProgress(request: RpcRequestLike) {
  progressWriters.get(request)?.();
}

export type RpcRequestLike = DaemonRequestBase<string, unknown>;

export type RpcResponseLike<Result = unknown> =
  | {
      requestId: string;
      ok: true;
      result: Result;
    }
  | {
      requestId: string;
      ok: false;
      error: SearchDaemonRpcError;
    };

export type RpcConnection<Request extends RpcRequestLike = RpcRequestLike> = {
  request(request: Request): Promise<unknown>;
  close(): Promise<void>;
};

export type RpcServer = {
  relinquish(): Promise<void>;
  drain(): Promise<void>;
  close(): Promise<void>;
};

export type RpcServerOptions<
  Request extends RpcRequestLike = RpcRequestLike,
  Response extends RpcResponseLike = RpcResponseLike,
> = {
  socketPath: string;
  capability?: string;
  isRequest?(message: unknown): message is Request;
  handleRequest(request: Request): unknown | Promise<unknown>;
  responseForResult?(request: Request, result: unknown): Response;
  responseForError?(requestId: string, error: SearchDaemonRpcError): Response;
  onConnectionClosed?(requestIds: readonly string[]): void;
  socketIdleTimeoutMs?: number;
};

type PendingRequest = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timeout?: ReturnType<typeof setTimeout>;
};

const RPC_SOCKET_IDLE_TIMEOUT_MS = 30_000;

export type SocketProbeResult = 'listening' | 'refused' | 'missing' | 'unavailable';

export async function connectRpc<Request extends RpcRequestLike = RpcRequestLike>(
  socketPath: string,
): Promise<RpcConnection<Request>> {
  const socket = await openSocket(socketPath);
  const decoder = new FrameDecoder();
  const pending = new Map<string, PendingRequest>();
  let closed = false;

  const settlePending = (requestId: string, settle: (waiter: PendingRequest) => void): boolean => {
    const waiter = pending.get(requestId);
    if (!waiter) return false;
    pending.delete(requestId);
    if (waiter.timeout) clearTimeout(waiter.timeout);
    settle(waiter);
    return true;
  };

  const rejectAllPending = (error: Error): void => {
    for (const waiter of pending.values()) {
      if (waiter.timeout) clearTimeout(waiter.timeout);
      waiter.reject(error);
    }
    pending.clear();
  };

  socket.on('data', (chunk) => {
    try {
      for (const message of decoder.push(bufferChunk(chunk))) {
        const response = message as RpcResponseLike;
        if ('progress' in response && response.progress === true) {
          pending.get(response.requestId)?.timeout?.refresh();
          continue;
        }
        settlePending(response.requestId, (waiter) => {
          if (response.ok) waiter.resolve(response.result);
          else waiter.reject(rpcResponseError(response.error.code, response.error.message, response.error.details));
        });
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      rejectAllPending(failure);
      socket.destroy(failure);
    }
  });

  socket.on('error', (error) => {
    rejectAllPending(error);
  });

  socket.on('close', () => {
    closed = true;
    const error = rpcResponseError(
      'SEARCH_DAEMON_UNAVAILABLE',
      'search daemon socket closed before a response was received',
    );
    rejectAllPending(error);
  });

  return {
    request(request) {
      if (closed) {
        return Promise.reject(rpcResponseError('SEARCH_DAEMON_UNAVAILABLE', 'search daemon socket is closed'));
      }
      return new Promise((resolve, reject) => {
        const timeout = Number.isFinite(request.deadline)
          ? setTimeout(
              () => {
                const error = rpcResponseError(
                  'ETIMEDOUT',
                  `${request.method} request timed out before a response was received`,
                );
                settlePending(request.requestId, (waiter) => {
                  waiter.reject(error);
                });
                socket.destroy(error);
              },
              Math.max(0, request.deadline - Date.now()),
            )
          : undefined;
        timeout?.unref();
        pending.set(request.requestId, { resolve, reject, ...(timeout ? { timeout } : {}) });
        socket.write(encodeFrame(request), (error) => {
          if (!error) return;
          settlePending(request.requestId, (waiter) => {
            waiter.reject(error);
          });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        socket.end(() => {
          resolve();
        });
      });
    },
  };
}

export async function createRpcServer<
  Request extends RpcRequestLike = RpcRequestLike,
  Response extends RpcResponseLike = RpcResponseLike,
>(options: RpcServerOptions<Request, Response>): Promise<RpcServer> {
  const sockets = new Set<net.Socket>();
  const activeRequestsBySocket = new Map<net.Socket, Set<string>>();
  const activeRequestPromises = new Set<Promise<void>>();
  const socketIdleTimeoutMs = options.socketIdleTimeoutMs ?? RPC_SOCKET_IDLE_TIMEOUT_MS;
  const writeErrorResponseBestEffort = (socket: net.Socket, request: Request, error: unknown): void => {
    if (socket.destroyed) return;
    try {
      const responseError = errorToRpcError(error);
      writeResponse(
        socket,
        options.responseForError?.(request.requestId, responseError) ??
          ({
            requestId: request.requestId,
            ok: false,
            error: responseError,
          } satisfies RpcResponseLike),
      );
    } catch (writeError) {
      logSearchDaemonProcessError(`RPC error response for request "${request.requestId}" failed`, writeError);
      socket.destroy();
    }
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    activeRequestsBySocket.set(socket, new Set());
    const decoder = new FrameDecoder();

    socket.setTimeout(socketIdleTimeoutMs, () => {
      if (decoder.bufferedBytes === 0) {
        if ((activeRequestsBySocket.get(socket)?.size ?? 0) === 0) socket.destroy();
        return;
      }
      writeBadRequestAndDestroy(socket, 'RPC frame timed out before completion');
    });

    socket.on('error', () => {
      socket.destroy();
    });

    socket.on('data', (chunk) => {
      const bufferedChunk = bufferChunk(chunk);
      let messages: unknown[];
      try {
        messages = decoder.push(bufferedChunk);
      } catch (error) {
        writeBadRequestAndDestroy(socket, error instanceof Error ? error.message : String(error));
        return;
      }

      for (const message of messages) {
        const isRequest = options.isRequest ?? isRpcRequestLike;
        if (!isRequest(message)) {
          writeBadRequestAndDestroy(socket, 'RPC request must be an object with string requestId and method');
          return;
        }
        const request = message as Request;
        if (request.renewOnProgress === true && (request.method === 'Rebuild' || request.method === 'Refresh')) {
          const duration = request.deadline - Date.now();
          progressWriters.set(request, () => {
            if (socket.destroyed || Date.now() >= request.deadline) return;
            request.deadline = Date.now() + duration;
            socket.write(encodeFrame({ requestId: request.requestId, progress: true }));
          });
        }
        activeRequestsBySocket.get(socket)?.add(request.requestId);
        const activeRequest = Promise.resolve()
          .then(() => options.handleRequest(request))
          .then((result) => {
            if (socket.destroyed) return;
            writeResponse(
              socket,
              options.responseForResult?.(request, result) ??
                ({
                  requestId: request.requestId,
                  ok: true,
                  result,
                } satisfies RpcResponseLike),
            );
          })
          .catch((error) => {
            writeErrorResponseBestEffort(socket, request, error);
          })
          .catch((error: unknown) => {
            logSearchDaemonProcessError(`RPC active request "${request.requestId}" failed`, error);
            socket.destroy();
          })
          .finally(() => {
            progressWriters.delete(request);
            activeRequestsBySocket.get(socket)?.delete(request.requestId);
            activeRequestPromises.delete(activeRequest);
          });
        activeRequestPromises.add(activeRequest);
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
      const active = activeRequestsBySocket.get(socket);
      activeRequestsBySocket.delete(socket);
      if (active && active.size > 0) options.onConnectionClosed?.([...active]);
    });
  });

  await listenWithStaleSocketProbe(server, options.socketPath);
  server.on('error', (error) => {
    logSearchDaemonProcessError('RPC server error', error);
  });

  let relinquished = false;

  async function relinquish(): Promise<void> {
    if (relinquished) return;
    relinquished = true;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error && errorCode(error) !== 'ERR_SERVER_NOT_RUNNING') reject(error);
        else resolve();
      });
    });
  }

  async function drain(): Promise<void> {
    while (activeRequestPromises.size > 0) {
      await Promise.allSettled([...activeRequestPromises]);
    }
  }

  return {
    relinquish,
    drain,
    async close() {
      await relinquish();
      await drain();
    },
  };
}

export async function probeSocketPath(socketPath: string): Promise<SocketProbeResult> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => {
      socket.end(() => {
        resolve('listening');
      });
    });
    socket.once('error', (error) => {
      const code = errorCode(error);
      if (code === 'ECONNREFUSED') resolve('refused');
      else if (code === 'ENOENT') resolve('missing');
      else resolve('unavailable');
    });
  });
}

async function listenWithStaleSocketProbe(server: net.Server, socketPath: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await listen(server, socketPath);
      return;
    } catch (error) {
      if (errorCode(error) !== 'EADDRINUSE' || attempt > 0) throw error;
      const probe = await probeSocketPath(socketPath);
      if (probe !== 'refused') throw error;
      await fsRmSocket(socketPath);
    }
  }
}

function listen(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function fsRmSocket(socketPath: string): Promise<void> {
  try {
    await fs.rm(socketPath, { force: true });
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

function writeResponse(socket: net.Socket, response: RpcResponseLike, onComplete?: () => void): void {
  if (socket.destroyed) {
    onComplete?.();
    return;
  }
  socket.write(encodeFrame(response), (error) => {
    if (error) socket.destroy();
    onComplete?.();
  });
}

function writeBadRequestAndDestroy(socket: net.Socket, message: string): void {
  writeResponse(
    socket,
    {
      requestId: 'invalid-frame',
      ok: false,
      error: rpcError('BAD_REQUEST', message),
    } satisfies RpcResponseLike,
    () => socket.destroy(),
  );
}

function isRpcRequestLike(message: unknown): message is RpcRequestLike {
  return (
    message !== null &&
    typeof message === 'object' &&
    typeof (message as { requestId?: unknown }).requestId === 'string' &&
    typeof (message as { method?: unknown }).method === 'string'
  );
}

function openSocket(socketPath: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once('connect', () => {
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function errorToRpcError(error: unknown) {
  const code = errorCode(error);
  if (code) {
    return rpcError(
      code as never,
      error instanceof Error ? error.message : String(error),
      error && typeof error === 'object' && 'details' in error ? (error as { details?: unknown }).details : undefined,
    );
  }
  return rpcError('INTERNAL', error instanceof Error ? error.message : String(error));
}

function rpcResponseError(code: string, message: string, details?: unknown): Error {
  const error = new Error(message) as Error & { code?: string; details?: unknown };
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

function bufferChunk(chunk: string | Buffer): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}
