# Runtime Lifecycle

This document traces the **complete runtime lifecycle** of the search / retrieval system: how the
daemon is born and dies, how the embedding model session loads and unloads, what a request does
end-to-end per retrieval mode, and how caches and indexes are built, published, pinned, and garbage
collected. It complements [`ARCHITECTURE.md`](ARCHITECTURE.md) (layer graph, dependency rules) and
[`search.md`](search.md) (benchmark + snapshot principles). References prefer stable symbols and file
names; exact line numbers are included only where they are useful orientation, not as a mechanically
maintained citation set.

Iron law (unchanged): results are a pure function of `(snapshot id, query, filters, limit, ranking
version, ranking tuning hash, analyzer identity)`; latency may vary, results may not. This document is about the _latency_
and _lifecycle_ half — the resident daemon, the load/unload of the model, and the build/publish/GC of
caches — none of which may change a served result.

## Current lifecycle contract (protocol v5)

Protocol v5 separates liveness from search capacity. `Heartbeat` is a control-plane fast path that
is answered before scheduler/profile/pool dispatch and before request activity accounting. A healthy
daemon may be slow or starved on `Status`, search, or worker warmup and still be **ALIVE** when the
main loop answers `Heartbeat` or its `OwnerPulse` sidecar advances for the observed
`epoch + incarnationId + socket`.

Client verdicts use this invariant:

- **ALIVE**: matching owner identity and `phase` is `ready`, or `phase` is `starting` inside the
  startup grace, or a matching fresh `OwnerPulse` proves forward progress.
- **WEDGED**: Heartbeat is silent, the matching pulse is stale, and startup grace has expired.
- **Replace**: WEDGED, `phase:"draining"`, protocol/binary identity mismatch, or a supersession
  proof that the old owner cannot serve the desired binary.

The heartbeat deadline `H` is 1000 ms. The pulse staleness window `P` defaults to `H` and must not be
raised independently because WEDGED detection is bounded by that window. The pulse tick is 250 ms and
also advances on index progress. `Heartbeat` is intentionally not user activity: a monitoring loop
does not reset the idle timer and does not increment request metrics.

Supersession is publication-lease based. The parent client acquires the successor claim, spawns the
child with the claim id, and the child conditionally rebinds that claim to its own process token
before it may publish ownership. Owner publication and the initial `OwnerPulse` are one durable step,
and the claim is released only after that step. If another process reclaims and recreates the claim
between the child's gate-read and rebind write, the claim-id CAS fails and the child exits before
loading a model.

Before a successor may load the embedding model, it must prove predecessor teardown for any
same-protocol WEDGED owner or cross-protocol upgrade owner. Proof is either process identity death
(`pid + authoritative startId`) or a fresh reaped marker scoped to the predecessor
`incarnation + pid + epoch` and this supersession id. Owner/socket disappearance alone is not proof:
an old daemon can accept shutdown, remove RPC files, and still keep the model resident while it drains.
If proof does not arrive, the successor uses bounded termination: `SIGTERM`, wait for proof,
`SIGKILL`, wait again. Immediately before signalling a same-protocol WEDGED predecessor, the successor
rechecks Heartbeat/pulse and aborts if the predecessor recovered.

Only Linux gives an authoritative start identity. Elsewhere the pid could belong to an unrelated
process, so the successor never signals it: it waits the bounded grace period for a reaped marker, logs
if none arrives, and continues. Both models can then be resident until the predecessor finishes
draining.

Dense model CPU use is also part of the lifecycle contract. The daemon resolves one ONNX execution
policy at startup (`intra_op = max(1, cores - 1)`, `inter_op = 1`, override
`OPTSIDIAN_SEARCH_ONNX_INTRA_OP_THREADS`) so one core remains available for the event loop, Heartbeat,
pulse writes, and teardown. When OpenMP is enabled or already configured, `OMP_NUM_THREADS` is set to
the same intra-op value.

---

## 1. Daemon lifecycle (birth & death)

### Auto-start from a client

Every CLI/MCP entry goes through `createSearchDaemonClient` (`src/daemon/client.ts:98`). There is no
in-process search fallback: if the daemon cannot be reached, the client throws
`SEARCH_DAEMON_UNAVAILABLE` (`client.ts:481`).

`ensureReady()` is a lock-free verdict loop:

1. Read the daemon-authored tenancy record from the registry. If it matches the desired slot and the
   recorded per-incarnation socket answers `Heartbeat` or has a fresh matching `OwnerPulse`, reuse it.
2. If no usable owner exists, spawn `node <bin> __search-daemon` with a fresh per-incarnation socket
   nonce. The client does **not** write the owner record and does not take a directory lock; the daemon
   binds its own unique socket and then writes the record. Ownership is arbitrated by the append-only
   owner record (monotonic `epoch`, last-writer-wins) and enforced by the write-fence at commit time —
   not by socket contention.
3. While the daemon is constructing, the same socket serves `Status` and `WaitReady` from a boot
   responder. `WaitReady` is a long poll, so clients do not busy-poll readiness.
4. Lifecycle failures (`STALE_INCARNATION`, `DAEMON_STARTING`, `DAEMON_DRAINING`, transient connect
   errors) resync until the caller's deadline. Semantic failures such as malformed payloads, invalid
   vaults, and real protocol mismatches surface immediately.

### Owner registry, incarnation, and per-incarnation sockets

The daemon is **per-user, per-runtime**. The tenancy slot is `(uid, runtimeHash, protocolVersion)`;
the record also carries `binaryVersion`, `epoch`, `incarnationId`, `pid`, `socketPath`, and
`startedAt`. Each incarnation listens on its **own** Unix domain socket under the runtime directory —
the path carries a per-incarnation nonce (`socketPathForOwner(runtimeDir, desired, nonce)`; default dir
from `XDG_RUNTIME_DIR` else `os.tmpdir()/optsidian-<uid>`), so incarnations never contend for one path.
The owner-record _file_ name is still deterministic per slot, so clients find it and read the live
`owner.socketPath` from it — they never recompute the socket path to connect.

On Windows the address is a named pipe instead of a socket file (`socketPathForOwner` is the only place
that decides). Pipe names are machine-global, so the name includes a hash of the runtime directory. A
pipe disappears with its process, so there is no stale file to unlink or sweep there.

Every Node process and worker that optsidian starts from its own code runs a file located beside the
running module (`src/entry-scripts.ts`), never one from the working directory. The CLI and the MCP server
therefore start the same daemon, unless `OPTSIDIAN_SEARCH_DAEMON_BINARY` overrides it.

The single dispatcher preserves the method-level capability split:

- **Query methods** (`QUERY_DAEMON_METHODS`): `Status`, `WaitReady`, `Heartbeat`, `Search`, `Retrieve`.
- **Control methods** (`CONTROL_DAEMON_METHODS`): `Status`, `WaitReady`, `Heartbeat`, `LoadVault`, `Rebuild`,
  `Refresh`, `Compact`, `Clear`, `Prune`, `Shutdown`.

Every method except `Status` and `WaitReady` must carry the current `incarnation` value. A mismatched
incarnation is a retryable `STALE_INCARNATION`. `Heartbeat` also carries the observed incarnation so
a stale socket cannot prove the wrong daemon alive. The protocol version is
`SEARCH_DAEMON_PROTOCOL_VERSION = 5`, and a genuine protocol mismatch is a semantic `BAD_REQUEST`.

The **ready handshake**: the daemon binds first, then writes the tenancy record. The record is therefore
never observable until the socket is established. During construction, `Status` returns
`phase:"starting"` and `WaitReady` waits for the monotonic phase transition to `ready` or `draining`.
Previously, a single deterministic socket path was the mutual-exclusion point (`bind` was the tenancy
commit); now each incarnation binds a private nonce'd path, so exclusivity comes solely from the
owner-record epoch, with the ownership poll reaping the loser of an equal-epoch cold-start tie.

### What keeps the daemon alive

The daemon arms a no-request idle shutdown timer. `daemonIdleMs` defaults to `6 * 60 * 60 * 1000`
and still honors `OPTSIDIAN_SEARCH_DAEMON_IDLE_MS` / `settings.search.daemonIdleMs`
(`daemonIdleMs`, `server.ts`). Startup arms the timer after `phase = "ready"` (`SearchDaemon.initialize`);
`SearchDaemon.handleRequest` clears it at request admission and re-arms it in `finally` after the
request completes. When the timer fires, it runs the same `drain("draining")` path as explicit
`Shutdown`. A later CLI or MCP call auto-boots the daemon through `ensureReady()`.

Separately, the daemon polls its own ownership every `OPTSIDIAN_SEARCH_DAEMON_OWNERSHIP_POLL_MS`
(default 30s). If the owner record names a different incarnation at an `epoch >=` its own — a
supersession, including the loser of an equal-epoch cold-start race — it runs the same
`drain("draining")` path and exits (`SearchDaemon.superseded`/`armOwnershipPoll`). This reaps a
superseded daemon within one poll interval instead of leaving it to linger until the idle timer, and
because each incarnation owns a unique socket, its exit only ever unlinks its own socket file. A
missing, older, or identical record never triggers a step-down, so a healthy sole owner stays warm.
`OPTSIDIAN_SEARCH_DAEMON_OWNERSHIP_POLL_MS` is an internal robustness knob, intentionally env-only
rather than a `settings.search.*` key; unlike `daemonIdleMs`, it is not user-facing runtime policy.

> **DO** treat the daemon as warm between requests within the idle window.
> **DON'T** confuse daemon idle shutdown with model idle unload; embedding model sessions keep their
> own shorter idle lifecycle.

### Profile runtimes (per profile × vault) also stay resident

The daemon multiplexes **profile runtimes** keyed by a hash of the `SearchRuntimeProfile` (analyzer
mode, ngram, embedding provider/model, ranking, worker counts, caps —
`runtime-profile.ts:13-56`, `searchRuntimeProfileHash` `:179-181`). `ProfileManager`
(`ProfileManager.entryFor`) lazily creates one `ProfileRuntime` per distinct profile
(`ProfileRuntime.create`) — each with profile-scoped analyzer/search resources and a search store, plus
leases on the process-scoped `EmbedScheduler` and `VectorGenerationManager`. Profile runtimes remain
resident while the daemon is alive and are torn down by `ProfileManager.close()` during daemon shutdown. A
single default profile is the norm; a distinct `profile` in the request payload spins up a second resident
runtime.

### Explicit shutdown

The `Shutdown` control method replies `{ok, shuttingDown}` and schedules `drain("draining")` on an
`unref`'d timer. `drain(phase)` is the only daemon teardown path for explicit shutdown, idle expiry,
ownership-poll supersession, and startup failure after bind. It moves the monotonic phase to `draining`,
wakes `WaitReady` waiters,
relinquishes the RPC server/socket, unlinks the socket path, and removes the owner record **before**
slow teardown of profile runtimes (`profiles.close()`) and the embed scheduler (`embedScheduler.close()`).
The RPC server then waits for admitted handlers to drain or observe cancellation, preventing
use-after-close and un-journaled save loss.

The socket path and owner slot are relinquished _before_ slow teardown (the 2fe1f70 ordering) so a
client arriving mid-shutdown sees the slot free and can boot a successor promptly. Per-incarnation
socket paths make graceful paths robust: idle expiry, ownership-poll supersession, and explicit
`Shutdown` unlink only their **own** socket, so they can never delete a successor's live socket. An
ungraceful death runs no teardown and leaves a stale socket file; the next daemon's boot sweep reclaims
stale per-incarnation sockets only after a failed connect probe. Owner-record removal is
incarnation-guarded (`removeOwner`), so a superseded daemon's drain never clears the successor's record.
Unique socket paths let a successor bind and come up, but a wedged incumbent with a blocked event loop
can still stall a client's liveness probe because the RPC client has no client-side call timeout, only
a server-checked deadline.

### Startup partial-failure cleanup & crash recovery

- **Partial-start cleanup**: if construction fails after the socket is opened, startup enters the same
  `drain("draining")` ordering. The daemon relinquishes the socket and removes its owner record before
  slow scheduler/profile teardown, so no half-established tenancy is advertised.
- **Stale socket recovery**: deterministic fallback bind recovery and the boot-time stale socket sweep
  unlink a stale socket path only after a connect probe proves that no listener is present
  (`ECONNREFUSED`) or the path is already missing. A provably live listener is not reclaimed.
- **Process error handlers**: uncaught exceptions / unhandled rejections log to stderr and
  `process.exit(1)` for both the daemon (`server.ts:540-558`) and its workers
  (`worker-entry.ts:377-395`).
- **Crash / restart recovery**: a normal client-driven respawn re-derives its desired slot from env,
  binds a fresh nonce'd per-incarnation socket, reads the previous record, writes `epoch + 1` with a
  fresh random `incarnationId`, and starts serving; it does not need to prove that the predecessor's old
  socket is free. The deterministic no-nonce fallback path used by manual starts / `--print-info`-style
  flows probes before reclaiming a refused socket path. Process liveness is proven through
  `ProcessToken` start identity, so pid reuse cannot deadlock or cause a live holder to be
  mis-reclaimed. On the index side, `recoverVault` ensures the
  cache directories exist and queues the edition-derived background GC; readable state is re-derived
  from committed edition records. At the daemon ready transition, `recoverRetrievalStartupState` sweeps
  orphan vector staging/tmp directories and search-store tmp directories, and the daemon separately
  starts a best-effort stale socket sweep for dead per-incarnation socket files; there is no persisted
  retrieval freshness reconcile.
- **Write fencing**: the production `TenancyFenceProvider` is bind-backed. Snapshot publish CAS receives
  `(epoch, incarnationId, claimId, processToken)`, so stale cross-incarnation publish work cannot commit
  after a successor takes over.

### Key constants & env vars

| Name                             | Value                                                      | Source                                                                                        |
| -------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `SEARCH_DAEMON_PROTOCOL_VERSION` | `5`                                                        | `protocol.ts`                                                                                 |
| Heartbeat deadline `H`           | `1000` ms                                                  | `SEARCH_DAEMON_HEARTBEAT_DEADLINE_MS`, `protocol.ts`                                          |
| Pulse staleness `P`              | `1000` ms                                                  | `SEARCH_DAEMON_PULSE_STALENESS_MS`, `protocol.ts`                                             |
| Pulse tick                       | `250` ms                                                   | `SEARCH_DAEMON_PULSE_TICK_MS`, `protocol.ts`                                                  |
| Ready wait timeout               | `15000` ms                                                 | `SEARCH_DAEMON_DEFAULT_READY_TIMEOUT_MS`, `protocol.ts`                                       |
| Daemon idle timeout              | `6 hours` by default; armed after startup and each request | `daemonIdleMs`, `SearchDaemon.initialize`, `SearchDaemon.handleRequest`, `SearchDaemon.drain` |
| Incarnation id                   | random per daemon bind winner                              | `randomIncarnationId`, `owner-registry.ts`                                                    |
| Epoch                            | previous owner record epoch + 1                            | `nextOwnerEpoch`, `owner-registry.ts`                                                         |
| Runtime dir override             | `OPTSIDIAN_SEARCH_DAEMON_RUNTIME_DIR`                      | `owner-registry.ts:85-91`                                                                     |
| Idle-ms override                 | `OPTSIDIAN_SEARCH_DAEMON_IDLE_MS`                          | `daemonIdleMs`                                                                                |
| Ownership poll interval          | 30s default                                                | `OPTSIDIAN_SEARCH_DAEMON_OWNERSHIP_POLL_MS`, `ownershipPollMs`, `server.ts`                   |

---

## 2. Embedding model session lifecycle (load / unload)

The model session is **separate from the daemon**: the daemon is resident, but the model loads on
demand and unloads on idle. The daemon now creates one process-scoped `EmbedScheduler` during
startup (`SearchDaemon.initialize`) and passes it into `ProfileManager`; the scheduler owns the
embedding worker pool, `GpuEmbeddingDevice`, and one `VectorGenerationManager`
(`EmbedScheduler.constructor`). Profile runtimes lease
those process owners rather than constructing their own vector/model owners
(`ProfileRuntime.create`), while still owning their profile-specific analyzer/search resources.

The model itself still lives inside **embedding workers** (`worker-entry.ts`, `kind: "embedding"`).
Each worker owns a module-level `ModelSessionLifecycle` keyed by `ResidentModelKey`, which describes
which model bytes and ONNX execution policy can serve the request. Device policy and concrete device id
are not part of that resident key. The process-scoped scheduler is the admission/fairness layer in
front of those workers, and daemon close drains the scheduler before closing the model workers and
vector manager.

### Two-tier encode scheduler topology

Foreground query encode and background document encode share one daemon-global `GpuEmbeddingDevice`
owner for the configured GPU slot. `EmbedScheduler` is a thin router: `origin=text` query encodes go to
the query lane, and save/refresh/rebuild document encodes go to fair bulk lanes. The owner serializes
ONNX execution for the shared slot. A queued query is admitted before the next bulk unit starts; an
already-running ONNX unit is not interrupted. This bounds dense query latency under rebuild by one
token-budget bulk unit in the shared-session design.

Bulk queues are fair by `(profileHash, vault)`, so two concurrent vault rebuilds share the same owner
instead of constructing profile-local model owners. The owner exposes a `queryMode` seam and status
field, but the only built mode today is `shared`: there is no reserved second query session, no second
resident ONNX session, and no reserved-session load/OOM/retry machinery. A reserved query session is a
future extension point behind that mode seam.

CPU is fallback-only in this scheduler. While the GPU slot is healthy, the owner does not run
concurrent CPU bulk and there is no CPU-overflow throughput lane or overflow-width knob. The CPU slot
serves query or bulk only when policy forces CPU, the configured GPU slot is absent, or the GPU owner is
temporarily unavailable because load/probe/runtime failed.

### Load triggers — encode is the only trigger

The lifecycle loads a session lazily inside `ModelSessionLifecycle.encode` ->
`ModelSessionLifecycle.ensureSession`. Every daemon encode enters through `EmbedScheduler.encode`:

- **`origin=text` query encode** — a text retrieval query is embedded only after retrieve has pinned the
  lexical corpus and attached a usable, space-comparable dense generation. If dense cannot contribute,
  `resolveRetrieveOriginVector` returns without calling `encodeRetrieveQueryVector`
  (`DenseSearchStoreService.resolveRetrieveOriginVector`).
- **Document embed** during retrieval generation build — `createWorkerEmbeddingSetBuilder` sends
  candidate document windows plus `maxTokenBudget` through the scheduler. Load/rebuild/refresh use their
  corresponding bulk lanes, and save-on-write uses the `save` lane through `publishSaveSnapshot`.

**`origin=note`, `origin=pair`, and `origin=global` do NOT load the model.** They resolve source text
from the pinned lexical corpus, then use stored vectors from the attached dense generation
(`DenseSearchStoreService.resolveRetrieveOriginText` and
`DenseSearchStoreService.resolveRetrieveOriginVector`). If a source vector is absent, stale by
`contentHash`, or dense is not usable, the result is a soft `index-not-ready` with the dense signal
attached, not an on-demand encode. `origin=pair` accepts note-path sides only; raw text in either side is
rejected at the daemon boundary by `DenseSearchStoreService.resolveRetrieveOriginText`.

### Device selection: policy, probe, and observed session facts

`OPTSIDIAN_SEARCH_MODEL_DEVICE=auto|cpu|gpu` is normalized into the runtime profile as
`embedding.devicePolicy` by `embeddingDevice` / `normalizeSearchRuntimeProfile` and copied into worker
env as `OPTSIDIAN_SEARCH_MODEL_DEVICE` by `envForSearchRuntimeProfile`. The default is `auto`.

Vector search is off by default (`embedding.provider` is `none`): the snapshot store publishes lexical
editions only, `retrieve` rejects vector requests, and no model or engine is downloaded. The model and
vector sections here apply once `OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER` names a provider.

- **`cpu`**: always requests the CPU provider and does not run the VRAM/free-memory probe
  (`deviceLoadPolicyForPayload`; `ModelSessionLifecycle.pickLoadDevice`).
- **`gpu`**: requests CUDA on Linux, DirectML on Windows, or CoreML on macOS (`gpuExecutionProvider`) with ONNX
  CPU fallback disabled (`providerForPayload`; `LocalOnnxProvider.allowCpuFallback`). If the GPU session
  cannot be created because CUDA/cuDNN/DirectML/CoreML is unavailable, memory is exhausted, or the execution
  provider fails, `ModelSessionLifecycle.startLoadWithFallback` raises `MODEL_DEVICE_UNAVAILABLE` via
  `modelDeviceUnavailableError` and never falls back to CPU. The failed provider is closed before the
  error escapes (`providerSessionForPayload`), so no resident CPU or partial GPU session is left behind.
- **`auto`**: runs a real free-memory probe and compares `freeBytes` with the model descriptor's
  conservative `requiredVramBytes * 1.5` estimate (pending empirical peak-VRAM measurement)
  (`deviceLoadPolicyForPayload`; `ModelSessionLifecycle.pickLoadDevice`). Linux and Windows probe free GPU memory
  through `nvidia-smi --query-gpu=memory.free`; macOS uses `os.freemem()` as the unified-memory RAM
  proxy; other platforms report zero (`embeddingVramProbe`). Auto chooses GPU only when the
  headroom check passes; otherwise it starts on CPU. A probe shortfall keeps CPU until
  `probeEpoch + VRAM_PROBE_TTL_MS`; an auto-selected GPU load/runtime failure or GPU-requested
  actual-CPU result gracefully uses CPU and marks GPU unavailable from the failure observation time
  (`now() + VRAM_PROBE_TTL_MS`).

The embedding pool is device-tagged. For local ONNX, slot 0 is the GPU accelerator (CUDA on
Linux, DirectML on Windows, CoreML on macOS) and slot 1 is the CPU fallback. CUDA receives
`{ name:"cuda", deviceId }`, with `OPTSIDIAN_SEARCH_CUDA_DEVICE_ID` selecting the CUDA device; CoreML,
DirectML, and CPU ignore the CUDA id. `embeddingSlotPlan` clamps local ONNX worker count to at least 2, so
`OPTSIDIAN_SEARCH_EMBEDDING_WORKERS=1` still creates the GPU + CPU-fallback pair; values above 2 create
extra CPU worker threads that current scheduler dispatch does not target because
`EmbeddingWorkerPool.encodeGpu` and `EmbeddingWorkerPool.encodeCpuFallback` only address the GPU and
fallback slots. Raising the value does not increase bulk encode throughput.

The probe result is cached for 60 seconds (`VRAM_PROBE_TTL_MS`). Auto mode and the GPU owner use
that same approximate retry window: while GPU is unavailable, demand is served on CPU; after the window,
the next query or bulk demand re-attempts the GPU. There is no detached background re-upgrade loop in
the scheduler path. Forced `gpu` never falls back; GPU unavailability escapes as
`MODEL_DEVICE_UNAVAILABLE`.

Daemon status exposes the fleet view at `profiles[hash].model`: `query { device, executionProvider,
loaded, mode, retryAfter }` and `bulk { devices:[{ deviceId, executionProvider, busy, docsPerSec }],
queueDepth, inFlight, batchTokenBudget, etaMs }`. The resident model read is bounded by the
model-status deadline (100 ms), so `Status` returns partial/busy facts instead of waiting unbounded on a
busy encode slot.

### Worker-owned token-budget batches

Bulk encode is token-budgeted inside the worker-owned local ONNX path. The parent sends a candidate
window, `inputKind:"document"`, `maxTokenBudget`, `documentIds`, and `requestIndexes`; the worker uses
the same render/tokenize/truncate path as single-row encode and consumes the largest prefix whose
summed token count fits the budget. A single over-budget truncated document is admitted alone.

The provider builds padded `[B,seq]` feeds, runs one `session.run` when the model accepts dynamic
batches, mean-pools rank-3 `last_hidden_state` per row with the attention mask, L2-normalizes each row,
and returns `vectors`, `consumedCount`, `requestIndexes`, `documentIds`, and `tokenCounts`. The builder
validates the returned row metadata, scatters vectors back by request index/document id, and prepends
unconsumed rows for the next token-budget unit. `encodeBatch()` remains available for non-scheduler
callers.

### Identity boundary

The runtime has a 3-key split. `EmbeddingSpaceKey` is the existing persisted index identity
(`embeddingSpaceIdForRecipe`, with `embeddingRecipeFreshnessId` and
`vectorGenerationIdForManifest` on vector metadata). `ResidentModelKey` says which loaded
bytes/session can serve a request and deliberately excludes device id and `auto|cpu|gpu` policy.
`AdmissionPolicy` is only runtime routing (`auto|cpu|gpu`).

Only `EmbeddingSpaceKey` participates in persisted retrieval/vector identity. Batching, scheduling,
device policy, CUDA device id, retry state, and whether rows ran on CPU or GPU are not part of the
index identity tuple. Batched, multi-device, or heterogeneous builds are content-addressed generations
served consistently under MVCC; there is no reindex, no precision/projection change, and
`INDEX_BUILD_VERSION` / `ANALYZER_VERSION` are unchanged for the scheduler.

### Single-flight coalescing

Query encodes single-flight in the scheduler by payload key before they reach the worker
(`EmbedScheduler.querySingleFlights`). Inside the embedding worker, concurrent encodes share the
current `loadAttempt`; `ensureSession` returns the live session if present, waits on an in-flight load
when one exists, or starts one new load attempt. Each waiter gets its own deadline and abort signal.

### Idle unload

After every encode, `armIdleUnload()` schedules `unload()` on an `unref`'d timer
(`ModelSessionLifecycle.armIdleUnload`). The idle window is `idleMs`, default `5 * 60 * 1000`
(`ModelSessionLifecycle.constructor`); `worker-entry` supplies it from `modelIdleMs()` /
`OPTSIDIAN_SEARCH_MODEL_IDLE_MS`, default 5 min. If `idleMs <= 0` the session unloads **immediately**
after each encode. `unload()` clears the timer, cancels active load/promotion attempts, terminates
in-flight provider loads through `terminateLoad()`, and closes the resident session
(`ModelSessionLifecycle.unload`). This is why "zero footprint at rest" applies to the _model_, not the
daemon.

### Demand-driven GPU recovery

The scheduler path suppresses worker CPU-to-GPU promotion and lets the GPU owner drive recovery. Under
`auto`, a GPU load/runtime failure marks the owner unavailable for roughly 60 seconds and routes demand
to the CPU fallback slot. After the retry window, the next query or bulk unit tries the GPU again. This
keeps recovery demand-driven: there is no background probe/reload loop, and the first recovered demand
may pay load/probe cost before later demand uses the GPU again.

### Load deadline, cancellation, per-waiter cancellation

- **Encode deadline**: `Date.now() + modelEncodeDeadlineMs()` (default `60_000`,
  `OPTSIDIAN_SEARCH_MODEL_ENCODE_DEADLINE_MS`) is set by worker `modelEncode()` before dispatching to
  `ModelSessionLifecycle`. If the request deadline is within 100 ms, `encodeRetrieveQueryVector`
  **skips** dense encode entirely and warns instead of failing.
- **GPU load failures**: `auto` falls back to CPU only through the scheduler owner. Forced `gpu`
  converts the failure to `MODEL_DEVICE_UNAVAILABLE` and does not retry CPU at the lifecycle, owner, or
  ONNX layer (`GpuEmbeddingDevice.canFallbackToCpu`; `ModelSessionLifecycle.startLoadWithFallback`;
  `LocalOnnxProvider.allowCpuFallback`).
- **Deadline / abort**: `waitForLoadAttempt` creates a per-waiter signal that races the wait against a
  deadline timer and caller `AbortSignal`; it rejects `DEADLINE_EXCEEDED` / `CANCELLED` without
  changing the device policy (`ModelSessionLifecycle.waitForLoadAttempt`;
  `ModelSessionLifecycle.createWaiterSignal`). Unload/supersession closes active attempts and any
  in-flight provider load (`ModelSessionLifecycle.unload`; `ModelSessionLifecycle.startOwnedLoad`;
  `terminateLoad()`).

| Name                      | Value                                                            | Source                                                         |
| ------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------- |
| Device policy             | `auto` (default) / `cpu` / `gpu`                                 | `OPTSIDIAN_SEARCH_MODEL_DEVICE`, `runtime-profile.ts`          |
| CUDA device id            | non-negative integer, default `0`                                | `OPTSIDIAN_SEARCH_CUDA_DEVICE_ID`, `pools.ts`                  |
| Model idle unload         | `5 min` (`0` ⇒ unload immediately)                               | `OPTSIDIAN_SEARCH_MODEL_IDLE_MS`, `worker-entry.ts`            |
| Encode deadline           | `60_000` ms                                                      | `OPTSIDIAN_SEARCH_MODEL_ENCODE_DEADLINE_MS`, `worker-entry.ts` |
| VRAM headroom multiplier  | `1.5×`                                                           | `lifecycle.ts`                                                 |
| VRAM probe / retry window | Real free memory, cached/throttled for `60_000` ms               | `vram-probe.ts`; `lifecycle.ts`; `embed-scheduler.ts`          |
| GPU execution provider    | CUDA on Linux, DirectML on Windows, CoreML on macOS              | `pools.ts`; `worker-entry.ts`; `local-onnx.ts`                 |
| Embedding workers         | local ONNX clamps to >=2; only GPU + CPU fallback slots dispatch | `embeddingSlotPlan`; `encodeGpu`; `encodeCpuFallback`          |
| Bulk token budget         | `8192` tokens by default                                         | `DEFAULT_EMBEDDING_TOKEN_BUDGET`, `snapshot-store.ts`          |

---

## 3. Search / Retrieve request lifecycle by mode

### Retrieval modes

`SearchRetrievalMode` normalizes to one of three (`params.ts:84-90`): **`lexical`** (default),
**`vector`**, **`hybrid`**. The request `origin` (for `Retrieve`) is one of
`text | note | pair | global` (`RetrieveOrigin`, `core/types.ts:171`).

The client chooses the daemon method: a `search` request with `retrieval` `vector` or `hybrid` is
rewritten into a `Retrieve` (`searchPayloadToRetrieve` sets `origin: "text"`); plain lexical `search`
uses `Search`; `explain` always uses `Retrieve` with debug + explain. Retrieve-derived search results
carry the retrieve `dense` signal through `searchResultFromRetrieve`. The daemon routes all methods
through one socket dispatcher.

### Lexical (`Search`, or `retrieval=lexical`)

`DaemonSearchStoreService.search` (`service.ts:214-222`) rejects any non-lexical retrieval, then
`executeSearch` (`service.ts:350-359`):

1. **Pin** the active corpus snapshot: `store.pin(vault, snapshotId?, ...)`
   (`DaemonSnapshotStore.pin`) — ensures an active snapshot exists (building it if needed via
   `ensureActiveSnapshot`), loads it, `refCount += 1`, adds a `pinToken`.
2. Analyze the query once (latency analyzer pool or inline analyzer, cached by analyzer identity + raw
   query + settings hash; `queryAnalysis`, `service.ts:533-579`).
3. Run positional retrieval over the pinned corpus snapshot via `SearchQueryScheduler.execute`
   (`service.ts:361-418`), which fans shard tasks onto the search-execution pool.
4. **Release** the pin in `finally` (`service.ts:356-358`). Release is **refcount-only** — it deletes
   the pin token and decrements `refCount`; no file deletion or GC happens on the query path
   (`DaemonSnapshotStore.release`).

A metadata-only search (tag filter, no query text) skips positional retrieval and scans document
metadata (`executeMetadataSearchFromSnapshotHandle`, `service.ts:323-331`).

### Vector / dense (`retrieval=vector`)

`DaemonSearchStoreService.retrieve` (`service.ts:245-334`) is the dense/hybrid entry. The order is
**lexical pin first, dense attach second, encode only if dense can contribute**:

1. **Pin the lexical corpus**: `store.pinLexicalReadContext` ensures and pins the active immutable
   corpus snapshot, loads live documents, and builds the live `contentHash` map
   (`DaemonSearchStoreService.retrieve`, `DaemonSnapshotStore.pinLexicalReadContext`). It does **not**
   publish a retrieval snapshot or require dense freshness.
2. **Optionally attach dense**: `store.tryAttachDenseGeneration` resolves the current or latest-fresh
   edition, then validates the committed retrieval envelope, corpus/link sidecars, vector generation
   metadata, embedding-space identity, and vector DB readability (`DaemonSnapshotStore.tryAttachDenseGeneration`,
   `resolveDenseRetrievalEnvelope`, `resolveDenseVectorGeneration`). Failure records a dense signal such
   as `cold`, `rebuilding`, or `stale`; it is not itself a ranking gate.
3. **Resolve the origin vector**: `origin=text` encodes only when an attached dense generation is
   space-comparable and the selected mode consumes dense (`resolveRetrieveOriginVector` /
   `encodeRetrieveQueryVector`). When dense cannot contribute, `origin=text` stays vectorless and can
   still execute the lexical fallback. `origin=note`, `origin=pair`, and `origin=global` read stored
   vectors from the dense generation, masked against the live lexical `contentHash`; absent/stale source
   vectors return soft `index-not-ready` with `reason:"source-vector-missing"` and the dense signal.
4. **Search dense only when usable**: attached dense search uses the read lease's `searchVector`
   (`service.ts:431-454`). Vector-only shaping still applies path/tag filters and the per-doc
   `contentHash` mask before returning hits (`service.ts:456-528`).
5. **Fallback and release**: for `origin=text`, if dense does not contribute, even `retrieval=vector`
   falls through to the lexical execution path with the dense signal attached (`DaemonSearchStoreService.retrieve`).
   Stored-vector origins do not synthesize a query vector; missing source vectors return the soft
   not-ready result above. `releaseReadContext` releases the dense vector lease/GC pin, then the lexical
   pin, exactly once.

### Hybrid (`retrieval=hybrid`)

Hybrid follows the same lexical-first prefix. When dense contributes, `executeSearchWithPin` passes the
query vector, attached embedding set, dense search hits, and live content hashes to the search-execution
worker (`service.ts:287-304, 361-418`). Fusion happens **inside the search-execution worker**, not the
daemon: lexical, dense, and link-adjacency candidate sets are fused by **RRF** (`fuseCandidateSets`,
`search-execution.ts:33, 415-428`). Dense candidates are built only from attached dense hits whose
stored `record.contentHash` still matches the live lexical document hash
(`search-execution.ts:437-489`). For `origin=text`, if dense is cold, stale, rebuilding, unreadable, or
space-mismatched, hybrid is lexical/link only; ranking is not influenced by the dense signal field
itself. For `origin=note`, `origin=pair`, and `origin=global`, the source query vector must be a usable
stored vector from the attached generation or the response is soft `index-not-ready`.

> **DO** pin the lexical corpus before optional dense attach and before any query encode.
> **DON'T** treat dense freshness as a readiness gate; dense is an enrichment and the query only bumps
> and drops refcounts.

### Request admission, deadlines, cancellation

`SearchDaemon.handleRequest` validates protocol, incarnation, and deadline, registers the request
cancellation id, and runs through the scheduler. Default query deadline is
`SEARCH_DAEMON_DEFAULT_SEARCH_DEADLINE_MS = 3000` for `Retrieve` (`protocol.ts:60, 528-532`); a cold
lifecycle command gets a work-sized deadline `60s + 750ms·files + 5s·MiB`
(`vaultLifecycleDeadlineMs`, `protocol.ts:539-545`; applied client-side `client.ts:394-397`). Default rebuild and refresh requests renew this budget on progress. Explicit deadlines stay fixed. Closing the RPC connection cancels its in-flight requests.

---

## 4. Cache & index lifecycle (the lifelines)

The search subsystem persists **four distinct artifacts**, each content-addressed and independently
GC'd. The visible publication state is the append-only **edition ledger**: `VaultPublisher` owns an
`EditionLedger` per retrieval identity `(vaultStateHash, lexicalIdentityHash, embeddingSpaceId)`, and
the current edition is the max valid committed `editionSeq` in that ledger. Each immutable
`EditionRecord` names the corpus snapshot, link graph, and dense arm (`fresh | building | failed |
unavailable`) atomically. Readers and GC derive serving state from the ledger; there is no separate
persisted dense-freshness state.

### The four artifacts and their identities

| Artifact                                          | Identity                                                                                                                                                                                                                                                   | Built by                                                           | On disk                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| **Lexical corpus snapshot** (segments + manifest) | `corpusSnapshotId` = hash of segment content-hashes + identity tuple                                                                                                                                                                                       | `buildCanonicalSearchSnapshot` (analyzer throughput pool)          | `search/stores/<vaultStateHash>/<lexicalIdentityHash>/{segments,snapshots}` |
| **Link-graph sidecar**                            | `linkGraphId` = `buildLinkGraphSidecar({corpusSnapshotId, edges})`                                                                                                                                                                                         | published with the corpus (`publishBuiltSnapshot`)                 | `search/stores/<vaultStateHash>/<lexicalIdentityHash>/link-graphs`          |
| **coral-needle vector generation**                | `generationId = vectorGenerationIdForManifest(embeddingSpaceId, embeddingRecipeFreshnessId, corpusRevision, docIds/content hashes/projection hashes)`; `embeddingSetId` remains the content hash over recipe + projected vectors (`computeEmbeddingSetId`) | `vectorManager.buildStagingGeneration` -> `promoteBuiltGeneration` | `vectors/stores/<vaultStateHash>/<embeddingSetId>/generations`              |
| **Composite retrieval snapshot** (envelope)       | `retrievalSnapshotId` = `sha256(corpusSnapshotId, linkGraphId, embeddingSetId, retrieverPlanIdentity, rankingFeatureVersion)` (`computeRetrievalSnapshotId`)                                                                                               | `buildRetrievalSnapshotPublication`                                | `search/stores/<vaultStateHash>/<lexicalIdentityHash>/retrievals`           |

`retrieverPlanIdentity` folds the positional + dense + link-adjacency retrievers and the RRF fusion
parameters (`retrievalPlanIdentityFor`). `embeddingSpaceId` and
`embeddingRecipeFreshnessId` are additive sibling fields on vector metadata and retrieval envelopes
(`RetrievalSnapshotEnvelope`, `VectorGenerationMetadata`); they are intentionally not folded into
`embeddingSetId` or `computeRetrievalSnapshotId`. Adding `embeddingSpaceId` to the retrieval envelope
did bump `SNAPSHOT_PERSISTENCE_SCHEMA_HASH`, so persisted retrieval envelopes self-heal once, but
`INDEX_BUILD_VERSION` and `ANALYZER_VERSION` do not change.

### Edition ledger

`searchStoreCachePaths` scopes a lexical store by `(vaultStateHash, lexicalIdentityHash)`, where
`lexicalIdentityHashForSearchRuntimeProfile` folds `INDEX_BUILD_VERSION`, `ANALYZER_VERSION`,
`SEARCH_SCHEMA_DIGEST`, analyzer config, and the index-affecting settings (ngram + the effective
`partitionBits`, default `DEFAULT_PARTITION_BITS`), all from the one normalized profile.
Within that lexical store, `searchStoreLedgerRootDir` scopes ledgers by embedding space:
`ledgers/<embeddingSpaceId>/{publications,frontier,diagnostics,reservations,claims}`. A committed
edition is one checksum-protected file at `publications/<editionSeq>`.

`EditionLedger.history()` reads numeric publication files, validates each decoded record against its
filename, sorts by `editionSeq`, and `current()` returns the last record. `latestFresh()` returns the
newest edition whose dense arm is `fresh` and has a retrieval snapshot, so reads after a lexical-only
edition can still attach the last dense generation and mask per document by `contentHash`.

At read time, `tryAttachDenseGeneration` uses the current edition when its dense arm is fresh, otherwise
falls back to `latestFresh()`. It validates the edition-named retrieval envelope, lexical snapshot,
link-graph sidecar, vector generation metadata, embedding-space comparability, and vector DB readability
before returning a dense lease. For `origin=text`, attach failure means lexical-only with a dense signal,
not a failed retrieve. For stored-vector origins, no usable source vector can be resolved, so the
response is soft `index-not-ready` / `source-vector-missing` with the same dense signal.

Where the caches live on disk (`cache-paths.ts`; root = `XDG_CACHE_HOME` else `~/.cache`, then
`optsidian`, `optsidianCacheRoot`):

- Lexical store: `search/stores/<vaultStateHash>/<lexicalIdentityHash>/{segments,snapshots,retrievals,link-graphs,ledgers,tmp}`
  (`searchStoreCachePaths`).
- Edition ledger: `search/stores/<vaultStateHash>/<lexicalIdentityHash>/ledgers/<embeddingSpaceId>/publications/<editionSeq>`
  plus `frontier`, `diagnostics`, `reservations`, and `claims` (`searchStoreLedgerRootDir`,
  `VaultPublisher.pathsFor`).
- Vector store: `vectors/stores/<vaultStateHash>/<embeddingSetId>/{generations,staging,reservations,tmp}`
  (`vectorStoreCachePaths`). The vector store key is `(vaultStateHash, embeddingSetId)`.
- coral-needle runtime binding: `coral-needle/<version>/<platform>-<arch>/coral-needle.node`
  (`coralNeedleInstallDir`).
- ONNX embedding model + tokenizer artifacts: under the same cache root, fetched from Hugging Face
  (`local-onnx.ts` / `dense/artifacts.ts:466`).

### Publisher lane

`VaultPublisher` is the daemon's single in-process appender for edition publication. It wraps
`EditionLedger` and `FrontierJournal` with a serial, coalescing `LevelReconciler` structural lane
(`structuralReconciler` -> `VaultPublisher.actStructuralLane`), and production build outputs append
through `VaultPublisher.commitBuildOutput` -> `EditionLedger.commit`. Build intents are `rebuild`,
`refresh`, `save`, and `dense-publication`; barrier intents are `dirty-frontier`, `diagnostic-frontier`,
and `clear`. Consecutive build intents coalesce only within the same `buildLaneForIntent` group:
`rebuild`/`refresh`/`save` are lexical, while `dense-publication` is dense.

Dense publication is a distinct sequential same-frontier edition commit. A lexical build can publish an
edition whose dense arm is `unavailable` with reason `dense-publication-pending`; after that edition is
committed, `enqueueDensePublication` enqueues a dense intent on the same publisher lane. Search GC is
deliberately outside this lane (see the GC section).

### Build / publish path

- **`LoadVault`** → `ensureIndexedSnapshot` → `refreshIndexedSnapshot`.
- **`Rebuild`** → always `publishFreshSnapshot(..., {prepareRetrieval:true})`
  (`DaemonSnapshotStore.rebuild`) with **no reusable base**, so it is always a full rebuild.
- **`Refresh`** → `refreshIndexedSnapshot`: computes a **content delta**
  (sha256 per file vs stored `contentHash`, `snapshotContentDelta`); if `changedCount === 0` it keeps
  the current edition's corpus snapshot, ensures the lexical snapshot is loaded, checks
  `retrievalReadyForEdition`, and fire-and-forgets `enqueueDensePublication(..., {force:true})` when dense
  is not ready; otherwise it reports the delta (`reportRefreshDelta`) and rebuilds — **incrementally when
  the active snapshot is a reusable base** (`reusableBaseForSnapshot`: index identity tuple _and_
  base-reuse implementation identity both match), reusing untouched partitions' segment bytes and
  re-parsing only the affected partitions; on an identity mismatch or an absent/invalid base it does a full
  rebuild (recording an `incrementalFallbackReason`). The implementation identity hashes the built
  `optsidian` bundle; a daemon run from source has none and always rebuilds in full.
- **`publishSaveSnapshot`**: save-on-write entrypoint. It runs the same incremental-with-full-fallback
  rebuild as refresh, but tags embedding work with the scheduler `save` lane and prepares dense
  publication for the new corpus revision. It passes `useActiveBase: true` on the queued intent; the
  publisher lane resolves that inside `publisherLaneSnapshotOptions` by calling `reusableBaseForSnapshot`
  against the lane head.
- **`publishFreshSnapshot`**: calls `recoverVault`, records a scan boundary, enqueues the lexical
  `rebuild`/`refresh`/`save` intent, and waits for the publisher lane to commit the lexical edition.
  `publisherLaneEffects.buildSnapshot` builds the corpus, publishes the corpus artifacts, and returns a
  lexical edition candidate whose dense arm is `unavailable` with reason `dense-publication-pending` when
  retrieval was requested. If `prepareRetrieval` is set, `publishFreshSnapshot` then calls
  `enqueueDensePublication`; it awaits that follow-up only when `awaitDense` is true or no embedding lane
  was provided.
- **`publishBuiltSnapshot`**: stores the link-graph sidecar, writes + fsyncs + content-verifies each
  segment (skips segments already present with matching hash), writes the snapshot manifest with
  temp-file + fsync + rename, then calls `recoverVault`.
- **`buildRetrievalSnapshotPublication`**: builds the embedding set (`embeddingSetBuilder.build`),
  computes `embeddingSpaceId`, recipe freshness id, and manifest-addressed `generationId`, builds a
  **staging** vector generation, **promotes** it (`vectorPool.buildStagingGeneration` +
  `promoteBuiltGeneration`), constructs the retrieval envelope, and returns a `DenseEditionFresh` arm for
  the edition.
- **`publishRetrievalSnapshot`**: for an already-committed lexical edition, builds/stores a retrieval
  envelope by enqueuing `dense-publication`; the publisher lane commits a same-frontier edition whose dense
  arm names the fresh generation.

Embedding happens on load/rebuild/refresh and on save-on-write. Save-on-write is a debounced
**incremental lexical rebuild** — reusing the active snapshot's untouched partition segments and
re-parsing only the affected partitions — followed by a `dense-publication` intent that commits dense for
that exact lexical revision. It falls back to a full rebuild when no reusable base is available (details in
§6).

### Vector generation swap (drain by refcount)

`VectorGenerationPool.promoteBuiltGeneration` opens the promoted generation as a query handle and
updates the in-memory `activeByKey` slot with `flipActive`. The previous handle is retired only after
its refcount reaches zero, so in-flight readers keep their lease. `pinReadableGeneration` first reuses a
matching in-memory handle; otherwise it validates the edition-named committed metadata
(`generationId`, manifest hash, DB path, key, and spec) and lazy-opens that exact generation with
single-flight protection. A read context releases the vector lease and GC pin before releasing its
lexical pin.

### Dense freshness signal

The retrieve `dense` field is a read-time `DenseSignal`, not a persisted store. `pinLexicalReadContext`
starts with `coldDenseSignal(liveDocuments.size)`. When a dense generation attaches,
`attachDenseGenerationLease` builds a per-doc usability mask by comparing each live lexical document's
`contentHash` with the retrieval embedding-set record, then `denseSignalForUsability` derives:

- `cold`: no committed readable dense generation attached (`generationAgeMs: null`).
- `rebuilding`: an attached generation is not comparable to the requested embedding space.
- `stale`: a comparable generation is attached, but at least one live document is absent or masked by
  `contentHash`.
- `fresh`: a comparable generation is attached and every live document has matching dense coverage.

`pendingCount` is the number of live documents absent/masked by that content-hash check, and
`generationAgeMs` comes from vector generation metadata. The signal is returned on ready and
soft-not-ready retrieve responses and is never part of scoring or a read-path gate.

### Garbage collection — background, refcount-gated

`markSweepGc` → `queueGc` schedules a **background** sweep on `setImmediate(...)` + `unref()`,
serialized on a coalesced per-vault GC chain outside the publisher lane. GC is best-effort cleanup,
not part of the edition publication contract; `recoverVault` only prepares storage, and explicit
`requestGc` drains the chain when callers/tests need quiescence. `runBackgroundGc` runs
`markSweepSearchGc` (retrieval envelopes, snapshots, segments, link graphs) → `markSweepVectorGc`
(vector generation dirs, then empty store roots) → stale tmp sweep.

Search GC remains safe under concurrent commits by recomputing roots for each candidate and validating
the current writer token immediately before every search-artifact unlink. `DaemonSnapshotStore.close`
cancels pending GC timers and waits for any active GC chain before releasing publisher leases, so a
closed store cannot leave a stale sweeper racing a restarted store's in-memory vector pins.

**GC roots** (`gcRootsAsync`) are refcount-, ledger-, and in-flight-gated:

- `liveEditionsForGcUnder(paths.rootDir)`: every ledger's head edition plus its latest-fresh edition,
  and each edition's transitive corpus, link graph, retrieval envelope, and vector generation.
- In-flight corpus manifests/link graphs and in-flight retrieval envelopes.
- Loaded snapshots with `refCount > 0`.
- The newest `retentionCount` snapshot and retrieval files.
- Pinned vector generations held by live read contexts.

Stale vector generations that are not rooted are swept through the daemon-wide
`SharedReclamationAuthority`, which protects sibling ledgers sharing the same
`(vaultStateHash, embeddingSetId)` vector store by considering latest-fresh editions, in-memory pins,
and build reservations under a per-key `ExclusiveClaim`. A pinned or in-flight artifact always
survives.

**Retention** (`retentionCount`) defaults to `2` in the running daemon — `ProfileManager` passes
`normalized.cache.snapshotRetention` (`runtime-profile.ts:98`, default 2; env
`OPTSIDIAN_SEARCH_SNAPSHOT_RETENTION_COUNT`) into `createDaemonSnapshotStore`
(`ProfileRuntime.create`). The store's own fallback when constructed without that option is
`DEFAULT_RETENTION_COUNT = 8` (`createDaemonSnapshotStore`). In-memory loaded-snapshot budgets are
separate: count cap and byte cap (`DaemonSnapshotStore.enforceBudget`, evicts only `refCount === 0`, LRU).

**Manual GC**: `Prune` (`SearchCacheCatalog.prune`) removes store directories unused for
`unusedDays` (default in catalog), skipping store ids protected by any live pin
(`ProfileManager.pruneSearchCaches`).

**Vector dedup**: there is **no per-vector deduplication before build** —
`vectorChunksForEmbeddingSet` maps 1 record → 1 chunk. "Dedup" in this subsystem is only cache-catalog
record dedup by `storeId` (`cache-catalog.ts:369`). Content-addressing comes from the `embeddingSetId`
being a hash over projected vectors, so identical corpora yield an identical generation.

### coral-needle runtime artifact lifecycle

The native vector index is `coral-needle` (`CORAL_NEEDLE_VERSION = "v0.3.0"`,
`vector-store/artifact.ts:10`). `ensureCoralNeedleBinding` (`artifact.ts:124`):

- Honors `OPTSIDIAN_CORAL_NEEDLE_BINDING` as an explicit path override (`artifact.ts:128-132`).
- Otherwise resolves the platform/arch release asset and downloads it from GitHub releases via
  `net/github.ts` `downloadFileStreaming(..., { sendAuth: false })` (`artifact.ts:8, 191-194`).
- **Verifies SHA256 + exact size twice**: the archive (`verifyArchiveData`) and every extracted file
  (`verifyFileData`), against hard-coded per-asset digests (`RELEASE_ASSETS`). On Windows those files are
  the `.node` binding and the `duckdb.dll` it loads. Install is atomic (temp dir → rename) under a 30 s directory lock
  (`CORAL_NEEDLE_INSTALL_TIMEOUT_MS`, `:14, 164`).
- Cached at `<cacheRoot>/coral-needle/v0.3.0/<platform>-<arch>/coral-needle.node` beside a manifest
  (`artifact.ts:147-153, 202-206`).

Each `CoralNeedleInstance` runs as a **forked subprocess** (`process-instance.ts:83-87`) that lazily
`require`s the native `.node` on first use (`process-entry.ts`, via `loadCoralNeedleBinding`,
`binding.ts:30-53`), isolating a native crash from the daemon. Roles are `staging` (build) and `query`
(promoted generation). Native `searchVector` is the production dense search. Production always uses
the subprocess factory that lazy-downloads the managed coral-needle binding; test-only in-memory
doubles live under `tests/` and are injected directly through `VectorGenerationPool({ factory })`.

---

## 5. End-to-end timelines

### (a) Cold first query after daemon start

1. Client `ensureReady` finds no usable owner and detaches `node <bin> __search-daemon`.
2. Daemon binds a fresh per-incarnation socket, writes the tenancy record with a fresh `incarnationId`
   and monotonic `epoch`, constructs the runtime, and transitions from `starting` to `ready`. Clients
   wait through `WaitReady` rather than polling.
3. Lexical `search` → `Search` RPC → `store.pin` builds the corpus snapshot on first touch
   (`ensureActiveSnapshot` → `publishFreshSnapshot`), warms one search-execution worker on that
   snapshot, then runs the positional query (`service.ts:294-358`).
4. Pin released refcount-only; a background GC is queued (`markSweepGc` on publish).

### (b) Note edit → save producer → lexical publish → dense attach

A profile/vault runtime starts one `VaultChangeProducer` when a vault is known
(`ProfileRuntime.startSaveWatcherForVault`). The producer coalesces `.md` file changes into dirty marks
and falls back to periodic content-delta scanning when native watch registration fails
(`watcher.ts:42-274`). Dirty marks enqueue `publishSaveSnapshot` on the scheduler `save` lane
(`ProfileRuntime.enqueueSaveSnapshot`).

The save drain performs a debounced lexical publish through `publishSaveSnapshot` ->
`publishFreshSnapshot`. The publisher lane resolves the active reusable base with
`publisherLaneSnapshotOptions` -> `reusableBaseForSnapshot`, so the rebuild is incremental when the lane
head is reusable and falls back to full otherwise; `publishBuiltSnapshot` still reuses unchanged
segment bytes/hashes on disk. Dense requested by the save path is durable in two sequential edition
commits: first a lexical-only edition with dense `unavailable` / `dense-publication-pending`, then a
follow-up `dense-publication` intent builds and promotes dense for that same corpus/frontier and commits a
same-frontier edition naming the fresh generation. During the gap, reads pin the new lexical revision and
changed/new docs simply ride lexical-only because their dense records are absent or
`contentHash`-mismatched.

### (c) `origin=text` hybrid query — model cold vs warm

- **Warm and dense usable**: `retrieve` pins lexical, attaches dense, encodes the query from the live
  model session, searches the attached vector lease, RRF fuses in the worker, and releases the read
  context (`service.ts:245-334`).
- **Model cold but dense usable**: `origin=text` encode triggers `ensureSession` -> `pickLoadDevice`
  (`auto` by default: real probe, then GPU if it fits or CPU otherwise) -> `startLoadWithFallback` ->
  session cached -> post-encode idle unload (`lifecycle.ts`). Query encodes are single-flighted by
  the scheduler (`EmbedScheduler.querySingleFlights`).
- **Dense cold/stale/rebuilding/unreadable**: no model load is attempted for `origin=text`; the query is
  served lexical/link-only with `dense.state` explaining why dense did not contribute
  (`resolveRetrieveOriginVector`).

### (d) Generation swap while a query is in flight

1. Query A pins lexical and attaches dense through `DaemonSnapshotStore.tryAttachDenseGeneration`, which
   calls `pinReadableGeneration` to return a vector lease for the committed generation
   (`pool.ts:240-280`).
2. A `Rebuild`, `Refresh`, or save-lane build promotes a new generation. The manager keeps handles
   separate by vector key and generation id, and old handles drain by refcount (`pool.ts:88-99,
240-280`).
3. Query A's `searchVector` on the old lease completes; `releaseReadContext` drops the vector lease/GC
   pin and lexical pin (`DaemonSnapshotStore.releaseReadContext`). Query B can attach the new generation.
   No query ever reads a half-closed index.

### (e) Model idle-unload

After the last encode, `armIdleUnload` schedules `unload` at `idleMs` (5 min default) on an `unref`'d
timer; when it fires the session closes and VRAM/CPU memory is released
(`ModelSessionLifecycle.armIdleUnload`; `ModelSessionLifecycle.unload`). The **daemon stays up** — only
the model session is freed. A later encode re-loads on demand.

### (f) Daemon restart with a dirty index

1. New daemon binds a fresh per-incarnation socket, increments the slot epoch, and writes a fresh
   tenancy record. Only the deterministic no-nonce fallback path probes before reclaiming a refused
   socket path; normal nonce'd respawn never touches the predecessor's path.
2. On the next lifecycle/query, `recoverVault` ensures the search-store directories exist and queues
   the edition-derived background GC.
3. The daemon schedules startup recovery after `phase = "ready"`: `recoverRetrievalStartupState` sweeps
   vector store staging/tmp directories and search-store tmp directories.
4. The first retrieve after restart can still attach an on-disk committed dense generation even if no
   in-memory vector handle exists: `pinReadableGeneration` validates the committed generation metadata
   against the edition-named generation id, manifest hash, DB path, key, and spec, then lazy-opens the
   generation with single-flight protection.

---

## 6. Incremental lexical rebuild — determinism invariant

True incremental lexical rebuild is **implemented** (not deferred). `Refresh`, `LoadVault`, and
save-on-write reuse the active snapshot as a validated base (`reusableBaseForSnapshot` /
`publisherLaneSnapshotOptions`); `buildCanonicalSearchSnapshotIncremental` then reuses the untouched
partitions' segment bytes and re-parses only the affected partitions' fresh paths (deletions force-affect
their own partition). Base reuse is gated on two fences: the index identity tuple must match, **and** the
`baseReuseImplementationIdentity` (analyzer identity + daemon binary hash) must match — a binary change
forces one full recompute but never changes `corpusSnapshotId`/`lexicalIdentityHash`.

The incremental path preserves the canonical full-rebuild identity **exactly**: global link resolution,
global BM25 reduction, reused segment decoding, and affected-partition selection by
`partitionIdForDocument` all converge on the same `buildCanonicalSearchSnapshotFromSegments`. A
determinism gate (`tests/search-builder-ac1-incremental.test.mjs`, `assertIncrementalEqualsFull`) proves
incremental output is byte-identical to a full rebuild of identical content — same `snapshotId`,
`corpusSnapshotId`, `linkGraphId`, canonical manifest bytes, and per-partition segment bytes. Any
build-time anomaly throws and falls back to a full rebuild (`buildSnapshotWithIncrementalFallback`), so
partial or divergent output is never published.
