import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function detectPython() {
  for (const cmd of ['python3', 'python']) {
    const r = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 });
    if (r.status === 0) return cmd;
  }
  return null;
}

function hasCppCompiler() {
  for (const cmd of ['g++', 'clang++']) {
    const r = spawnSync(cmd, ['--version'], { stdio: 'ignore', timeout: 3000 });
    if (r.status === 0) return true;
  }
  return false;
}

async function waitForStatus(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const resp = await fetch(`${baseUrl}/api/cpp/status`);
      if (resp.ok) return await resp.json();
    } catch {
      // 等待服务就绪
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`本地服务未能在规定时间内启动：${baseUrl}`);
}

async function withServer(cmd, args, fn) {
  const port = await getFreePort();
  const proc = spawn(cmd, [...args, String(port)], { stdio: 'ignore' });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const status = await waitForStatus(baseUrl);
    await fn({ baseUrl, status });
  } finally {
    proc.kill();
  }
}

const HAS_COMPILER = hasCppCompiler();
const PYTHON_CMD = detectPython();

for (const entry of [
  { name: 'Node (tools/serve.js)', cmd: process.execPath, args: ['tools/serve.js'], enabled: true },
  { name: 'Python (tools/serve.py)', cmd: PYTHON_CMD, args: ['tools/serve.py'], enabled: Boolean(PYTHON_CMD) },
]) {
  test(`${entry.name}：状态检测、批量运行、编译报错与跨站拦截`, { skip: !entry.enabled }, async () => {
    await withServer(entry.cmd, entry.args, async ({ baseUrl, status }) => {
      assert.equal(status.available, HAS_COMPILER);

      // 非本地 Origin 必须返回 403（防跨站请求伪造）
      const csrfResp = await fetch(`${baseUrl}/api/cpp/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ source: 'int main(){}', inputs: [''] }),
      });
      assert.equal(csrfResp.status, 403);

      // 空源码返回 400
      const badResp = await fetch(`${baseUrl}/api/cpp/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: '', inputs: [''] }),
      });
      assert.equal(badResp.status, 400);

      if (!HAS_COMPILER) return;

      // 单次编译 + 批量运行多组 stdin（ACM 场景）
      const runResp = await fetch(`${baseUrl}/api/cpp/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: '#include <iostream>\nint main(){int a,b; std::cin>>a>>b; std::cout<<(a+b)<<std::endl;}',
          inputs: ['1 2\n', '10 20\n', '-5 100\n'],
        }),
      });
      assert.equal(runResp.status, 200);
      const runData = await runResp.json();
      assert.equal(Array.isArray(runData.runs), true);
      assert.deepEqual(
        runData.runs.map((r) => r.stdout.trim()),
        ['3', '30', '95']
      );

      // 编译报错应返回 compileError
      const errResp = await fetch(`${baseUrl}/api/cpp/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'int main(){ return unknown_symbol; }', inputs: [''] }),
      });
      assert.equal(errResp.status, 200);
      const errData = await errResp.json();
      assert.equal(typeof errData.compileError, 'string');
      assert.ok(errData.compileError.length > 0);
    });
  });
}
