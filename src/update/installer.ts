import fs from 'node:fs';
import path from 'node:path';
import { cliEntryScript } from '../entry-scripts.js';
import { RuntimeError } from '../errors.js';
import { runExternalTool } from '../external-tool.js';
import { downloadFile } from '../net/github.js';
import type { Release } from './release.js';

// npm owns the installed files; this module only decides which package npm may install.
const RELEASE_REPOSITORY = 'kangig94/optsidian';
const RELEASE_SIGNER_WORKFLOW = 'kangig94/optsidian/.github/workflows/release.yml';
const PACKAGE_ASSET = 'optsidian.tgz';
const ATTESTATION_ASSET = 'attestation.json';

/** The npm prefix that holds the running copy, so an update replaces that copy and no other. */
export function installedPrefix(packageRoot = path.dirname(path.dirname(cliEntryScript()))): string {
  const modules = path.dirname(packageRoot);
  const holder = path.dirname(modules);
  const globalLayout = path.basename(modules) === 'node_modules';
  // A project's own node_modules has the same shape on Windows, but no command beside it.
  if (globalLayout && process.platform === 'win32' && fs.existsSync(path.join(holder, 'optsidian.cmd'))) return holder;
  if (globalLayout && path.basename(holder) === 'lib') return path.dirname(holder);
  throw new RuntimeError(
    `This copy was not installed with "npm install -g", so it cannot update itself: ${packageRoot}`,
  );
}

/** Downloads the release package into `dir` and returns its path once its attestation is verified. */
export async function downloadVerifiedPackage(release: Release, dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const packagePath = path.join(dir, PACKAGE_ASSET);
  const attestationPath = path.join(dir, ATTESTATION_ASSET);
  await downloadFile(assetUrl(release, PACKAGE_ASSET), packagePath, env, { sendAuth: false });
  await downloadFile(assetUrl(release, ATTESTATION_ASSET), attestationPath, env, { sendAuth: false });
  const verification = runExternalTool(
    'gh',
    [
      'attestation',
      'verify',
      packagePath,
      '--repo',
      RELEASE_REPOSITORY,
      '--signer-workflow',
      RELEASE_SIGNER_WORKFLOW,
      '--deny-self-hosted-runners',
      '--bundle',
      attestationPath,
    ],
    withoutGithubCredentials(env, dir),
  );
  if (!verification.ok) {
    throw new RuntimeError(
      verification.missing
        ? 'GitHub CLI (gh) is required to verify releases: https://cli.github.com'
        : `Release attestation verification failed for ${release.tag}: ${verification.message}`,
    );
  }
  return packagePath;
}

export function installPackage(packagePath: string, prefix: string, env: NodeJS.ProcessEnv): void {
  const install = runExternalTool('npm', ['install', '--global', '--prefix', prefix, packagePath], env);
  if (!install.ok) throw new RuntimeError(`npm could not install the update: ${install.message}`);
}

function assetUrl(release: Release, name: string): string {
  const url = release.assets.get(name);
  if (!url) throw new RuntimeError(`Release ${release.tag} does not contain asset ${name}`);
  return url;
}

function withoutGithubCredentials(env: NodeJS.ProcessEnv, emptyConfigDir: string): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, GH_CONFIG_DIR: emptyConfigDir };
  delete next.GITHUB_TOKEN;
  delete next.GH_TOKEN;
  return next;
}
