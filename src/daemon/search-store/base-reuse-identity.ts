import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SearchAnalyzerIdentity } from '../../core/search/analyzer.js';
import { canonicalValueBytes } from '../../core/search/segments/canonical.js';
import { cliEntryScript } from '../../entry-scripts.js';

const BASE_REUSE_IMPLEMENTATION_IDENTITY_SCHEMA_VERSION = 1;
const TEST_ARTIFACT_ENV = 'OPTSIDIAN_SEARCH_DAEMON_BUILD_ARTIFACT_PATH';

export type BaseReuseImplementationIdentity = {
  identity?: string;
  artifactPath?: string;
  artifactSha256?: string;
  warning?: string;
};

export function computeBaseReuseImplementationIdentity(input: {
  analyzerIdentity: SearchAnalyzerIdentity;
  env?: NodeJS.ProcessEnv;
}): BaseReuseImplementationIdentity {
  const env = input.env ?? process.env;
  const override = env[TEST_ARTIFACT_ENV]?.trim();
  const artifactPath = override ? path.resolve(override) : cliEntryScript();
  // A source entry file says nothing about the modules it imports, so only a build can vouch for reuse.
  if (artifactPath.endsWith('.ts')) {
    return { warning: 'daemon runs from source, not a build artifact; base reuse disabled' };
  }
  try {
    const artifactBytes = fs.readFileSync(artifactPath);
    const artifactSha256 = sha256(artifactBytes);
    // This binary-derived identity is deliberately separate from index identity.
    // It is a pre-publish reuse fence only: a binary change may force one full
    // recompute, but it must never change corpusSnapshotId or lexicalIdentityHash.
    const identity = sha256(
      canonicalValueBytes({
        schemaVersion: BASE_REUSE_IMPLEMENTATION_IDENTITY_SCHEMA_VERSION,
        analyzerIdentity: input.analyzerIdentity,
        daemonBuildArtifactSha256: artifactSha256,
      }),
    );
    return { identity, artifactPath, artifactSha256 };
  } catch (error) {
    return {
      artifactPath,
      warning: `daemon build artifact ${artifactPath} could not be hashed; base reuse disabled: ${errorMessage(error)}`,
    };
  }
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
