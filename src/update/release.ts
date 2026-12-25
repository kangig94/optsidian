import { RuntimeError, UsageError } from '../errors.js';
import { fetchJson } from '../net/github.js';

const DEFAULT_RELEASE_API_BASE = 'https://api.github.com/repos/kangig94/optsidian/releases';

export type Release = {
  tag: string;
  version: string;
  /** Download URL by asset name. */
  assets: ReadonlyMap<string, string>;
};

export async function fetchRelease(options: {
  tag?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Promise<Release> {
  const { env, timeoutMs } = options;
  const requestedTag = options.tag === undefined ? undefined : normalizeTag(options.tag);
  const endpoint = requestedTag ? `tags/${encodeURIComponent(requestedTag)}` : 'latest';
  const release = parseRelease(
    await fetchJson(`${releaseApiBase(env)}/${endpoint}`, env, { timeoutMs, sendAuth: false }),
  );
  if (requestedTag && release.tag !== requestedTag) {
    throw new RuntimeError(`Requested ${requestedTag} but release metadata returned ${release.tag}`);
  }
  return release;
}

export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function parseRelease(payload: unknown): Release {
  if (!isRecord(payload) || typeof payload.tag_name !== 'string') {
    throw new RuntimeError('Release metadata payload is invalid');
  }
  const tag = normalizeTag(payload.tag_name);
  if (payload.draft === true) throw new RuntimeError(`Release ${tag} is still a draft`);
  const assets = new Map<string, string>();
  for (const asset of Array.isArray(payload.assets) ? (payload.assets as unknown[]) : []) {
    if (isRecord(asset) && typeof asset.name === 'string' && typeof asset.browser_download_url === 'string') {
      assets.set(asset.name, asset.browser_download_url);
    }
  }
  return { tag, version: tag.slice(1), assets };
}

function normalizeTag(input: string): string {
  const trimmed = input.trim();
  const tag = trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new UsageError(`version must use vX.Y.Z or X.Y.Z; received: ${input}`);
  }
  return tag;
}

function releaseApiBase(env: NodeJS.ProcessEnv): string {
  const configured = env.OPTSIDIAN_RELEASE_API_BASE?.trim();
  return (configured ? configured : DEFAULT_RELEASE_API_BASE).replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
