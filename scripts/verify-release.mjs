import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// 在仓库外解压，PATH 只保留系统目录，避免开发机依赖掩盖打包缺失。
export async function verifyPackage(zip) {
  const temp = await mkdtemp(join(tmpdir(), 'CC98 中文测试 '));
  const cwd = join(temp, 'CC98-Search');
  const env = { ...process.env, CC98_ZIP: zip, CC98_DEST: temp };
  for (const key of Object.keys(env)) {
    if (/^(path|node_path|node_options|deepseek_api_key|brave_search_api_key)$/i.test(key)) delete env[key];
  }
  env.Path = join(process.env.SystemRoot, 'System32');
  const cmd = (script, args = '') => execFileSync(process.env.ComSpec, ['/d', '/c', script + '.cmd ' + args],
    { cwd, env, windowsHide: true, timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
  const settings = async () => JSON.parse(await readFile(join(cwd, '.cc98/server.json'), 'utf8'));
  try {
    execFileSync(join(env.Path, 'WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem\n' +
      '[IO.Compression.ZipFile]::ExtractToDirectory($env:CC98_ZIP,$env:CC98_DEST,[Text.Encoding]::UTF8)'],
      { env });
    const port = await unusedPort();
    cmd('启动搜索', '--no-open --port ' + port);
    try {
      const { origin, token, pid } = await settings();
      assert.equal(origin, 'http://127.0.0.1:' + port);
      cmd('启动搜索', '--no-open');
      assert.equal((await settings()).pid, pid);
      const health = await fetch(origin + '/api/doctor', { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' });
      assert.equal((await health.json()).busy, false);
      for (const path of ['/', '/app.js', '/archive.js', '/employment.js', '/query-editor.js', '/style.css']) {
        const response = await fetch(origin + path);
        assert.equal(response.status, 200, path);
        assert.ok((await response.text()).length > 0);
      }
      const manifest = JSON.parse(await readFile(join(cwd, 'extension/manifest.json'), 'utf8'));
      assert.equal(manifest.manifest_version, 3);
    } finally { cmd('停止服务'); }
    await assert.rejects(fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(1500) }));
  } finally { await rm(temp, { recursive: true, force: true, maxRetries: 5 }); }
}
