import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { verifyPackage } from './verify-release.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node.split('.')[0] !== '24')
  throw new Error('请使用 Windows x64 和 Node.js 24 x64 构建免安装包');

const root = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const tag = 'v' + pkg.version;
if (!/^v\d+\.\d+\.\d+$/.test(tag) || (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag))
  throw new Error('请检查 package.json 版本与发布标签是否一致');

const dist = join(root, 'dist');
await mkdir(dist, { recursive: true });
const staging = await mkdtemp(join(dist, 'build-'));
const folder = join(staging, 'CC98-Search');
const filename = `CC98-Search-${tag}-windows-x64.zip`;
const zip = join(staging, filename);

async function bundle() {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/cli.ts', 'scripts/launch.mjs', 'scripts/stop.mjs'],
    outdir: join(folder, 'app'), entryNames: '[name]', outExtension: { '.js': '.mjs' },
    platform: 'node', format: 'esm', target: 'node24', bundle: true, metafile: true,
    define: { 'import.meta.portable': 'true', 'process.env.WS_NO_BUFFER_UTIL': 'true' },
    banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
  });
  const licenses = new Map();
  for (const input of Object.keys(result.metafile.inputs)) {
    const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (!match) continue;
    const dir = join(root, match[1]);
    const { name, version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const key = name + '@' + version;
    if (licenses.has(key)) continue;
    const license = (await readdir(dir)).find(file => /^license(\.md|\.txt)?$/i.test(file));
    if (!license) throw new Error('找不到依赖许可 ' + key);
    licenses.set(key, await readFile(join(dir, license), 'utf8'));
  }
  const notices = [...licenses].map(([name, license]) => name + '\n\n' + license);
  await writeFile(join(folder, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n\n'));
}

async function runtime() {
  const dir = join(folder, 'runtime');
  await mkdir(dir);
  await copyFile(process.execPath, join(dir, 'node.exe'));
  const file = join(dir, 'LICENSE.txt');
  if (process.env.CC98_NODE_LICENSE) {
    await copyFile(process.env.CC98_NODE_LICENSE, file);
  } else {
    execFileSync('curl.exe', ['-fsSL', '--retry', '3', '--max-time', '45',
      'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE', '-o', file]);
  }
  const license = await readFile(file, 'utf8');
  if (!license.startsWith('Node.js is licensed') || license.length < 10000)
    throw new Error('Node.js 许可文件不完整');
}

async function assets() {
  const files = {
    web: ['app.js', 'archive.js', 'employment.js', 'index.html', 'query-editor.js', 'style.css'],
    extension: ['background.js', 'local.js', 'manifest.json', 'popup.html', 'popup.js', 'protocol.js'],
  };
  for (const [dir, names] of Object.entries(files)) {
    await mkdir(join(folder, dir));
    for (const name of names) await copyFile(join(root, dir, name), join(folder, dir, name));
  }
  await copyFile(join(root, 'docs/windows.md'), join(folder, '使用说明.md'));
  for (const [name, script] of [['启动搜索', 'launch'], ['停止服务', 'stop']]) {
    const lines = ['@echo off', 'setlocal', 'chcp 65001 >nul',
      `"%~dp0runtime\\node.exe" "%~dp0app\\${script}.mjs" %*`,
      'set "CC98_RESULT=%ERRORLEVEL%"', 'if not "%CC98_RESULT%"=="0" pause', 'exit /b %CC98_RESULT%', ''];
    await writeFile(join(folder, name + '.cmd'), lines.join('\r\n'));
  }
}

try {
  await mkdir(folder);
  await bundle();
  await runtime();
  await assets();
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem\n' +
    '[IO.Compression.ZipFile]::CreateFromDirectory($env:CC98_STAGE,$env:CC98_ZIP,[IO.Compression.CompressionLevel]::Optimal,$true,[Text.Encoding]::UTF8)'],
    { env: { ...process.env, CC98_STAGE: folder, CC98_ZIP: zip } });
  await verifyPackage(zip);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(zip)) hash.update(chunk);
  const checksum = hash.digest('hex') + '  ' + filename + '\n';
  await writeFile(zip + '.sha256', checksum);
  await rename(zip, join(dist, filename));
  await rename(zip + '.sha256', join(dist, filename + '.sha256'));
  console.log('已验证 Windows x64 免安装包，Node.js ' + process.version);
  console.log(checksum);
} finally {
  await rm(staging, { recursive: true, force: true, maxRetries: 4 });
}
