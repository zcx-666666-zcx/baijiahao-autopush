import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { packager } from '@electron/packager';

const packaging = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(packaging);
const exec = promisify(execFile);
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Missing value for ${name}`);
  return args[index + 1];
};

async function buildCore(destination) {
  await mkdir(path.dirname(destination), { recursive: true });
  await build({
    entryPoints: [path.join(root, 'embedded-browser/sdk-entry.ts')],
    outfile: destination,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    nodePaths: [path.join(packaging, 'node_modules')],
    legalComments: 'inline',
  });
}

if (args.includes('--build-core')) {
  await buildCore(path.join(root, 'embedded-browser/dist/ego-helpers.mjs'));
  console.log('Embedded browser control layer built.');
} else {
  const platform = value('--platform', process.platform);
  const arch = value('--arch', process.arch);
  if (!['darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    throw new Error('Supported targets: darwin or win32, x64 or arm64.');
  }
  if (platform === 'darwin' && process.platform !== 'darwin') {
    throw new Error('macOS builds require a macOS host with the Swift command line tools.');
  }
  const output = path.resolve(value('--out', path.join(packaging, 'dist')));
  const windows = process.platform === 'win32';
  const command = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : 'npm';
  const buildArgs = windows ? ['/d', '/s', '/c', 'npm.cmd run build'] : ['run', 'build'];
  await exec(command, buildArgs, { cwd: path.join(root, 'frontend'), maxBuffer: 4 * 1024 * 1024 });
  const stage = await mkdtemp(path.join(os.tmpdir(), 'baijiahao-package-'));
  try {
    const files = [
      'desktop/electron/package.json', 'desktop/electron/main.cjs',
      'desktop/electron/workspace-policy.cjs', 'desktop/electron/workspace-session.cjs',
      'desktop/electron/local-store.cjs', 'desktop/electron/local-api.cjs', 'desktop/electron/cloud-migration.cjs', 'desktop/electron/verified-identity.cjs',
      'desktop/electron/shell.html', 'desktop/electron/shell.css', 'desktop/electron/shell.js',
      'desktop/electron/shell-preload.cjs', 'desktop/electron/workspace-preload.cjs',
      'desktop/electron/article-picker.html', 'desktop/electron/article-picker.css',
      'desktop/electron/article-picker.js', 'desktop/electron/article-preload.cjs',
      'desktop/electron/prepare-data.cjs',
      'desktop/electron/windows-update.cjs', 'desktop/electron/windows-update-config.cjs',
      'desktop/electron/windows-update-install.ps1',
      'embedded-browser/index.cjs', 'embedded-browser/address.cjs', 'embedded-browser/ego-transport.cjs',
      'embedded-browser/editor-transport.cjs',
      'embedded-browser/vendor/ego-browser/LICENSE',
      'local-agent/agent.mjs', 'local-agent/desktop-client.mjs', 'local-agent/prepare.mjs', 'local-agent/identity.js', 'local-agent/bridge.js',
      'local-agent/local-publish.mjs', 'local-agent/embedded-submit.mjs',
      'local-agent/windows-dpapi.ps1', 'local-agent/atomic/prelude.js',
      'local-agent/atomic/steps.json',
    ];
    const manifest = JSON.parse(await readFile(path.join(root, 'local-agent/atomic/steps.json'), 'utf8'));
    for (const step of manifest.steps) {
      if (typeof step.file !== 'string' || !/^[a-zA-Z0-9_-]+\.js$/.test(step.file)) {
        throw new Error('Invalid local agent step filename');
      }
      const name = `local-agent/atomic/steps/${step.file}`;
      if (!files.includes(name)) files.push(name);
    }
    for (const name of files) {
      const destination = path.join(stage, name);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(root, name), destination, { recursive: true, errorOnExist: true, force: false });
    }
    if (platform === 'darwin') {
      const helper = path.join(stage, 'local-agent/keychain-helper');
      const target = arch === 'x64' ? 'x86_64-apple-macos13.0' : 'arm64-apple-macos13.0';
      await exec('xcrun', ['swiftc', '-O', '-target', target,
        path.join(root, 'local-agent/keychain-helper.swift'), '-framework', 'Security', '-o', helper]);
      await exec('codesign', ['--force', '--sign', '-', '--timestamp=none', helper]);
      await exec('codesign', ['--verify', '--strict', helper]);
    }
    await cp(path.join(root, 'frontend/dist'), path.join(stage, 'frontend/dist'), { recursive: true, errorOnExist: true, force: false });
    await buildCore(path.join(stage, 'embedded-browser/dist/ego-helpers.mjs'));
    await mkdir(path.join(stage, 'licenses'), { recursive: true });
    await cp(path.join(packaging, 'node_modules/acorn/LICENSE'), path.join(stage, 'licenses/acorn.txt'));
    const app = JSON.parse(await readFile(path.join(root, 'desktop/electron/package.json'), 'utf8'));
    await writeFile(path.join(stage, 'package.json'), JSON.stringify({
      name: app.name, version: app.version, description: app.description, author: 'Baijiahao Workspace',
      main: 'desktop/electron/main.cjs',
    }, null, 2));
    await mkdir(output, { recursive: true });
    const result = await packager({
      dir: stage,
      out: output,
      name: 'Baijiahao Workspace',
      executableName: 'Baijiahao Workspace',
      appBundleId: 'cloud.zhanhui.baijiahao',
      appVersion: app.version,
      electronVersion: app.devDependencies.electron,
      platform,
      arch,
      asar: false,
      ...(platform === 'darwin' ? { osxSign: {
        identity: '-', identityValidation: false, hardenedRuntime: false,
        preEmbedProvisioningProfile: false, continueOnError: false,
      } } : {}),
      prune: false,
      overwrite: false,
    });
    console.log(result.join('\n'));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
