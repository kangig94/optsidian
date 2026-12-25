# Architecture

`optsidian` is an LLM-optimized wrapper over the native Obsidian CLI. It ships two binaries —
`optsidian` (CLI) and `optsidian-mcp` (an MCP server) — that sit on a single shell-independent
core. The CLI and MCP adapters translate their respective transports into raw-string calls into
`src/core/*`, which returns structured results. Search and similarity are served through one
resident search daemon using a single protocol-v5 RPC socket, immutable lexical/retrieval snapshots,
Kiwi Korean morphology worker pools, a process-scoped embed scheduler/model lifecycle, and one
process-scoped vector generation manager for dense retrieval.

This document anchors the layer graph, the dependency rules, and the per-directory modification
policy. It describes architectural roles and decisions — not source contents. For developer
workflow and the implicit invariants in prose, see [`development.md`](development.md); for the
native-first command policy, see [`native-first-policy.md`](native-first-policy.md).

## Layers

```
L3 adapters   CLI (src/cli.ts, src/cli/*)        MCP (src/mcp.ts, src/mcp/*)
              Search daemon peer (src/daemon/*)
                     \      all depend down only        /
L2 core              CORE (src/core/*): read edit write apply-patch frontmatter
                     copy mkdir grep + search/* + kiwi/*   (raw-string in / structured out)
L1 platform   native/* (Obsidian CLI + GUI)   net/github.ts   errors.ts / version.ts / entry-scripts.ts
              external-tool.ts                    |
                                         update/* (uses net + external-tool)
```

| Layer                  | Modules                                                                                                                                                                     | Role                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L3 — adapters / daemon | `src/cli.ts`, `src/cli/*`, `src/mcp.ts`, `src/mcp/*`, `src/daemon/*`                                                                                                        | CLI and MCP translate their transports into core calls or daemon RPC calls; the search daemon owns snapshot serving, retrieval, indexing, worker pools, the process-scoped embed scheduler/vector manager, the single RPC socket, and status. CLI adapters also apply the native-first policy and delegate to the native Obsidian CLI. |
| L2 — core              | `src/core/*` including `search/*` and `kiwi/*`                                                                                                                              | Shell-independent command layer shared by both adapters: raw-string in, structured out. Editing, frontmatter, search/indexing, Korean analysis.                                                                                                                                                                                        |
| L1 — platform          | `src/native/*`, `src/net/github.ts`, `src/errors.ts`, `src/version.ts`, `src/entry-scripts.ts`, `src/external-tool.ts`, `src/canonical-path.ts`, `src/replace-by-rename.ts` | OS- and service-facing primitives: native Obsidian invocation + GUI launch, GitHub HTTP, error/exit-code types, version. `src/update/*` composes net + `src/external-tool.ts` for self-update.                                                                                                                                         |

## Dependency Rules

1. **Downward only.** L3 may depend on L2 and L1; L2 and L1 never import L3. The core is the
   shared substrate, not a consumer of the adapters.
2. **Core purity.** `src/core/*` must not touch `process.argv` / `process.stdin` / `process.stdout`
   and must not perform native delegation. Core is raw-string in / structured out so the CLI and MCP
   adapters can both call it unchanged (`development.md`).
3. **Kiwi never imports search.** `src/core/kiwi/*` is standalone Korean-analysis infrastructure;
   `src/core/search/analyzer.ts` adapts Kiwi for search in one direction only. The reverse import is
   forbidden (`development.md`).
4. **All vault mutations resolve through `resolveVaultPath`.** Every read/write/edit path passes
   through `src/core/path.ts` `resolveVaultPath`, which keeps paths inside the vault and rejects
   symlink escapes (`development.md`).

## Modification Policy

| Directory                                   | Modification rule                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/*`                                | Pure and shared. No `process.*` I/O, no native delegation. New logic lives here so both adapters get it; adapters stay thin.                                                                                                                                                                |
| `src/core/search/*`                         | Changing the analyzer, token channels, indexed fields, or ranking in a way that affects snapshot contents requires bumping the relevant search identity/schema version (see [Search](#search)). Snapshot indexing, query analysis, positional retrieval, and ranking must stay consistent.  |
| `src/core/kiwi/*`                           | Standalone. Must not import `search/*`.                                                                                                                                                                                                                                                     |
| `src/core/lifecycle/*`                      | L2 lifecycle primitive substrate (`ProcessToken`, `ExclusiveClaim`, `ConditionalCommit`/`Attempt`, `LevelReconciler`, `FrontierJournal`, `installArtifact`). Pure and shared; must NOT import `src/daemon/*`, `src/cli/*`, or `src/mcp/*` (enforced by `tests/import-boundaries.test.mjs`). |
| `src/daemon/*`                              | L3 search-daemon adapter. Owns socket transport, snapshot-store MVCC/GC, worker pools, vault registry, request scheduler, and `EmbedScheduler`. Bump the RPC protocol version on breaking wire changes. No upward dependency on `src/cli/*` or `src/mcp/*`.                                 |
| `src/cli/policy.ts`                         | The native-first policy table. Classify every new command (delegate / optimize / extend) and keep the table, its regression test, and the docs in sync.                                                                                                                                     |
| `src/mcp/tools.ts`                          | MCP tool registration. zod input schemas and the `destructiveHint` / `openWorldHint` annotations must match real behavior.                                                                                                                                                                  |
| `src/native/*`, `src/net/*`, `src/update/*` | Platform layer. No upward dependency on the adapters; no core dependency on these.                                                                                                                                                                                                          |

## Extension-Point Catalog

### CLI command surface

The native-first policy (`src/cli/policy.ts`) sorts every command into one of three classes.
`src/cli/policy.ts` is the source of truth — cite the symbols, not a re-typed list.

| Class    | Symbol                       | Meaning                                                                                                                                                |
| -------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| delegate | `NATIVE_SUFFICIENT_COMMANDS` | Native Obsidian CLI behavior is sufficient; `optsidian` passes the command straight through.                                                           |
| optimize | `read`                       | The native name is kept but the behavior is replaced with an LLM-friendlier one (line ranges, bounded output).                                         |
| extend   | `EXTENDED_COMMANDS` (14)     | No native equivalent: `search, similarity, index, config, grep, frontmatter, edit, apply_patch, write, copy, mkdir, open-gui, update, plugin:install`. |

A regression test enforces that no command is both implemented and native-sufficient
(`native-first-policy.md` guardrail).

### MCP tool surface — 5 tools

Registered in `src/mcp/tools.ts`; the canonical list is `MCP_TOOL_NAMES` in `src/cli/help.ts`.

| Tool          | Notes                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `command_map` | Routing helper — reports the available tools and command map at runtime.                                                                    |
| `command_run` | ⚠ `destructiveHint: true, openWorldHint: true`. Runs any Optsidian command, including native-delegated ones, reaching the running Obsidian. |
| `write`       | → `writeVaultFile` (atomic).                                                                                                                |
| `edit`        | → `editVaultFile`.                                                                                                                          |
| `apply_patch` | → `applyVaultPatch`.                                                                                                                        |

`command_run` is part of the V1 MCP contract because it is the MCP-to-CLI bridge for CLI-only and
native-delegated Optsidian commands. Keep this list synchronized with `MCP_TOOL_NAMES`.

## Daemon & Lifecycle State

There is exactly **one** search daemon process. It is started by the shared daemon client, owns a
single bind-backed protocol-v5 RPC socket, and serves multiple vaults. The bind is the tenancy commit:
the daemon writes its record only after `listen()` succeeds, with a monotonic `epoch` and random
`incarnationId`. The daemon is resident until the no-request idle timer expires. The daemon constructs
one process-scoped `EmbedScheduler`; for local ONNX it owns a device-tagged embedding pool with a GPU
slot and a CPU-fallback slot under the daemon-global `GpuEmbeddingDevice` owner, plus one
`VectorGenerationManager`. Profile runtimes hold leases and own only profile-scoped search and analyzer
resources. Embedding model sessions have their own idle unload lifecycle inside workers, so
zero-footprint-at-rest applies to loaded model sessions rather than to the daemon process. Background
embed/watch/scheduler activity does not reset the daemon idle timer; idle expiry runs
`drain("draining")`, which relinquishes the socket and owner record before closing profile,
scheduler, model, and vector owners.

For the full runtime lifecycle — daemon birth/death, model session load/unload, per-mode request
flow, and cache/index build/publish/GC — see [`lifecycle.md`](lifecycle.md).

| Process       | Hidden verb       | Module                 | Transport & lifecycle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------- | ----------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Search daemon | `__search-daemon` | `src/daemon/server.ts` | Detached `node <bin> __search-daemon`; one Unix domain socket under the runtime search-daemon directory (a named pipe on Windows). The dispatcher exposes method-layer query capabilities (`Status`, `WaitReady`, `Search`, `Retrieve`) and control capabilities (`Status`, `WaitReady`, `LoadVault`, `Rebuild`, `Refresh`, `Compact`, `Clear`, `Prune`, `Shutdown`). CLI `search` uses `Search` for default lexical search and switches to `Retrieve` for vector/hybrid retrieval, while `explain` uses `Retrieve`. Mutating/work methods carry the current `incarnation`; stale incarnations are retryable lifecycle errors. The daemon owns snapshot MVCC, retrieval generations, worker pools, the process embed scheduler/vector manager, query caches, and loaded vault state. |

**Install / update lifecycle.** A release is one npm package, `optsidian.tgz`, plus its attestation.
npm owns the installed files, the commands on `PATH`, dependencies, and removal; there is no install
manifest. `optsidian update` downloads the package, verifies the attestation with `gh`, stops the search
daemon (it starts workers from the files being replaced), and runs `npm install --global` on the
prefix that holds the running copy (`src/update/installer.ts`). `optsidian-mcp register` adds the server
to the Claude and Codex CLIs (`src/mcp/registration.ts`).

## Search

The search subsystem spans `src/core/search/*`, `src/daemon/search-store/*`, and
`src/daemon/vector-store/*`.

Vector search is off by default (embedding provider `none`): only the lexical index is built, and
vector, hybrid, and similarity requests are rejected. The dense behavior below applies once
`OPTSIDIAN_SEARCH_EMBEDDING_PROVIDER` names a provider.

- **Snapshot identity is content-addressed.** The active corpus snapshot id is the hash of the
  canonical snapshot manifest. Retrieval snapshots add the retriever plan, embedding set, link
  resolver/scoring identity, and ranking feature version. `embeddingSpaceId` and
  `embeddingRecipeFreshnessId` are stored as sibling identity fields on vector metadata and retrieval
  envelopes; they are not folded into `embeddingSetId` or `retrievalSnapshotId`.
- **MVCC, not read-time planning.** Search pins one immutable snapshot for each request. Index jobs
  build and publish new snapshots atomically, and active requests keep their pinned snapshot until
  release. Query release is refcount-only; file deletion and mark-sweep GC are control/index
  maintenance operations.
- **Search and Retrieve are separate query paths.** The daemon RPC accepts `Search` for default lexical
  search, and `Retrieve` for `origin=text`, `origin=note`, `origin=pair`, `origin=global`,
  vector/hybrid search, similarity, and explain. Retrieve pins the active lexical corpus first, then
  optionally attaches a committed dense generation. For `origin=text` flows, including text-derived
  vector/hybrid search and `similarity left-text`, cold, stale, rebuilding, unreadable, or
  space-mismatched dense falls back to lexical/link results with
  `dense: { state, pendingCount, generationAgeMs }`; even `retrieval=vector` falls back instead of
  returning an empty result solely because dense cannot contribute. `origin=note`, `origin=pair`, and
  `origin=global` use stored source vectors from the attached generation; when that source/stored
  vector is absent or stale they return soft `index-not-ready` / `source-vector-missing` with
  `pendingCount` and do not load the model. Dense readiness is not a ranking gate.
- **Query pipeline.** Query search is planned by `SearchQueryPlanner`, scheduled by
  `SearchQueryScheduler` / `SearchQuerySession`, merged by `ResultAggregator`, and hydrated by
  `ResultHydrator`. The retained monolithic `executeSearchJob` / `querySearch` path is the test
  determinism oracle (AC6 baseline), not dead code or the daemon query path.
- **Lexical, dense, and link retrieval.** Lexical retrieval is positional postings over analyzer
  channels. Dense retrieval is a read lease from the process `VectorGenerationManager`, globally gated
  by `EmbeddingSpace` comparability and per document by `contentHash` against the live lexical corpus.
  Link retrieval uses the link graph carried with snapshot/shard handles so adjacency candidates
  survive fanout. Phrase, coverage, proximity, rarity, exact identity, snippets, dense agreement,
  link agreement, RRF score, and explain traces are sourced from pinned snapshot data.
- **Worker pools and embed scheduling.** Query analyzer workers serve latency-sensitive query
  tokenization; index analyzer workers serve snapshot builds. Search execution runs in a dedicated pool
  with request deadlines and cancellation. Embedding encode/build work goes through the process
  `EmbedScheduler` lanes `query > save > refresh > rebuild`; document embedding reads 32-document
  candidate windows, but the worker consumes a token-budgeted prefix of each window as the GPU unit
  boundary (one dynamic `session.run` when supported), and query encodes are single-flighted.
- **Idle-ready search leases.** Query sessions lease only ready, idle search-execution slots. Leasing is
  atomic, targeted `runOnSlot` consumes the lease, and busy/leased slots are excluded from later leases.
  Scheduler fairness is single-source: active sessions share idle capacity first, then any otherwise
  idle slots are relaxed to runnable sessions.
- **Coverage modes.** `coverage=full` is collect-all: all planned shard units are scheduled and the
  final global ordering is independent of batch composition. `coverage=bounded` schedules a
  deterministic bounded prefix for shard/work budgets and returns warning labels; time budgets are
  best-effort and marked non-reproducible.
- **Korean.** Hangul routes to Kiwi when enabled, with the model downloaded as a SHA256-pinned
  artifact on first use. Parallelism comes from isolated workers, not concurrent calls into one
  analyzer object.

## Host-API Dependency Map

| Host API                                  | Used for                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Native Obsidian CLI (`obsidian`)          | Delegated commands and vault discovery.                                                                                            |
| `obsidian://` URI (`src/native/gui.ts`)   | Launching / focusing the Obsidian GUI.                                                                                             |
| Kiwi (`kiwi-nlp`)                         | Korean morphological analysis (WASM).                                                                                              |
| ONNX Runtime                              | Local embedding model sessions in embedding workers.                                                                               |
| `coral-needle`                            | Native vector index instances for built dense generations; tests inject a fake instance when the native `.node` binding is absent. |
| GitHub releases API (`src/net/github.ts`) | Fetching the Kiwi model artifact and self-update releases.                                                                         |

**Security invariant to preserve.** `src/net/github.ts` strips the `Authorization` header on
cross-origin redirects and resolves tokens via `GITHUB_TOKEN` / `gh` / git-credential, in that order.
Do not regress this when changing the HTTP path.
