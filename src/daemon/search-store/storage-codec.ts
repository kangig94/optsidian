import crypto from 'node:crypto';
import fs from 'node:fs';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type {
  SnapshotEnvelope,
  PackedSnippets,
  ParsedSnippetCorpus,
  PersistedDocumentRecord,
  SnapshotSnippetCorpus,
} from './types.js';

type WordTable = NonNullable<SnapshotEnvelope['kiwiWords']>;

function bucketFor(word: string) {
  return crypto.hash('sha256', word, 'buffer')[0];
}

export function packKiwiWords(words: ReadonlyMap<string, string[]>): WordTable | undefined {
  if (!words.size) return;
  const groups = Array.from({ length: 256 }, () => new Map<string, string[]>());
  for (const [word, tokens] of words) groups[bucketFor(word)].set(word, tokens);
  const buckets = groups.map((group) => zstdCompressSync(JSON.stringify(Object.fromEntries(group))).toString('base64'));
  return { buckets, checksum: crypto.hash('sha256', JSON.stringify(buckets)) };
}

function unpackBucket(bucket: string): Record<string, string[]> {
  return JSON.parse(zstdDecompressSync(Buffer.from(bucket, 'base64')).toString()) as Record<string, string[]>;
}

export function updateKiwiWords(
  base: WordTable | undefined,
  changed: ReadonlyMap<string, string[]> | undefined,
  rows: readonly (readonly [string, number, string, number])[],
  bucketsReadDuringParse?: ReadonlyMap<number, Record<string, string[]>>,
) {
  if (!base && !changed?.size) return undefined;
  if (!base) return packKiwiWords(changed ?? new Map());
  const live = new Set(rows.map((row) => row[2]));
  const additions = new Map<number, Map<string, string[]>>();
  for (const [word, tokens] of changed ?? []) {
    const i = bucketFor(word);
    const group = additions.get(i) ?? new Map<string, string[]>();
    group.set(word, tokens);
    additions.set(i, group);
  }
  let remaining = 131072;
  const buckets = base.buckets.map((bucket, i) => {
    const existing = bucketsReadDuringParse?.get(i) ?? unpackBucket(bucket);
    const pending = additions.get(i);
    let dirty = false;
    for (const word of Object.keys(existing)) {
      if (remaining > 0 && (live.has(word) || pending?.has(word))) {
        remaining--;
      } else {
        delete existing[word];
        dirty = true;
      }
    }
    for (const [word, tokens] of pending ?? []) {
      if (remaining > 0 && !Object.hasOwn(existing, word)) {
        existing[word] = tokens;
        remaining--;
        dirty = true;
      }
    }
    return dirty ? zstdCompressSync(JSON.stringify(existing)).toString('base64') : bucket;
  });
  return { buckets, checksum: crypto.hash('sha256', JSON.stringify(buckets)) };
}

export function kiwiLookup(table: WordTable, cache?: Map<number, Record<string, string[]>>) {
  if (crypto.hash('sha256', JSON.stringify(table.buckets)) !== table.checksum)
    throw new Error('invalid Kiwi vocabulary');
  return (word: string): string[] | undefined => {
    const index = bucketFor(word);
    const words = cache?.get(index) ?? unpackBucket(table.buckets[index]);
    cache?.set(index, words);
    return Object.hasOwn(words, word) ? words[word] : undefined;
  };
}

export function storeSegment(bytes: Uint8Array): Uint8Array {
  return zstdCompressSync(bytes);
}

const compressedHashes = new WeakMap<Uint8Array, string>();

// Hash compressed data on every reopen. Identical frames need no second decode.
export function readSegment(file: string, known?: Uint8Array): Uint8Array {
  const bytes = fs.readFileSync(file);
  const digest = crypto.hash('sha256', bytes);
  if (known && compressedHashes.get(known) === digest) return known;
  try {
    const decoded = zstdDecompressSync(bytes);
    const shared = new Uint8Array(new SharedArrayBuffer(decoded.byteLength));
    shared.set(decoded);
    compressedHashes.set(shared, digest);
    return shared;
  } catch (cause) {
    throw new Error('base segment decompression failed', { cause });
  }
}

export function packSnippets(corpus: ParsedSnippetCorpus): ParsedSnippetCorpus | PackedSnippets {
  const json = JSON.stringify(corpus.lines);
  if (json.length < 4096) return corpus;
  const zstd = zstdCompressSync(json).toString('base64');
  return {
    bodyStartLine: corpus.bodyStartLine,
    fallback: corpus.fallback,
    zstd,
    checksum: crypto.hash('sha256', zstd),
  };
}

export function verifySnippets(corpus: SnapshotSnippetCorpus | PackedSnippets) {
  if ('zstd' in corpus && crypto.hash('sha256', corpus.zstd) !== corpus.checksum)
    throw new Error('snippet checksum mismatch');
}

export function snippets(corpus: PersistedDocumentRecord['snippetCorpus']): SnapshotSnippetCorpus {
  if (!('zstd' in corpus)) return corpus;
  const lines = JSON.parse(
    zstdDecompressSync(Buffer.from(corpus.zstd, 'base64')).toString(),
  ) as ParsedSnippetCorpus['lines'];
  return {
    bodyStartLine: corpus.bodyStartLine,
    fallback: corpus.fallback,
    lines: lines.map((line) => ({ ...line, segmentId: corpus.segmentId })),
  };
}
