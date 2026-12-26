import fs from 'node:fs';
import path from 'node:path';
import { optsidianCacheRoot } from '../core/cache-root.js';
import { isPrivatePathError, writePrivateFileSync } from '../core/private-path.js';
import { OPTSIDIAN_VERSION } from '../version.js';
import { compareVersions, fetchRelease } from './release.js';

const UPDATE_NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const UPDATE_NOTICE_NOTIFICATION_INTERVAL_MS = 3 * 60 * 60 * 1000;
const UPDATE_NOTICE_TIMEOUT_MS = 2500;

type UpdateNotice = {
  currentVersion: string;
  targetTag: string;
  targetVersion: string;
  message: string;
};

type UpdateNoticeState = {
  lastAttemptAt?: string;
  lastNotifiedAt?: string;
  currentVersion?: string;
  targetTag?: string;
  targetVersion?: string;
  lastError?: string;
};

export async function maybeCheckForUpdateNotice(
  options: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
    currentVersion?: string;
    cacheOnly?: boolean;
    diagnostic?: (message: string) => void;
  } = {},
): Promise<UpdateNotice | undefined> {
  const env = options.env ?? process.env;
  if (isAutoUpdateCheckDisabled(env)) return undefined;

  const now = options.now ?? new Date();
  const state = readUpdateNoticeState(env);
  const currentVersion = options.currentVersion ?? OPTSIDIAN_VERSION;
  let noticeState: UpdateNoticeState | undefined = state;
  let shouldSaveState = false;

  if (!options.cacheOnly && isUpdateNoticeFetchDue(state, now, updateNoticeIntervalMs(env))) {
    try {
      const target = await fetchRelease({ env, timeoutMs: updateNoticeTimeoutMs(env) });
      const lastNotifiedAt = state?.targetVersion === target.version ? state.lastNotifiedAt : undefined;
      noticeState = {
        ...state,
        lastAttemptAt: now.toISOString(),
        lastNotifiedAt,
        currentVersion,
        targetTag: target.tag,
        targetVersion: target.version,
        lastError: undefined,
      };
    } catch (error) {
      noticeState = {
        ...state,
        lastAttemptAt: now.toISOString(),
        currentVersion,
        lastError: error instanceof Error ? error.message : String(error),
      };
    }
    shouldSaveState = true;
  }

  const notice = noticeFromCachedRelease(noticeState, currentVersion, now, updateNoticeNotificationIntervalMs(env));
  if (notice) {
    writeUpdateNoticeState(
      { ...noticeState, currentVersion, lastNotifiedAt: now.toISOString() },
      env,
      options.diagnostic,
    );
    return notice;
  }

  if (shouldSaveState && noticeState) {
    writeUpdateNoticeState(noticeState, env, options.diagnostic);
  }
  return undefined;
}

function updateNoticeStatePath(env: NodeJS.ProcessEnv): string {
  return path.join(optsidianCacheRoot(env), 'update-check.json');
}

function noticeFromCachedRelease(
  state: UpdateNoticeState | undefined,
  currentVersion: string,
  now: Date,
  intervalMs: number,
): UpdateNotice | undefined {
  if (!state?.targetTag || !state.targetVersion) return undefined;
  // Also false for a malformed cached version, which compares as NaN.
  if (!(compareVersions(currentVersion, state.targetVersion) < 0)) return undefined;
  if (!isUpdateNoticeNotificationDue(state, now, intervalMs)) {
    return undefined;
  }
  return {
    currentVersion,
    targetTag: state.targetTag,
    targetVersion: state.targetVersion,
    message: `Optsidian ${state.targetTag} is available (current v${currentVersion}). Run \`optsidian update\`.`,
  };
}

function isAutoUpdateCheckDisabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.OPTSIDIAN_NO_UPDATE_CHECK?.trim().toLowerCase();
  if (value === '1' || value === 'true' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'no') return false;
  return env.CI === 'true';
}

function readUpdateNoticeState(env: NodeJS.ProcessEnv): UpdateNoticeState | undefined {
  try {
    const file = updateNoticeStatePath(env);
    if (!fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<UpdateNoticeState>;
    return {
      lastAttemptAt: typeof parsed.lastAttemptAt === 'string' ? parsed.lastAttemptAt : undefined,
      lastNotifiedAt: typeof parsed.lastNotifiedAt === 'string' ? parsed.lastNotifiedAt : undefined,
      currentVersion: typeof parsed.currentVersion === 'string' ? parsed.currentVersion : undefined,
      targetTag: typeof parsed.targetTag === 'string' ? parsed.targetTag : undefined,
      targetVersion: typeof parsed.targetVersion === 'string' ? parsed.targetVersion : undefined,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
    };
  } catch {
    return undefined;
  }
}

function writeUpdateNoticeState(
  state: UpdateNoticeState,
  env: NodeJS.ProcessEnv,
  diagnostic?: (message: string) => void,
): void {
  try {
    const file = updateNoticeStatePath(env);
    writePrivateFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'Optsidian update notice state');
  } catch (error) {
    if (isPrivatePathError(error)) {
      diagnostic?.(`Cannot save Optsidian update notice state: ${error.message}`);
    }
    // Update notices are best-effort and must never affect the command that triggered them.
  }
}

function isUpdateNoticeFetchDue(state: UpdateNoticeState | undefined, now: Date, intervalMs: number): boolean {
  if (!state?.lastAttemptAt) return true;
  const lastAttemptMs = Date.parse(state.lastAttemptAt);
  if (!Number.isFinite(lastAttemptMs)) return true;
  return now.getTime() - lastAttemptMs >= intervalMs;
}

function isUpdateNoticeNotificationDue(state: UpdateNoticeState, now: Date, intervalMs: number): boolean {
  if (!state.lastNotifiedAt) return true;
  const lastNotifiedMs = Date.parse(state.lastNotifiedAt);
  if (!Number.isFinite(lastNotifiedMs)) return true;
  return now.getTime() - lastNotifiedMs >= intervalMs;
}

function updateNoticeIntervalMs(env: NodeJS.ProcessEnv): number {
  return nonNegativeIntegerEnv(env, 'OPTSIDIAN_UPDATE_CHECK_INTERVAL_MS', UPDATE_NOTICE_INTERVAL_MS);
}

function updateNoticeNotificationIntervalMs(env: NodeJS.ProcessEnv): number {
  return nonNegativeIntegerEnv(env, 'OPTSIDIAN_UPDATE_NOTICE_INTERVAL_MS', UPDATE_NOTICE_NOTIFICATION_INTERVAL_MS);
}

function updateNoticeTimeoutMs(env: NodeJS.ProcessEnv): number {
  return positiveIntegerEnv(env, 'OPTSIDIAN_UPDATE_CHECK_TIMEOUT_MS', UPDATE_NOTICE_TIMEOUT_MS);
}

function nonNegativeIntegerEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

function positiveIntegerEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
