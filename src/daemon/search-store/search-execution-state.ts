import type { BoundGroup, BoundHints } from './types.js';
import { SEARCH_TOKEN_CHANNELS } from '../../core/search/analysis/channels.js';
import type {
  SearchTextAnalysis,
  SearchTokenChannel,
  SearchTokenChannelTerms,
} from '../../core/search/analysis/channels.js';
import type { NormalizedSearchParams } from '../../core/search/internal-types.js';
import { bm25BoundKey, exactDominanceLambda } from '../../core/search/ranking/score.js';
import type { ExactDominanceBound } from '../../core/search/ranking/score.js';
import { createLinkGraphView } from '../../core/search/retrieval/link.js';
import type { SearchSnapshot } from '../../core/search/retrieval/positional/engine.js';
import {
  bm25TermScoreFromStatsLookup,
  buildSearchSnapshotFromSegments,
  createPositionalBm25StatsLookup,
  createSearchFieldLengthLookup,
} from '../../core/search/retrieval/positional/snapshot.js';
import { POSITIONAL_FIELD_BY_ID } from '../../core/search/retrieval/positional/types.js';
import { SEARCH_PROPERTIES } from '../../core/search/schema.js';
import { sharedBytes, type SearchExecutionSnapshotHandle } from './result-shaping.js';

export type SearchExecutionCacheStats = {
  entries: number;
  limit: number;
  hits: number;
  misses: number;
  evictions: number;
  preloads: number;
  snapshotIds: string[];
};

export type SearchExecutionPreloadResult = {
  snapshotId: string;
  cacheHit: boolean;
  cache: SearchExecutionCacheStats;
};

export type SearchExecutionWarmResult = {
  snapshotId: string;
  cacheHit: boolean;
};

export type SearchExecutionState = {
  snapshot: SearchSnapshot;
};

const SEARCH_EXECUTION_STATE_CACHE_LIMIT =
  envPositiveInt(process.env, 'OPTSIDIAN_SEARCH_EXECUTION_CACHE_SNAPSHOTS') ?? 2;
const searchExecutionStateCache = new Map<string, SearchExecutionState>();
const bm25SingleTermBoundCache = new WeakMap<SearchSnapshot, ReadonlyMap<string, number>>();
const searchExecutionStateCacheCounters = {
  hits: 0,
  misses: 0,
  evictions: 0,
  preloads: 0,
};

export function cachedSearchExecutionStateFromHandle(handle: SearchExecutionSnapshotHandle): {
  state: SearchExecutionState;
  cacheHit: boolean;
} {
  const cacheKey = searchExecutionStateCacheKey(handle);
  const cached = searchExecutionStateCache.get(cacheKey);
  if (cached) {
    searchExecutionStateCacheCounters.hits += 1;
    searchExecutionStateCache.delete(cacheKey);
    searchExecutionStateCache.set(cacheKey, cached);
    return { state: { snapshot: { ...cached.snapshot, bm25Stats: handle.bm25Stats } }, cacheHit: true };
  }
  searchExecutionStateCacheCounters.misses += 1;
  const state = searchExecutionStateFromHandle(handle);
  searchExecutionStateCache.set(cacheKey, state);
  while (searchExecutionStateCache.size > SEARCH_EXECUTION_STATE_CACHE_LIMIT) {
    const oldest = searchExecutionStateCache.keys().next().value;
    if (!oldest) break;
    searchExecutionStateCache.delete(oldest);
    searchExecutionStateCacheCounters.evictions += 1;
  }
  return { state, cacheHit: false };
}

function searchExecutionStateFromHandle(handle: SearchExecutionSnapshotHandle): SearchExecutionState {
  const snapshot = buildSearchSnapshotFromSegments({
    snapshotId: handle.snapshotId,
    segments: handle.segments.map((segment) => ({
      segmentId: segment.segmentId,
      partitionId: segment.partitionId,
      bytes: sharedBytes(segment.bytes),
    })),
    bm25Stats: handle.bm25Stats,
    ...(handle.linkGraph ? { linkGraph: createLinkGraphView(handle.linkGraph) } : {}),
    validateProjection: false,
  });
  return { snapshot };
}

export function searchExecutionStateFromShardHandle(handle: SearchExecutionSnapshotHandle): SearchExecutionState {
  const cached = touchCachedState(searchExecutionStateCacheKey(handle));
  if (!cached) return searchExecutionStateFromHandle(handle);

  const cachedBySegment = new Map(cached.snapshot.segments.map((segment) => [snapshotSegmentKey(segment), segment]));
  const segments = [];
  for (const requested of handle.segments) {
    const segment = cachedBySegment.get(snapshotSegmentKey(requested));
    if (!segment) return searchExecutionStateFromHandle(handle);
    segments.push(segment);
  }

  return {
    snapshot: {
      snapshotId: handle.snapshotId,
      documentCount: segments.reduce((sum, segment) => sum + segment.projection.documentCount(), 0),
      segments,
      bm25Stats: handle.bm25Stats,
      ...(cached.snapshot.linkGraph ? { linkGraph: cached.snapshot.linkGraph } : {}),
    },
  };
}

export function warmSearchExecutionSnapshot(handle: SearchExecutionSnapshotHandle): SearchExecutionWarmResult {
  const result = cachedSearchExecutionStateFromHandle(handle);

  return {
    snapshotId: result.state.snapshot.snapshotId,
    cacheHit: result.cacheHit,
  };
}

export function preloadSearchExecutionSnapshot(handle: SearchExecutionSnapshotHandle): SearchExecutionPreloadResult {
  const result = warmSearchExecutionSnapshot(handle);
  searchExecutionStateCacheCounters.preloads += 1;
  return {
    snapshotId: result.snapshotId,
    cacheHit: result.cacheHit,
    cache: searchExecutionCacheStats(),
  };
}

export function searchExecutionCacheStats(): SearchExecutionCacheStats {
  return {
    entries: searchExecutionStateCache.size,
    limit: SEARCH_EXECUTION_STATE_CACHE_LIMIT,
    hits: searchExecutionStateCacheCounters.hits,
    misses: searchExecutionStateCacheCounters.misses,
    evictions: searchExecutionStateCacheCounters.evictions,
    preloads: searchExecutionStateCacheCounters.preloads,
    snapshotIds: [...searchExecutionStateCache.values()].map((state) => state.snapshot.snapshotId),
  };
}

export function exactDominanceBoundForSearchHandle(input: {
  search: NormalizedSearchParams;
  snapshot: SearchExecutionSnapshotHandle;
  analysis: SearchTextAnalysis;
}): ExactDominanceBound {
  if (input.snapshot.bounds)
    return exactDominanceLambda({
      channelTermCounts: queryChannelTermCounts(input.analysis.channels),
      fields: input.search.fields ?? [...SEARCH_PROPERTIES],
      bm25SingleTermBounds: new Map(input.snapshot.bounds),
    });
  const snapshot = cachedSearchExecutionStateFromHandle(input.snapshot).state.snapshot;
  return exactDominanceBoundForSearchSnapshot({
    snapshot,
    analysis: input.analysis,
    search: input.search,
  });
}

export function exactDominanceBoundForSearchSnapshot(input: {
  snapshot: SearchSnapshot;
  analysis: SearchTextAnalysis;
  search: Pick<NormalizedSearchParams, 'fields'>;
}): ExactDominanceBound {
  return exactDominanceLambda({
    channelTermCounts: queryChannelTermCounts(input.analysis.channels),
    fields: input.search.fields ?? [...SEARCH_PROPERTIES],
    bm25SingleTermBounds: snapshotBm25SingleTermBounds(input.snapshot),
  });
}

// With field length and term frequency fixed, the rarest term gives the exact
// maximum. Only the document frequencies and corpus averages change on reuse.
function boundGroups(segment: SearchSnapshot['segments'][number]) {
  const lengths = createSearchFieldLengthLookup();
  const groups = new Map<string, BoundGroup>();
  for (const posting of segment.postings.allPostings()) {
    const separator = posting.term.indexOf('\u0000');
    const channel = posting.term.slice(0, separator) as SearchTokenChannel;
    const fieldId = posting.fieldId;
    const length = lengths(segment, posting.docId, channel, fieldId);
    const frequency = posting.positions.length;
    const key = [channel, fieldId, length, frequency].join('/');
    let group = groups.get(key);
    if (!group) {
      group = { channel, fieldId, length, frequency, terms: [] };
      groups.set(key, group);
    }
    group.terms.push(posting.term.slice(separator + 1));
  }
  const result = [...groups.values()];
  for (const group of result) group.terms = [...new Set(group.terms)];
  return result;
}

function snapshotBm25SingleTermBounds(snapshot: SearchSnapshot) {
  const cached = bm25SingleTermBoundCache.get(snapshot);
  if (cached) return cached;
  const { bounds } = computeBounds(snapshot);
  bm25SingleTermBoundCache.set(snapshot, bounds);
  return bounds;
}

export function computeBounds(snapshot: SearchSnapshot, previous?: BoundHints) {
  const hints: BoundHints = {};
  const bounds = new Map<string, number>();
  for (const channel of SEARCH_TOKEN_CHANNELS) {
    for (const field of SEARCH_PROPERTIES) bounds.set(bm25BoundKey(channel, field), 0);
  }

  const bm25StatsLookup = createPositionalBm25StatsLookup(snapshot.bm25Stats);
  for (const segment of snapshot.segments) {
    // A term found in one document proves the smallest possible positive DF.
    // Fall back to the complete segment if every such witness has disappeared.
    const old = previous?.[segment.segmentId];
    const reusable = old?.every(
      (group) =>
        !group.partial ||
        group.terms.some((term) => bm25StatsLookup.documentFrequency(group.channel, term, group.fieldId) === 1),
    );
    const groups = reusable && old ? old : boundGroups(segment);
    const saved: BoundGroup[] = [];
    for (const group of groups) {
      const { channel, fieldId, length, frequency, terms } = group;
      const field = POSITIONAL_FIELD_BY_ID[fieldId];
      if (!field) continue;
      const witnesses: string[] = [];
      let rarest = '',
        minimum = Infinity;
      for (const term of terms) {
        const count = bm25StatsLookup.documentFrequency(channel, term, fieldId);
        if (count > 0 && count < minimum) {
          minimum = count;
          rarest = term;
        }
        if (count === 1) {
          witnesses.push(term);
          if (witnesses.length === 4 || terms.length <= 64) break;
        }
      }
      if (terms.length <= 64 || !witnesses.length) saved.push(group);
      else saved.push({ ...group, terms: witnesses, partial: true });
      if (!rarest) continue;
      const key = bm25BoundKey(channel, field);
      const score = bm25TermScoreFromStatsLookup(bm25StatsLookup, channel, rarest, fieldId, frequency, length);
      if (!Number.isFinite(score) || score < 0) throw new Error('invalid BM25 bound observation for ' + key);
      if (score > (bounds.get(key) ?? 0)) bounds.set(key, score);
    }
    hints[segment.segmentId] = saved;
  }
  return { bounds, hints };
}

function touchCachedState(snapshotId: string): SearchExecutionState | undefined {
  const cached = searchExecutionStateCache.get(snapshotId);
  if (!cached) return undefined;
  searchExecutionStateCache.delete(snapshotId);
  searchExecutionStateCache.set(snapshotId, cached);
  return cached;
}

function searchExecutionStateCacheKey(handle: SearchExecutionSnapshotHandle): string {
  return handle.linkGraph ? `${handle.snapshotId}:${handle.linkGraph.linkGraphId}` : handle.snapshotId;
}

function snapshotSegmentKey(segment: { segmentId: string; partitionId: number }): string {
  return `${segment.partitionId}\u0000${segment.segmentId}`;
}

function queryChannelTermCounts(channels: SearchTokenChannelTerms): Partial<Record<SearchTokenChannel, number>> {
  const counts: Partial<Record<SearchTokenChannel, number>> = {};
  for (const channel of SEARCH_TOKEN_CHANNELS) counts[channel] = new Set(channels[channel]).size;
  return counts;
}

function envPositiveInt(env: NodeJS.ProcessEnv, key: string): number | undefined {
  const raw = env[key]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Math.max(1, Number(raw));
}
