import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { writePrivateFileAtomicSync } from '../../core/private-path.js';
import type { SearchAnalyzerIdentity } from '../../core/search/analyzer.js';
import { INDEX_BUILD_VERSION, type BuildDocumentScan } from './builder.js';
import type { ParseBuildDocumentsWorkerResult } from '../protocol.js';

export class ParseCheckpoints {
  private readonly hashes: Map<string, string>;
  private readonly identity: string;
  private readonly dir: string;

  constructor(
    dir: string,
    scan: BuildDocumentScan,
    analyzer: SearchAnalyzerIdentity,
    partitionBits: number,
    settings: object,
    implementation: string,
  ) {
    this.dir = dir;
    this.hashes = new Map(scan.documents.map((doc) => [doc.relPath, doc.contentHash]));
    this.identity = JSON.stringify([INDEX_BUILD_VERSION, implementation, analyzer, partitionBits, settings]);
  }

  file(batch: readonly string[]) {
    const key = JSON.stringify([this.identity, batch.map((file) => [file, this.hashes.get(file)])]);
    return path.join(this.dir, crypto.hash('sha256', key) + '.parse');
  }

  read(batch: readonly string[]): ParseBuildDocumentsWorkerResult | undefined {
    const file = this.file(batch);
    if (!fs.existsSync(file)) return;
    try {
      const bytes = fs.readFileSync(file);
      const compressed = bytes.subarray(32);
      if (!bytes.subarray(0, 32).equals(crypto.hash('sha256', compressed, 'buffer'))) return;
      const result = JSON.parse(zstdDecompressSync(compressed).toString()) as ParseBuildDocumentsWorkerResult;
      if (this.matches(batch, result)) return result;
    } catch {
      // Interrupted or unreadable batches are rebuilt from the vault.
      return;
    }
  }

  write(batch: readonly string[], result: ParseBuildDocumentsWorkerResult) {
    if (!this.matches(batch, result)) return;
    const compressed = zstdCompressSync(JSON.stringify(result));
    writePrivateFileAtomicSync(
      this.file(batch),
      Buffer.concat([crypto.hash('sha256', compressed, 'buffer'), compressed]),
      'search parse checkpoint',
    );
  }

  private matches(batch: readonly string[], result: ParseBuildDocumentsWorkerResult) {
    return (
      result.documents.length === batch.length &&
      result.documents.every((doc, i) => doc.contentHash === this.hashes.get(batch[i]) && doc.path === batch[i])
    );
  }
}
