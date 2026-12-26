import initKiwiModule from 'kiwi-nlp/dist/build/kiwi-wasm.js';
import {
  KIWI_MODEL_TYPE,
  KIWI_MODEL_VERSION,
  KIWI_NLP_VERSION,
  ensureKiwiModelArtifact,
  ensureKiwiWasmArtifact,
  readVerifiedKiwiModelFiles,
  readVerifiedKiwiWasmBinary,
  type KiwiModelFileName,
} from './artifact.js';

export type KiwiAnalyzerIdentity = {
  engine: 'kiwi';
  kiwiNlpVersion: string;
  modelVersion: string;
  modelType: typeof KIWI_MODEL_TYPE;
};

export type KiwiAnalyzer = {
  identity: KiwiAnalyzerIdentity;
  tokens(text: string): string[];
  dispose(): Promise<void>;
};

export type LoadKiwiAnalyzerOptions = {
  installIfMissing?: boolean;
  env?: NodeJS.ProcessEnv;
};

type KiwiTokenInfo = {
  str?: string;
  tag?: string;
};

type KiwiWasmModule = {
  FS: {
    mkdir(path: string): void;
    writeFile(path: string, data: Uint8Array): void;
    unlink(path: string): void;
    rmdir(path: string): void;
  };
  api(command: string): string;
};

type KiwiWasmInitializer = (moduleArg?: Record<string, unknown>) => Promise<KiwiWasmModule>;
type KiwiWasmInitializerImport = KiwiWasmInitializer | { default?: KiwiWasmInitializer };

type KiwiApi = {
  cmd(command: Record<string, unknown>): unknown;
  loadModelFiles(files: Record<KiwiModelFileName, Uint8Array>): Promise<{
    modelPath: string;
    unload(): Promise<void>;
  }>;
};

const initKiwi = resolveKiwiWasmInitializer(initKiwiModule as unknown as KiwiWasmInitializerImport);
const KIWI_MATCH_ALL_WITH_NORMALIZING = 8_454_207;
const KIWI_DROPPED_TAG_PREFIXES = ['E', 'J', 'S'] as const;
const KIWI_DROPPED_TAGS = new Set(['VCP', 'VCN', 'VX', 'XPN', 'XSA', 'XSN', 'XSV', 'Z_CODA']);
const KIWI_CONTENT_TAG_PREFIXES = ['N', 'M', 'V'] as const;
const KIWI_CONTENT_TAGS = new Set(['IC', 'SL', 'SH', 'SN', 'W_URL', 'W_EMAIL', 'XR']);
const KIWI_STOPWORDS = new Set([
  '것',
  '곳',
  '수',
  '등',
  '및',
  '또',
  '더',
  '그',
  '이',
  '저',
  '하',
  '되',
  '있',
  '없',
  '같',
  '않',
  '위하',
  '대하',
  '통하',
  '따르',
  '의하',
  '대한',
  '위한',
  '통해',
  '그리고',
  '그러나',
  '하지만',
  '또는',
]);

export function __resolveKiwiWasmInitializerForTests(imported: unknown): KiwiWasmInitializer {
  return resolveKiwiWasmInitializer(imported as KiwiWasmInitializerImport);
}

export function __filterKiwiTokensForTests(tokens: readonly KiwiTokenInfo[]): string[] {
  return filteredKiwiTokenStrings(tokens);
}

function resolveKiwiWasmInitializer(imported: KiwiWasmInitializerImport): KiwiWasmInitializer {
  const initializer = typeof imported === 'function' ? imported : imported.default;
  if (typeof initializer !== 'function') {
    throw new Error('Kiwi wasm initializer is not available');
  }
  return initializer;
}

export async function loadKiwiAnalyzer(options: LoadKiwiAnalyzerOptions = {}): Promise<KiwiAnalyzer> {
  const env = options.env ?? process.env;
  if (options.installIfMissing === true) {
    const installed = await ensureKiwiModelArtifact(env, { verifyFiles: 'metadata' });
    if (installed.status === 'error') throw new Error(installed.message);
  }

  const modelFiles = await readLoadableModelFiles(env, options.installIfMissing === true);

  const loaded = await buildDisposableKiwi(modelFiles, env);
  if (!loaded.ready()) {
    await loaded.dispose();
    throw new Error('Kiwi analyzer was constructed but is not ready');
  }

  const words = new Map<string, string[]>();
  let disposed = false;
  return {
    identity: kiwiAnalyzerIdentity(),
    tokens(text: string): string[] {
      if (disposed) throw new Error('Kiwi analyzer has been disposed');
      const cached = words.get(text);
      if (cached) return cached.slice();
      const tokens = filteredKiwiTokenStrings(loaded.tokenize(text));
      if (text.length <= 64) {
        if (words.size >= 131072) words.clear();
        words.set(text, tokens.slice());
      }
      return tokens;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      words.clear();
      await loaded.dispose();
    },
  };
}

function filteredKiwiTokenStrings(tokens: readonly KiwiTokenInfo[]): string[] {
  const values: string[] = [];
  for (const token of tokens) {
    const value = token.str?.trim();
    if (value && isSearchableKiwiToken(token)) values.push(value);
  }
  return values;
}

function isSearchableKiwiToken(token: KiwiTokenInfo): boolean {
  const value = token.str?.trim();
  if (!value) return false;
  if (KIWI_STOPWORDS.has(value)) return false;

  const tag = token.tag?.trim().toUpperCase();
  if (!tag) return true;
  if (KIWI_CONTENT_TAGS.has(tag)) return true;
  if (KIWI_DROPPED_TAGS.has(tag)) return false;
  if (KIWI_DROPPED_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix))) return false;
  if (KIWI_CONTENT_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix))) return true;
  return false;
}

function kiwiAnalyzerIdentity(): KiwiAnalyzerIdentity {
  return {
    engine: 'kiwi',
    kiwiNlpVersion: KIWI_NLP_VERSION,
    modelVersion: KIWI_MODEL_VERSION,
    modelType: KIWI_MODEL_TYPE,
  };
}

export async function loadKiwiWasmBinary(env: NodeJS.ProcessEnv = process.env): Promise<Uint8Array> {
  const installed = await ensureKiwiWasmArtifact(env, { verifyFile: 'metadata' });
  if (installed.status === 'error') throw new Error(installed.message);
  return readLoadableWasmBinary(env);
}

async function readLoadableModelFiles(
  env: NodeJS.ProcessEnv,
  repairIfInvalid: boolean,
): Promise<Record<KiwiModelFileName, Uint8Array>> {
  try {
    return readVerifiedKiwiModelFiles(env);
  } catch (error) {
    if (!repairIfInvalid) throw new Error('Kiwi model artifact is not installed', { cause: error });
    const installed = await ensureKiwiModelArtifact(env, { forceInstall: true });
    if (installed.status === 'error') throw new Error(installed.message, { cause: error });
    return readVerifiedKiwiModelFiles(env);
  }
}

async function readLoadableWasmBinary(env: NodeJS.ProcessEnv): Promise<Uint8Array> {
  try {
    return readVerifiedKiwiWasmBinary(env);
  } catch {
    const installed = await ensureKiwiWasmArtifact(env, { forceInstall: true });
    if (installed.status === 'error') throw new Error(installed.message);
    return readVerifiedKiwiWasmBinary(env);
  }
}

async function buildDisposableKiwi(
  modelFiles: Record<KiwiModelFileName, Uint8Array>,
  env: NodeJS.ProcessEnv,
): Promise<{
  ready(): boolean;
  tokenize(text: string): KiwiTokenInfo[];
  dispose(): Promise<void>;
}> {
  const api = await createKiwiApi(env);
  const loadedModel = await api.loadModelFiles(modelFiles);
  let disposed = false;
  try {
    const id = api.cmd({
      method: 'build',
      args: [
        {
          modelType: KIWI_MODEL_TYPE,
          modelPath: loadedModel.modelPath,
        },
      ],
    }) as number;
    return {
      ready(): boolean {
        return api.cmd({ method: 'ready', id, args: [] }) as boolean;
      },
      tokenize(text: string): KiwiTokenInfo[] {
        return api.cmd({
          method: 'tokenize',
          id,
          args: [text, KIWI_MATCH_ALL_WITH_NORMALIZING],
        }) as KiwiTokenInfo[];
      },
      async dispose(): Promise<void> {
        if (disposed) return;
        disposed = true;
        await loadedModel.unload();
      },
    };
  } catch (error) {
    await loadedModel.unload();
    throw error;
  }
}

async function createKiwiApi(env: NodeJS.ProcessEnv): Promise<KiwiApi> {
  const kiwi = await initKiwi({
    wasmBinary: await loadKiwiWasmBinary(env),
  });
  return {
    cmd(command: Record<string, unknown>): unknown {
      return JSON.parse(kiwi.api(JSON.stringify(command))) as unknown;
    },
    async loadModelFiles(files: Record<KiwiModelFileName, Uint8Array>) {
      const modelPath = `kiwi-model-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      kiwi.FS.mkdir(modelPath);
      const loadedFiles: string[] = [];
      try {
        for (const [name, data] of Object.entries(files)) {
          const filePath = `${modelPath}/${name}`;
          kiwi.FS.writeFile(filePath, data);
          loadedFiles.push(filePath);
        }
      } catch (error) {
        cleanupLoadedFiles(kiwi, modelPath, loadedFiles);
        throw error;
      }

      return {
        modelPath,
        async unload(): Promise<void> {
          cleanupLoadedFiles(kiwi, modelPath, loadedFiles);
        },
      };
    },
  };
}

function cleanupLoadedFiles(kiwi: KiwiWasmModule, modelPath: string, loadedFiles: string[]): void {
  for (const filePath of [...loadedFiles].reverse()) {
    try {
      kiwi.FS.unlink(filePath);
    } catch {
      // Best-effort cleanup only.
    }
  }
  try {
    kiwi.FS.rmdir(modelPath);
  } catch {
    // Best-effort cleanup only.
  }
}
