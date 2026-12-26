import { SEARCH_TOKEN_CHANNELS } from '../../analysis/channels.js';
import type { SearchTokenChannel } from '../../analysis/channels.js';
import { SEARCH_BM25_B, SEARCH_BM25_D, SEARCH_BM25_K1 } from '../../constants.js';
import { CanonicalSegmentPostingsReader } from './segment-postings-reader.js';
import { ProjectionReader } from './segment-projection-reader.js';
import type { LinkGraphView } from '../../contracts.js';
import type { SearchSnapshot, SearchSnapshotSegment } from './engine.js';
import { POSITIONAL_SEARCH_FIELDS } from './types.js';

export type PositionalSnapshotSegmentInput = {
  segmentId: string;
  partitionId: number;
  bytes: Uint8Array;
};

export type PositionalBm25GlobalStats = {
  schemaId: number;
  corpusStats: readonly {
    channel: SearchTokenChannel;
    fieldId: number;
    documentCount: number;
    totalFieldLength: number;
    averageFieldLength: number;
  }[];
  rows: readonly {
    channel: SearchTokenChannel;
    fieldId: number;
    term: string;
    documentFrequency: number;
  }[];
  hash: string;
};

type PositionalBm25CorpusStats = PositionalBm25GlobalStats['corpusStats'][number];

export type Bm25TermScoreOptions = {
  k1?: number;
  b?: number;
  d?: number;
};

export type PositionalBm25StatsLookup = {
  corpusStats(channel: SearchTokenChannel, fieldId: number): PositionalBm25CorpusStats | undefined;
  documentFrequency(channel: SearchTokenChannel, term: string, fieldId: number): number;
};

export type SearchFieldLengthLookup = (
  segment: SearchSnapshotSegment,
  localDocId: number,
  channel: SearchTokenChannel,
  fieldId: number,
) => number;

type SearchFieldLengthDocCache = number[];

export function buildSearchSnapshotFromSegments(input: {
  snapshotId: string;
  segments: readonly PositionalSnapshotSegmentInput[];
  bm25Stats: PositionalBm25GlobalStats;
  linkGraph?: LinkGraphView;
  validateProjection?: boolean;
}): SearchSnapshot {
  const segments = input.segments.map((segment) => {
    const projection = new ProjectionReader(segment.bytes, { validate: input.validateProjection ?? true });
    return {
      segmentId: segment.segmentId,
      partitionId: segment.partitionId,
      bytes: segment.bytes,
      postings: new CanonicalSegmentPostingsReader(segment.bytes),
      projection,
    };
  });
  return {
    snapshotId: input.snapshotId,
    documentCount: segments.reduce((sum, segment) => sum + segment.projection.documentCount(), 0),
    segments,
    bm25Stats: input.bm25Stats,
    ...(input.linkGraph ? { linkGraph: input.linkGraph } : {}),
  };
}

function bm25CorpusStats(
  globalStats: PositionalBm25GlobalStats,
  channel: SearchTokenChannel,
  fieldId: number,
): PositionalBm25GlobalStats['corpusStats'][number] | undefined {
  return globalStats.corpusStats.find((entry) => entry.channel === channel && entry.fieldId === fieldId);
}

export function bm25DocumentFrequency(
  globalStats: PositionalBm25GlobalStats,
  channel: SearchTokenChannel,
  term: string,
  fieldId: number,
): number {
  const normalized = term.normalize('NFC').trim();
  return (
    globalStats.rows.find(
      (entry) => entry.channel === channel && entry.fieldId === fieldId && entry.term === normalized,
    )?.documentFrequency ?? 0
  );
}

const statsLookups = new WeakMap<PositionalBm25GlobalStats, PositionalBm25StatsLookup>();

export function createPositionalBm25StatsLookup(globalStats: PositionalBm25GlobalStats): PositionalBm25StatsLookup {
  const cached = statsLookups.get(globalStats);
  if (cached) return cached;
  const corpusByKey = new Map<string, PositionalBm25CorpusStats>();
  for (const entry of globalStats.corpusStats) {
    const key = bm25CorpusStatsKey(entry.channel, entry.fieldId);
    if (!corpusByKey.has(key)) corpusByKey.set(key, entry);
  }
  const frequencies = new Map<string, Map<string, number>>();
  let previous: PositionalBm25GlobalStats['rows'][number] | undefined;
  let terms: Map<string, number> | undefined;
  for (const row of globalStats.rows) {
    if (!terms || row.fieldId !== previous?.fieldId || row.channel !== previous.channel) {
      const key = bm25CorpusStatsKey(row.channel, row.fieldId);
      terms = frequencies.get(key) ?? new Map<string, number>();
      frequencies.set(key, terms);
      previous = row;
    }
    const term = row.term.normalize('NFC').trim();
    if (!terms.has(term)) terms.set(term, row.documentFrequency);
  }
  const lookup: PositionalBm25StatsLookup = {
    corpusStats: (channel, fieldId) => corpusByKey.get(bm25CorpusStatsKey(channel, fieldId)),
    documentFrequency: (channel, term, fieldId) =>
      frequencies.get(bm25CorpusStatsKey(channel, fieldId))?.get(term.normalize('NFC').trim()) ?? 0,
  };
  statsLookups.set(globalStats, lookup);
  return lookup;
}

export function createSearchFieldLengthLookup(): SearchFieldLengthLookup {
  const bySegment = new Map<SearchSnapshotSegment, Map<number, SearchFieldLengthDocCache>>();
  return (segment, localDocId, channel, fieldId) => {
    let byDoc = bySegment.get(segment);
    if (!byDoc) {
      byDoc = new Map();
      bySegment.set(segment, byDoc);
    }
    let lengths = byDoc.get(localDocId);
    if (!lengths) {
      lengths = searchFieldLengthDocCache(segment, localDocId);
      byDoc.set(localDocId, lengths);
    }
    const index = searchFieldLengthIndex(channel, fieldId);
    return index >= 0 ? (lengths[index] ?? 0) : 0;
  };
}

export function bm25TermScoreFromStatsLookup(
  lookup: PositionalBm25StatsLookup,
  channel: SearchTokenChannel,
  term: string,
  fieldId: number,
  frequency: number,
  fieldLength: number,
  options: Bm25TermScoreOptions = {},
): number {
  if (frequency <= 0 || fieldLength <= 0) return 0;
  const corpus = lookup.corpusStats(channel, fieldId);
  if (!corpus || corpus.documentCount <= 0 || corpus.averageFieldLength <= 0) return 0;
  const documentFrequency = lookup.documentFrequency(channel, term, fieldId);
  if (documentFrequency <= 0) return 0;
  return bm25TermScoreFromObservedStats(corpus, documentFrequency, frequency, fieldLength, options);
}

export function bm25TermScoreFromGlobalStats(
  globalStats: PositionalBm25GlobalStats,
  channel: SearchTokenChannel,
  term: string,
  fieldId: number,
  frequency: number,
  fieldLength: number,
  options: {
    k1?: number;
    b?: number;
    d?: number;
  } = {},
): number {
  if (frequency <= 0 || fieldLength <= 0) return 0;
  const corpus = bm25CorpusStats(globalStats, channel, fieldId);
  if (!corpus || corpus.documentCount <= 0 || corpus.averageFieldLength <= 0) return 0;
  const documentFrequency = bm25DocumentFrequency(globalStats, channel, term, fieldId);
  if (documentFrequency <= 0) return 0;
  return bm25TermScoreFromObservedStats(corpus, documentFrequency, frequency, fieldLength, options);
}

function bm25TermScoreFromObservedStats(
  corpus: PositionalBm25CorpusStats,
  documentFrequency: number,
  frequency: number,
  fieldLength: number,
  options: Bm25TermScoreOptions = {},
): number {
  const k1 = options.k1 ?? SEARCH_BM25_K1;
  const b = options.b ?? SEARCH_BM25_B;
  const d = options.d ?? SEARCH_BM25_D;
  const idf = Math.log((corpus.documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5) + 1);
  const tf = frequency / fieldLength;
  return (idf * (d + tf * (k1 + 1))) / (tf + k1 * (1 - b + (b * fieldLength) / corpus.averageFieldLength));
}

function bm25CorpusStatsKey(channel: SearchTokenChannel, fieldId: number): string {
  return `${channel}\u0000${fieldId}`;
}

const SEARCH_FIELD_LENGTH_STRIDE = POSITIONAL_SEARCH_FIELDS.length;
const SEARCH_FIELD_LENGTH_CHANNEL_INDEX = Object.fromEntries(
  SEARCH_TOKEN_CHANNELS.map((channel, index) => [channel, index]),
) as Record<SearchTokenChannel, number>;

function searchFieldLengthDocCache(segment: SearchSnapshotSegment, localDocId: number): SearchFieldLengthDocCache {
  const lengths: SearchFieldLengthDocCache = [];
  for (const entry of segment.projection.fieldLengths(localDocId)) {
    if (entry.fieldId < 0 || entry.fieldId >= SEARCH_FIELD_LENGTH_STRIDE) continue;
    const channelIndex = SEARCH_FIELD_LENGTH_CHANNEL_INDEX[entry.channel as SearchTokenChannel];
    if (channelIndex === undefined) continue;
    lengths[channelIndex * SEARCH_FIELD_LENGTH_STRIDE + entry.fieldId] = entry.length;
  }
  return lengths;
}

function searchFieldLengthIndex(channel: SearchTokenChannel, fieldId: number): number {
  if (fieldId < 0 || fieldId >= SEARCH_FIELD_LENGTH_STRIDE) return -1;
  const channelIndex = SEARCH_FIELD_LENGTH_CHANNEL_INDEX[channel];
  return channelIndex === undefined ? -1 : channelIndex * SEARCH_FIELD_LENGTH_STRIDE + fieldId;
}
